import { type BlockId, ifClass, roleKey } from "@runbooks/blocks-core/contract"
import { Blocker } from "@runbooks/blocks-core/status"
import { Array as Arr, Option, Predicate, Schema } from "effect"
import { type CredentialState, holdsRun, whyUnreached } from "../../credential/lifecycle.ts"
import { outputsRead } from "../../document/templateReferences.ts"
import {
  fieldOutputsOf,
  type Form,
  isReadable,
  isTypedOver,
  optionsWaitFor,
  prefillWaits,
  typedWaits,
} from "../form.ts"
import type { Refusal } from "../protocol.ts"
import type { ConfiguredCredential, Run, Slot, Wait } from "../session.ts"
import type { ReadsHost } from "../sessionReads.ts"
import type { FormAt, FormReads } from "./forms.ts"
import type { InputReads } from "./inputs.ts"
import type { OutputReads } from "./outputs.ts"
import type { ReadPass } from "./pass.ts"
import type { SignInReads } from "./signIns.ts"

const sameBlocker = Schema.toEquivalence(Blocker)

const textsIn = (value: unknown): ReadonlyArray<string> => {
  if (Predicate.isString(value)) return [value]
  if (Arr.isArray(value)) return value.flatMap(textsIn)
  return Predicate.isObject(value) ? Object.values(value).flatMap(textsIn) : []
}

interface BlockerReadsHost
  extends
    Pick<ReadsHost, "tally" | "runbook" | "records" | "credentials" | "trusted">,
    Pick<ReadPass, "worldRead" | "inOnePass">,
    Pick<FormReads, "formNowAt" | "signInFormAt" | "formReaderOf" | "formSourcesOf">,
    Pick<SignInReads, "rolesOfCredential" | "rolesNeededBy" | "ignoresTargetsOf">,
    Pick<OutputReads, "blocksBehind" | "enteredOf" | "keptAt">,
    Pick<
      InputReads,
      | "outputKeysHeld"
      | "outputKeysTaken"
      | "heldByInputs"
      | "emptyInputsOf"
      | "waitingInputsIn"
      | "emptyInputsIn"
      | "renderingRead"
    > {
  readonly isDone: (index: number) => boolean
}

export interface BlockerReads {
  readonly blockersOf: (slot: Slot) => ReadonlyArray<Blocker>
  readonly usersRunning: (target: Slot) => ReadonlyArray<BlockId>
  readonly asRefused: (slot: Slot, refusal: Refusal | undefined) => Refusal | undefined
}

