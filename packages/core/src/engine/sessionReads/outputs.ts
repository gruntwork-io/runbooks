import { type BlockId, ifClass, type OutputDecls } from "@runbooks/blocks-core/contract"
import { BlockStatus } from "@runbooks/blocks-core/status"
import { Option, Result } from "effect"
import { enteredRead, type FormOutputs, inputReader, outputReadOf, outputsOf } from "../form.ts"
import type { Held } from "../held.ts"
import { isWaiting } from "../linked.ts"
import type { ReadReference, ReferenceRead } from "../nextRun.ts"
import { configuredAs } from "../nodeReads.ts"
import type { Press, Run, Slot } from "../session.ts"
import type { ReadsHost } from "../sessionReads.ts"
import type { FormAt, FormReads } from "./forms.ts"
import type { ReadPass } from "./pass.ts"
import type { SignInReads } from "./signIns.ts"

export const outputsOfRun = (
  run: Run | undefined,
): ReadonlyMap<string, Held<string>> | undefined => {
  const state = run?.state
  switch (state?._tag) {
    case "Done":
      return state.outputs
    case "Failed":
      return Option.getOrUndefined(state.kept)
    case "Running":
    case undefined:
      return undefined
  }
}

type Outputs = ReadonlyMap<string, Held<string>>

interface OutputReadsHost
  extends
    Pick<ReadsHost, "tally" | "runbook" | "records" | "runAt" | "credentials" | "instructionMode">,
    Pick<ReadPass, "worldRead" | "inOnePass">,
    Pick<FormReads, "formNowAt" | "readFormAt" | "formSourcesOf">,
    Pick<SignInReads, "credentialRequestOf"> {
  readonly statusOf: (slot: Slot) => BlockStatus | undefined
  readonly notReady: (slot: Slot) => BlockStatus | undefined
}

export interface OutputReads {
  readonly outputsPublished: (slot: Slot) => Outputs | undefined
  readonly outputsAsRead: (slot: Slot, formAt: FormAt) => FormOutputs | undefined
  readonly outputRead: (block: BlockId, key: string, decides?: boolean) => ReferenceRead
  /** The blocks that the field behind a form's output waits for, however many forms are between. */
  readonly blocksBehind: (block: BlockId, key: string, formAt: FormAt) => ReadonlyArray<BlockId>
  readonly enteredOf: (slot: Slot, block: BlockId, key: string) => Held<string> | undefined
  readonly referenceReaderOf: (slot: Slot, formAt?: FormAt) => ReadReference
  readonly declaredOutputsOf: (target: Slot) => OutputDecls<string>
  readonly declaresSensitive: (target: Slot, key: string) => boolean
  readonly derivedOutputs: (slot: Slot) => Outputs | undefined
  readonly readsAsSubmitted: (slot: Slot) => boolean
  readonly earlierRunOf: (slot: Slot) => boolean
  readonly keptAt: (index: number) => Outputs | undefined
}

