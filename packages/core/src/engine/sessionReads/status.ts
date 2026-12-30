/** A block's status is derived from its node, run, form, trust and waits, never set. */
import { Blocker, BlockStatus } from "@runbooks/blocks-core/status"
import { Array as Arr, Option, Result } from "effect"
import { type BlockId, ifClass } from "@runbooks/blocks-core/contract"
import { statusOf as credentialStatus } from "../credentialMachine.ts"
import { fieldErrors } from "../form.ts"
import type { CanRun } from "../protocol.ts"
import type { Slot } from "../session.ts"
import type { ReadsHost } from "../sessionReads.ts"
import type { BlockerReads } from "./blockers.ts"
import type { ConditionsRead } from "./conditions.ts"
import type { FormReads } from "./forms.ts"
import type { InputReads } from "./inputs.ts"
import type { ReadPass } from "./pass.ts"
import type { SignInReads } from "./signIns.ts"

interface StatusReadsHost
  extends
    Pick<ReadsHost, "tally" | "runbook" | "credentials">,
    Pick<ReadPass, "worldRead" | "deciding" | "inOnePass">,
    Pick<FormReads, "formNowAt" | "submitStateOf" | "formSourcesOf">,
    Pick<SignInReads, "credentialRequestOf">,
    Pick<ConditionsRead, "runStatusOf" | "hiddenAt">,
    Pick<InputReads, "stillRendering" | "unsubmittedReadBy" | "unsubmittedHolding">,
    Pick<BlockerReads, "blockersOf"> {}

type Unmet = Extract<BlockStatus, { readonly _tag: "Blocked" | "NeedsInput" }>

export interface PendingRun {
  readonly starting?: { readonly checking?: Arr.NonEmptyReadonlyArray<BlockId> }
  readonly checking?: Arr.NonEmptyReadonlyArray<BlockId>
}

export interface StatusReads {
  readonly isDone: (index: number) => boolean
  readonly waitsOf: (slot: Slot, unsubmitted?: ReadonlyArray<Blocker>) => ReadonlyArray<Blocker>
  readonly notReady: (slot: Slot, by?: ReadonlyArray<Blocker>) => Unmet | undefined
  readonly canRunAs: (
    slot: Slot,
    asked: PendingRun & { readonly by?: ReadonlyArray<Blocker> },
  ) => CanRun
  readonly keptDone: (slot: Slot, status: BlockStatus | undefined) => boolean
  readonly statusOf: (slot: Slot) => BlockStatus | undefined
  readonly lifecycleStatusOf: (slot: Slot) => BlockStatus
}