export const makeBlockerReads = (host: BlockerReadsHost): BlockerReads => {
  const { tally, runbook, records, credentials, trusted, worldRead, inOnePass } = host
  const { formNowAt, signInFormAt, formReaderOf, formSourcesOf } = host
  const { rolesOfCredential, rolesNeededBy, ignoresTargetsOf } = host
  const { blocksBehind, enteredOf, keptAt, outputKeysHeld, outputKeysTaken } = host
  const { heldByInputs, emptyInputsOf, waitingInputsIn, emptyInputsIn } = host
  const { renderingRead, isDone } = host

  const isSatisfied = ({ target, blocker, outputsOnly }: Wait, formAt: FormAt): boolean => {
    switch (blocker.capability) {
      case "values": {
        const form = formAt(target)
        return form !== undefined && isReadable(form, formSourcesOf(target, formAt))
      }
      case "run":
        return isDone(target) || (outputsOnly && keptAt(target) !== undefined)
      case "env":
      case "git-credential":
      case "repository":
        return isDone(target)
    }
  }

  const listRunning = (): ReadonlyArray<Run> => {
    tally.listed()
    return Array.from(records.values())
      .flatMap(({ run }) => (run?.state._tag === "Running" ? [run] : []))
      .sort((a, b) => a.slot.index - b.slot.index)
  }

  const runningNow = (): ReadonlyArray<Run> => inOnePass((pass) => (pass.running ??= listRunning()))

  const usersRunning = (target: Slot): ReadonlyArray<BlockId> =>
    runningNow().flatMap(({ slot }) =>
      slot.waits.some(
        ({ target: waited, blocker }) =>
          waited === target.index &&
          (blocker.capability === "env" || blocker.capability === "git-credential"),
      )
        ? [slot.id]
        : [],
    )

  const exclusiveOf = (slot: Slot): ReadonlyArray<Blocker> => {
    if (Option.isNone(slot.runnable)) return []
    const self = slot.runnable.value
    return runningNow().flatMap((run) => {
      if (Option.isNone(run.slot.runnable)) return []
      const running = run.slot.runnable.value
      const runsAlone =
        running.exclusive && self.runsCommands
          ? ("running" as const)
          : self.exclusive && running.runsCommands
            ? ("waiting" as const)
            : undefined
      return runsAlone === undefined
        ? []
        : [{ _tag: "Exclusive" as const, block: run.slot.id, runsAlone }]
    })
  }

  const readBesideFields = (slot: Slot, form: Form, block: BlockId): boolean => {
    const defaults = new Set<unknown>(form.map(({ field }) => field.default))
    const texts = [
      ...slot.node.templates.map(({ text }) => text),
      ...textsIn([slot.node._tag === "Configured" && slot.node.props, slot.node.shared]).filter(
        (text) => !defaults.has(text),
      ),
      ...(runbook().texts.get(slot.index)?.values() ?? []),
    ]
    return outputsRead(...texts).some((read) => read.block === block)
  }

  const waitsOnlyForFields = (slot: Slot, { target, blocker, outputsOnly }: Wait): boolean => {
    const form = formNowAt(slot.index)
    const read = slot.readsOutputs.find(({ index }) => index === target)
    const ofForm = ifClass(slot.node, "form") !== undefined
    const ofTask = ifClass(slot.node, "task") !== undefined && outputsOnly
    if ((!ofForm && !ofTask) || blocker.capability !== "run") return false
    if (form === undefined || read === undefined) return false
    const byFields = fieldOutputsOf(form).get(blocker.block)
    return (
      byFields !== undefined &&
      Array.from(read.keys).every((key) => byFields.has(key)) &&
      !optionsWaitFor(form, formSourcesOf(slot.index)).has(blocker.block) &&
      (ofForm || (isTypedOver(form, blocker.block) && !readBesideFields(slot, form, blocker.block)))
    )
  }

  const enteredInPlace = (slot: Slot, { target, outputsOnly, onlyTemplated }: Wait): boolean => {
    const read = slot.readsOutputs.find(({ index }) => index === target)
    return (
      outputsOnly &&
      read !== undefined &&
      Array.from(onlyTemplated ? outputKeysHeld(slot, read.id) : read.keys).every(
        (key) => enteredOf(slot, read.id, key) !== undefined,
      )
    )
  }

  const armTakesNoRead = (slot: Slot, { onlyTemplated, blocker }: Wait): boolean =>
    onlyTemplated && outputKeysHeld(slot, blocker.block).size === 0

  const blockersOf = (slot: Slot): ReadonlyArray<Blocker> => {
    const waiting = slot.waits
      .filter((wait) => !isSatisfied(wait, formReaderOf(slot.node.class)))
      .filter((wait) => !waitsOnlyForFields(slot, wait))
      .filter((wait) => !armTakesNoRead(slot, wait))
      .filter((wait) => !enteredInPlace(slot, wait))
      .map((wait) => wait.blocker)
    const listed: ReadonlyArray<Blocker> = [
      ...(trusted() || worldRead() === "trusted" ? [] : [{ _tag: "Untrusted" as const }]),
      ...waiting,
      ...emptyInputsOf(slot),
      ...(heldByInputs(slot.node.class)
        ? [...prefillHeld(slot), ...heldByOwnTyped(slot), ...heldBehindForms(slot)]
        : []),
      ...targetBlockersOf(slot),
      ...exclusiveOf(slot),
    ]
    return Arr.dedupeWith(listed, sameBlocker)
  }

  const targetBlockersOf = (slot: Slot): ReadonlyArray<Blocker> =>
    rolesNeededBy(slot).flatMap(({ signIn, wanted }) => unreachedIn(slot, signIn, wanted))

  const shownRow = (signIn: ConfiguredCredential, state: CredentialState, name: string) => {
    const shown = credentials.shown(signIn.index, state)
    return shown?._tag === "Ready" ? shown.reach?.find(({ role }) => role === name) : undefined
  }

  const asRefused = (slot: Slot, refusal: Refusal | undefined): Refusal | undefined => {
    if (refusal?._tag !== "Blocked") return refusal
    const needed = rolesNeededBy(slot)
    const by = Arr.map(refusal.by, (blocker) => {
      if (blocker._tag !== "TargetUnreachable") return blocker
      const signIn = needed.find((n) => n.signIn.id === blocker.block)?.signIn
      const state = signIn === undefined ? undefined : credentials.stateOf(signIn.index)
      if (signIn === undefined || state?._tag !== "Ready") return blocker
      const message = shownRow(signIn, state, blocker.role)?.message
      return message === undefined ? blocker : { ...blocker, message }
    })
    return { _tag: "Blocked", by }
  }

  const unreachedIn = (
    slot: Slot,
    signIn: ConfiguredCredential,
    wanted: ReadonlyArray<string>,
  ): ReadonlyArray<Blocker> => {
    const state = credentials.stateOf(signIn.index)
    if (state?._tag !== "Ready") return []
    const reads = rolesOfCredential(signIn)
    return wanted.flatMap((name): ReadonlyArray<Blocker> => {
      const read = reads.find(({ role }) => roleKey(role.role) === roleKey(name))
      if (read === undefined) return []
      const unreachable = (): Blocker => {
        const row = shownRow(signIn, state, read.role.role)
        const noun = signIn.block.reach?.noun.one
        const why = row === undefined ? undefined : whyUnreached(row.status)
        return {
          _tag: "TargetUnreachable",
          block: signIn.id,
          role: read.role.role,
          ...(row?.label === undefined ? {} : { label: row.label }),
          ...(noun === undefined ? {} : { noun }),
          ...(why === undefined ? {} : { why }),
        }
      }
      switch (read.id._tag) {
        case "NotNeeded":
          return []
        case "Invalid":
          return [unreachable()]
        case "Pending": {
          const waiting = read.id.blocks.flatMap((block): ReadonlyArray<Blocker> => {
            const target = runbook().slots.find((candidate) => candidate.id === block)
            return target === undefined || isDone(target.index)
              ? []
              : [{ _tag: "WaitingFor", block, capability: "run" }]
          })
          const forms = runbook().slotAt.get(signIn.index)?.reads ?? []
          const held = waitingInputsIn(forms, read.id.waited ?? [], signInFormAt)
          const empty = emptyInputsIn(forms, read.id.inputs, signInFormAt)
          const behind = outputsRead(read.role.id ?? "").flatMap(({ block, key }) =>
            waitedFor(blocksBehind(block, key, signInFormAt)),
          )
          const by = [...waiting, ...held, ...empty, ...behind]
          if (by.length > 0) return by
          return renderingRead(slot).length > 0 ? [] : [unreachable()]
        }
        case "Own":
        case "Known": {
          if (ignoresTargetsOf(state)) return []
          const row = (state.reach ?? []).find(({ role }) => roleKey(role) === roleKey(name))
          return row !== undefined && holdsRun(row.status) ? [unreachable()] : []
        }
      }
    })
  }

  const waitedFor = (blocks: ReadonlyArray<BlockId>): ReadonlyArray<Blocker> =>
    blocks.map((block) => ({ _tag: "WaitingFor", block, capability: "run" }))

  const heldBehindForms = (slot: Slot): ReadonlyArray<Blocker> => {
    const formAt = formReaderOf(slot.node.class)
    return slot.readsOutputs.flatMap((read) =>
      outputKeysTaken(slot, read).flatMap((key) => waitedFor(blocksBehind(read.id, key, formAt))),
    )
  }

  const heldByOwnTyped = (slot: Slot): ReadonlyArray<Blocker> => {
    const form = formNowAt(slot.index)
    return form === undefined ? [] : waitedFor(typedWaits(form, formSourcesOf(slot.index)))
  }

  const prefillHeld = (slot: Slot): ReadonlyArray<Blocker> => {
    if (!runbook().reachingPrefill.has(slot.index)) return []
    const formAt = formReaderOf(slot.node.class)
    const read = slot.reads.flatMap(({ index }) => {
      const form = runbook().reachingPrefill.has(index) ? formAt(index) : undefined
      return form === undefined
        ? []
        : waitedFor(prefillWaits(form, formSourcesOf(index, formAt)).blocks)
    })
    const form = formNowAt(slot.index)
    if (form === undefined) return read
    const { fields, blocks } = prefillWaits(form, formSourcesOf(slot.index))
    return [
      ...read,
      ...fields.map((input): Blocker => ({ _tag: "EmptyInput", block: slot.id, input })),
      ...waitedFor(blocks),
    ]
  }

  return { blockersOf, usersRunning, asRefused }
}