export const makeOutputReads = (host: OutputReadsHost): OutputReads => {
  const { tally, runbook, records, runAt, credentials, instructionMode } = host
  const { worldRead, inOnePass, formNowAt, readFormAt, formSourcesOf } = host
  const { credentialRequestOf, statusOf, notReady } = host

  const outputsAsRead = (slot: Slot, formAt: FormAt): FormOutputs | undefined => {
    const given = outputsPublished(slot)
    if (given === undefined || ifClass(slot.node, "form") === undefined) return given
    const form = formAt(slot.index)
    return form === undefined
      ? given
      : outputsOf(form, slot.formOutputs, formSourcesOf(slot.index, formAt))
  }

  const outputsInPass = (slot: Slot): FormOutputs | undefined =>
    inOnePass(({ outputs }) => {
      if (!outputs.has(slot.index)) outputs.set(slot.index, outputsAsRead(slot, readFormAt))
      return outputs.get(slot.index)
    })

  const declaredOutputsOf = (target: Slot) =>
    Option.isSome(target.runnable)
      ? target.runnable.value.outputs
      : (runbook().credentialSlotAt.get(target.index)?.outputs ?? {})

  const declaresSensitive = (target: Slot, key: string): boolean => {
    const decls = declaredOutputsOf(target)
    if (Object.hasOwn(decls, key)) return decls[key]?.sensitive === true
    const field = Object.hasOwn(target.formOutputs, key)
      ? target.formOutputs[key]?.field
      : undefined
    return (
      field !== undefined &&
      (formNowAt(target.index) ?? []).some(
        (entry) => entry.field.name === field && entry.field.sensitive,
      )
    )
  }

  const outputRead = (block: BlockId, key: string, decides = false): ReferenceRead => {
    const target = runbook().slotAt.get(runbook().blockIndices.get(block) ?? -1)
    if (target === undefined) return { _tag: "Missing", sensitive: false }
    const given = outputsPublished(target)
    const held = given?.get(key)
    const sensitive = held?.sensitive === true || declaresSensitive(target, key)
    if (given === undefined || (held === undefined && outputsInPass(target)?.has(key) === true))
      return { _tag: "Waiting", sensitive }
    return outputReadOf(held, sensitive, decides)
  }

  const blocksBehind = (block: BlockId, key: string, formAt: FormAt): ReadonlyArray<BlockId> => {
    const target = runbook().slotAt.get(runbook().blockIndices.get(block) ?? -1)
    if (target === undefined) return []
    // The pass keeps what a step reads, so forty readers of a form work its outputs out once.
    const outputs = formAt === readFormAt ? outputsInPass(target) : outputsAsRead(target, formAt)
    const given = outputs?.get(key)
    return isWaiting(given) ? [...given.outputs.keys()] : []
  }

  const enteredOf = (slot: Slot, block: BlockId, key: string): Held<string> | undefined => {
    if (slot.envOutputs.get(block)?.has(key) !== true) return undefined
    const as = worldRead()
    const entered = typeof as !== "string" ? as.entered : records.get(slot.index)?.entered
    return entered?.get(block)?.get(key)
  }

  const referenceReaderOf = (slot: Slot, formAt: FormAt = readFormAt): ReadReference => {
    let readers: ReadonlyArray<ReturnType<typeof inputReader>> | undefined
    const readersOf = () =>
      (readers ??= [...slot.reads, slot].reverse().flatMap(({ index }) => {
        const form = formAt(index)
        return form === undefined ? [] : [inputReader(form, formSourcesOf(index, formAt))]
      }))
    return (reference, decides) => {
      if (reference._tag === "Output") {
        const output = outputRead(reference.block, reference.key, decides)
        const entered = enteredOf(slot, reference.block, reference.key)
        return entered === undefined
          ? output
          : enteredRead(entered, output.sensitive || output._tag === "Waiting")
      }
      for (const reader of readersOf()) {
        const got = reader(reference.path, decides)
        if (got !== undefined) return got
      }
      return { _tag: "Missing", sensitive: false }
    }
  }

  const derivedOutputs = (
    slot: Slot,
    form = formNowAt(slot.index),
  ): ReadonlyMap<string, Held<string>> | undefined => {
    switch (slot.node.class) {
      case "form": {
        if (form === undefined) return undefined
        const outputs = outputsOf(form, slot.formOutputs, formSourcesOf(slot.index))
        return new Map(
          Array.from(outputs).flatMap(([key, value]) =>
            value === "rendering" || isWaiting(value) ? [] : [[key, value] as const],
          ),
        )
      }
      case "credential":
        return runbook().credentialSlotAt.has(slot.index)
          ? credentials.outputs(slot.index)
          : undefined
      case "display":
      case "task":
        return undefined
    }
  }

  const readsAsSubmitted = (slot: Slot): boolean =>
    instructionMode() &&
    configuredAs(slot.node, "form") !== undefined &&
    notReady(slot) === undefined

  const outputsPublished = (slot: Slot): ReadonlyMap<string, Held<string>> | undefined =>
    worldRead() === "now" ? outputsLogged(slot) : outputsInWorld(slot)

  const outputsLogged = (slot: Slot): ReadonlyMap<string, Held<string>> | undefined =>
    inOnePass(({ askedOf }) => {
      askedOf.add(slot.index)
      return outputsOfRun(runAt(slot.index)) ?? records.get(slot.index)?.published
    })

  const outputsInWorld = (slot: Slot): ReadonlyMap<string, Held<string>> | undefined =>
    inOnePass(({ published }) => {
      if (!published.has(slot.index)) {
        tally.derived()
        const as = worldRead()
        published.set(slot.index, undefined)
        published.set(
          slot.index,
          typeof as !== "string" ? derivedAsAsked(slot, as) : derivedOnceTrusted(slot),
        )
      }
      return published.get(slot.index)
    })

  const derivedAsAsked = (
    slot: Slot,
    press: Press,
  ): ReadonlyMap<string, Held<string>> | undefined => {
    switch (slot.node.class) {
      case "form":
        return press.gave.has(slot.index)
          ? derivedOutputs(slot, press.forms.get(slot.index)?.now)
          : undefined
      case "credential":
        return renewed(slot, press.outputs.get(slot.index))
      case "display":
      case "task":
        return press.outputs.get(slot.index)
    }
  }

  const renewed = (
    slot: Slot,
    then: ReadonlyMap<string, Held<string>> | undefined,
  ): ReadonlyMap<string, Held<string>> | undefined => {
    const credential = runbook().credentialSlotAt.get(slot.index)
    const now = outputsLogged(slot)
    if (credential === undefined || then === undefined || now === undefined) return then
    const declared = credential.node.block.outputs(credential.node.props)
    return new Map(
      Array.from(then, ([key, value]) => [
        key,
        (declared[key]?.renews === true ? now.get(key) : undefined) ?? value,
      ]),
    )
  }

  const derivedOnceTrusted = (slot: Slot): ReadonlyMap<string, Held<string>> | undefined => {
    switch (slot.node.class) {
      case "form":
        return statusOf(slot)?._tag === "Done" || readsAsSubmitted(slot)
          ? derivedOutputs(slot)
          : undefined
      case "credential": {
        if (statusOf(slot)?._tag !== "Done" || !credentials.comesBack(slot.index))
          return outputsLogged(slot)
        const request = credentialRequestOf(slot)
        return credentials.savedOutputs(
          slot.index,
          Result.isSuccess(request) ? request.success : undefined,
        )
      }
      case "display":
      case "task":
        return outputsLogged(slot)
    }
  }

  const earlierRunOf = (slot: Slot): boolean => {
    const run = runAt(slot.index)
    return (
      slot.readsOutsideState && run?.fromEarlierRun === true && (outputsOfRun(run)?.size ?? 0) > 0
    )
  }

  const keptAt = (index: number): ReadonlyMap<string, Held<string>> | undefined => {
    const state = runAt(index)?.state
    return state?._tag === "Failed" ? Option.getOrUndefined(state.kept) : undefined
  }

  return {
    outputsPublished,
    outputsAsRead,
    outputRead,
    blocksBehind,
    enteredOf,
    referenceReaderOf,
    declaredOutputsOf,
    declaresSensitive,
    derivedOutputs,
    readsAsSubmitted,
    earlierRunOf,
    keptAt,
  }
}