export const makeStatusReads = (host: StatusReadsHost): StatusReads => {
  const { tally, runbook, credentials, worldRead, deciding, inOnePass } = host
  const { formNowAt, submitStateOf, formSourcesOf, credentialRequestOf, runStatusOf } = host
  const { stillRendering, unsubmittedReadBy, unsubmittedHolding, blockersOf, hiddenAt } = host

  const keptDone = (slot: Slot, status: BlockStatus | undefined): boolean =>
    status?._tag === "Done" &&
    status.outcome === "success" &&
    Option.exists(slot.runnable, ({ staysDone }) => staysDone)

  const canRunAs: StatusReads["canRunAs"] = (slot, { by, starting, checking }) => {
    if (slot.node._tag === "Misconfigured") return { _tag: "Misconfigured" }
    if (ifClass(slot.node, "task") !== undefined) {
      const ran = runStatusOf(slot)
      if (ran?._tag === "Running") return { _tag: "Running" }
      if (starting !== undefined) {
        const unmet = notReady(slot)
        const held = unmet?._tag === "Blocked" ? { by: unmet.by } : {}
        return { _tag: "Starting", ...starting, ...held }
      }
      if (hiddenAt(slot.index)) return { _tag: "Hidden" }
      if (keptDone(slot, ran)) return { _tag: "AlreadyDone" }
    }
    const ready = checking === undefined ? {} : { checking }
    return notReady(slot, by) ?? { _tag: "Ready", ...ready }
  }

  const isDone = (index: number): boolean => {
    const slot = runbook().slotAt.get(index)
    if (slot === undefined || deciding.has(index)) return false
    deciding.add(index)
    const done = statusOf(slot)?._tag === "Done"
    deciding.delete(index)
    return done
  }

  const needsInput = (index: number): ReadonlyArray<string> => {
    const form = formNowAt(index)
    return form === undefined ? [] : fieldErrors(form, formSourcesOf(index)).map(([name]) => name)
  }

  const waitsOf = (slot: Slot, unsubmitted = unsubmittedHolding(slot)): ReadonlyArray<Blocker> => {
    const by = blockersOf(slot)
    const named = new Set(by.flatMap((blocker) => ("block" in blocker ? [blocker.block] : [])))
    return [
      ...by,
      ...unsubmitted.filter((blocker) => !("block" in blocker && named.has(blocker.block))),
    ]
  }

  const notReady = (slot: Slot, by?: ReadonlyArray<Blocker>): Unmet | undefined =>
    by === undefined
      ? inOnePass(({ unmet }) => {
          if (unmet.has(slot.index)) return unmet.get(slot.index)
          const found = unmetBy(slot, waitsOf(slot))
          unmet.set(slot.index, found)
          return found
        })
      : unmetBy(slot, by)

  const unmetBy = (slot: Slot, by: ReadonlyArray<Blocker>): Unmet | undefined => {
    if (Arr.isReadonlyArrayNonEmpty(by)) return { _tag: "Blocked", by }
    const fields = needsInput(slot.index)
    return fields.length > 0 ? { _tag: "NeedsInput", fields } : undefined
  }

  const statusOf = (slot: Slot): BlockStatus | undefined => {
    switch (slot.node.class) {
      case "display":
        return undefined
      case "form":
      case "task":
      case "credential":
        return lifecycleStatusOf(slot)
    }
  }

  const lifecycleStatusOf = (slot: Slot): BlockStatus =>
    inOnePass(({ statuses }) => {
      const decided = statuses.get(slot.index)
      if (decided !== undefined) return decided
      const status = decideStatus(slot)
      statuses.set(slot.index, status)
      return status
    })

  const decideStatus = (slot: Slot): BlockStatus => {
    tally.decided()
    switch (slot.node.class) {
      case "credential":
        return credentialStatusOf(slot)
      case "display":
      case "form":
      case "task":
        return formOrTaskStatusOf(slot)
    }
  }

  const formOrTaskStatusOf = (slot: Slot): BlockStatus => {
    if (slot.node._tag === "Misconfigured") return { _tag: "Misconfigured" }
    if (
      ifClass(slot.node, "form") !== undefined &&
      (submitStateOf(slot.index) === "submitted" || slot.node.nestedIn !== undefined)
    )
      return notReady(slot) ?? { _tag: "Done", outcome: "success" }
    return runStatusOf(slot) ?? notReady(slot) ?? { _tag: "Idle" }
  }

  const credentialStatusOf = (slot: Slot): BlockStatus => {
    if (slot.node._tag === "Misconfigured") return { _tag: "Misconfigured" }
    const waiting = credentials.waitingFor(slot.index)
    const by: ReadonlyArray<Blocker> = [
      ...blockersOf(slot),
      ...(waiting === undefined
        ? []
        : [{ _tag: "WaitingFor" as const, block: waiting, capability: "run" as const }]),
    ]
    if (Arr.isReadonlyArrayNonEmpty(by)) return { _tag: "Blocked", by }
    if (worldRead() === "trusted" && credentials.comesBack(slot.index))
      return { _tag: "Done", outcome: "success" }
    const state = credentials.shown(slot.index, credentials.stateOf(slot.index))
    const comingBack = credentials.comesBack(slot.index)
    const unsubmitted = unsubmittedReadBy(slot)
    if (
      Arr.isReadonlyArrayNonEmpty(unsubmitted) &&
      !comingBack &&
      (state === undefined || state._tag === "SignedOut" || state._tag === "Found")
    )
      return { _tag: "Blocked", by: unsubmitted }
    if (state !== undefined) return credentialStatus(state)
    const request = credentialRequestOf(slot)
    if (Result.isSuccess(request)) return { _tag: "Idle" }
    return stillRendering(slot) ?? { _tag: "Failed", error: request.failure }
  }

  return { isDone, waitsOf, notReady, canRunAs, keptDone, statusOf, lifecycleStatusOf }
}
