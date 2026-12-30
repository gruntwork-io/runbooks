import { type BlockId, ifClass, roleKey } from "@runbooks/blocks-core/contract"
import { Blocker } from "@runbooks/blocks-core/status"
import { Array as Arr } from "effect"
import type { BlockNode } from "../../document/document.ts"
import { outputsRead } from "../../document/templateReferences.ts"
import { evaluate, type Hold } from "../../document/valueTemplate.ts"
import {
  fieldErrors,
  fieldViews,
  type Form,
  inputsIn,
  isChanged,
  namesReadElsewhere,
  renderingFieldsOf,
  unreviewedOf,
} from "../form.ts"
import { lookupFrom } from "../nextRun.ts"
import { lookupOrder } from "../nodeReads.ts"
import type { Origin, Refusal } from "../protocol.ts"
import type { Slot } from "../session.ts"
import type { ReadsHost } from "../sessionReads.ts"
import type { ConditionsRead } from "./conditions.ts"
import type { FormAt, FormReads } from "./forms.ts"
import type { OutputReads } from "./outputs.ts"
import type { ReadPass } from "./pass.ts"
import type { SignInReads } from "./signIns.ts"

interface InputReadsHost
  extends
    Pick<ReadsHost, "tally" | "runbook" | "credentials" | "instructionMode" | "liveWaits">,
    Pick<ReadPass, "inOnePass">,
    Pick<
      FormReads,
      | "formNowAt"
      | "readFormAt"
      | "signInFormAt"
      | "formReaderOf"
      | "submittedOrLive"
      | "formSourcesOf"
    >,
    Pick<SignInReads, "rolesOfCredential" | "rolesNeededBy">,
    Pick<OutputReads, "outputsPublished" | "enteredOf" | "referenceReaderOf">,
    Pick<ConditionsRead, "conditionOf" | "hiddenAt"> {}

type ReadsForms = ReadonlyArray<{ readonly index: number; readonly id: BlockId }>
type BlockedRefusal = Extract<Refusal, { readonly _tag: "Blocked" }>

export interface InputReads {
  readonly outputKeysHeld: (slot: Slot, block: BlockId) => ReadonlySet<string>
  readonly outputKeysTaken: (
    slot: Slot,
    read: Slot["readsOutputs"][number],
  ) => ReadonlyArray<string>
  readonly heldByInputs: (kind: BlockNode["class"]) => boolean
  readonly emptyInputsOf: (slot: Slot) => ReadonlyArray<Blocker>
  readonly waitingInputsIn: (
    reads: ReadsForms,
    inputs: ReadonlyArray<string>,
    formAt: FormAt,
  ) => ReadonlyArray<Blocker>
  readonly emptyInputsIn: (
    reads: ReadsForms,
    inputs: ReadonlyArray<string>,
    formAt: FormAt,
  ) => ReadonlyArray<Blocker>
  readonly renderingRead: (slot: Slot) => ReadonlyArray<Blocker>
  readonly stillRendering: (slot: Slot) => BlockedRefusal | undefined
  readonly unsubmittedReadBy: (slot: Slot) => ReadonlyArray<Blocker>
  readonly unsubmittedFor: (
    slot: Slot,
    origin: Origin,
    held?: ReadonlyArray<Blocker>,
  ) => BlockedRefusal | undefined
  readonly unsubmittedHolding: (slot: Slot) => ReadonlyArray<Blocker>
  readonly reviewFor: (
    slot: Slot,
    origin: Origin,
  ) => Extract<Refusal, { readonly _tag: "NeedsReview" }> | undefined
}

export const makeInputReads = (host: InputReadsHost): InputReads => {
  const { tally, runbook, credentials, instructionMode, liveWaits, inOnePass } = host
  const { formNowAt, readFormAt, signInFormAt, formReaderOf, submittedOrLive, formSourcesOf } = host
  const { rolesOfCredential, rolesNeededBy, outputsPublished, enteredOf, referenceReaderOf } = host
  const { conditionOf, hiddenAt } = host

  const givingForm = (index: number): Slot | undefined => {
    const slot = runbook().slotAt.get(index)
    if (slot === undefined || ifClass(slot.node, "form") === undefined) return undefined
    return outputsPublished(slot) === undefined ? undefined : slot
  }

  const renderingRead = (slot: Slot): ReadonlyArray<Blocker> => {
    const found = new Map<string, Blocker>()
    const add = (
      block: BlockId,
      index: number,
      form: Form | undefined,
      formAt: FormAt,
      named?: ReadonlySet<string | undefined>,
    ) => {
      if (form === undefined || named?.size === 0) return
      for (const input of renderingFieldsOf(form, formSourcesOf(index, formAt)))
        if (named?.has(input) !== false)
          found.set(JSON.stringify([block, input]), { _tag: "EmptyInput", block, input })
    }
    const formAt = formReaderOf(slot.node.class)
    for (const { index, id: form } of slot.reads) add(form, index, formAt(index), formAt)
    add(slot.id, slot.index, formNowAt(slot.index), formAt)
    for (const read of heldByInputs(slot.node.class) ? slot.readsOutputs : []) {
      const target = givingForm(read.index)
      if (target === undefined) continue
      const fields = outputKeysTaken(slot, read).map((key) => target.formOutputs[key]?.field)
      add(read.id, read.index, formAt(read.index), formAt, new Set(fields))
    }
    for (const index of [slot.index, ...(runbook().enclosing.get(slot.index) ?? [])]) {
      const node = runbook().document.blocks[index]
      const condition = node === undefined ? undefined : conditionOf(node)
      if (condition?._tag !== "Output") continue
      const target = givingForm(runbook().blockIndices.get(condition.block) ?? -1)
      if (target === undefined) continue
      const fields = new Set([target.formOutputs[condition.key]?.field])
      add(target.id, target.index, readFormAt(target.index), readFormAt, fields)
    }
    for (const { signIn, wanted } of rolesNeededBy(slot)) {
      if (credentials.stateOf(signIn.index)?._tag !== "Ready") continue
      const names = new Set(wanted.map(roleKey))
      for (const { role, id: roleId } of rolesOfCredential(signIn)) {
        if (roleId._tag !== "Pending" || !names.has(roleKey(role.role))) continue
        // Only outputs: a sign-in whose own inputs render is Blocked itself.
        for (const { block, key } of outputsRead(role.id ?? "")) {
          const target = givingForm(runbook().blockIndices.get(block) ?? -1)
          if (target === undefined) continue
          const fields = new Set([target.formOutputs[key]?.field])
          add(target.id, target.index, signInFormAt(target.index), signInFormAt, fields)
        }
      }
    }
    return Array.from(found.values())
  }

  const unsubmittedReadBy = (slot: Slot): ReadonlyArray<Blocker> => {
    if (instructionMode() || ifClass(slot.node, "form") !== undefined) return []
    const found: Blocker[] = []
    const seen = new Set<number>()
    const visit = (form: { readonly index: number; readonly id: BlockId }): void => {
      const { index } = form
      if (seen.has(index)) return
      seen.add(index)
      const now = formNowAt(index)
      if (now === undefined) return
      if (!submittedOrLive(index) && isChanged(now, formSourcesOf(index)) && !hiddenAt(index))
        found.push(
          fieldErrors(now, formSourcesOf(index)).length > 0
            ? { _tag: "WaitingFor", block: form.id, capability: "values" }
            : { _tag: "Unsubmitted", block: form.id },
        )
      const read = readFormAt(index)
      const from = runbook().slotAt.get(index)?.reads ?? []
      if (read === undefined || from.length === 0) return
      for (const name of namesReadElsewhere(read)) {
        const owner = [...from]
          .reverse()
          .find(({ index: at }) => formNowAt(at)?.some(({ field }) => field.name === name))
        if (owner !== undefined) visit(owner)
      }
    }
    for (const read of slot.reads) visit(read)
    return found
  }

  const unsubmittedFor = (
    slot: Slot,
    origin: Origin,
    held = unsubmittedReadBy(slot),
  ): Extract<Refusal, { readonly _tag: "Blocked" }> | undefined => {
    const neverSubmitted =
      origin === "agent" ? slot.reads.find(({ index }) => !submittedOrLive(index)) : undefined
    const by: ReadonlyArray<Blocker> =
      neverSubmitted === undefined
        ? held
        : [{ _tag: "WaitingFor", block: neverSubmitted.id, capability: "values" }]
    return Arr.isReadonlyArrayNonEmpty(by) ? { _tag: "Blocked", by } : undefined
  }

  const holdsOf = (slot: Slot): ReadonlyArray<Hold> =>
    inOnePass(({ holds }) => {
      const known = holds.get(slot.index)
      if (known !== undefined) return known
      tally.evaluated()
      const read = referenceReaderOf(slot, formReaderOf(slot.node.class))
      const lookup = lookupFrom(read)
      const found = slot.templates.flatMap(
        ({ template, mode }) => evaluate(template, lookup, mode).holds,
      )
      holds.set(slot.index, found)
      return found
    })

  const outputKeysHeld = (slot: Slot, block: BlockId): ReadonlySet<string> =>
    new Set(
      holdsOf(slot).flatMap(({ reference }) =>
        reference._tag === "Output" && reference.block === block ? [reference.key] : [],
      ),
    )

  const outputKeysTaken = (
    slot: Slot,
    { id, keys, filledOnly }: Slot["readsOutputs"][number],
  ): ReadonlyArray<string> => {
    const held = filledOnly.size === 0 ? undefined : outputKeysHeld(slot, id)
    return Array.from(keys)
      .filter((key) => !filledOnly.has(key) || held?.has(key) === true)
      .filter((key) => enteredOf(slot, id, key) === undefined)
  }

  const inputsHeld = (slot: Slot): ReadonlyArray<string> => [
    ...new Set([
      ...slot.node.inputs.flatMap(({ path, filledIn }) => (filledIn === true ? [] : [path])),
      ...holdsOf(slot).flatMap(({ reference, decides }) =>
        reference._tag === "Input" && !decides ? [reference.path.join(".")] : [],
      ),
    ]),
  ]

  const heldByInputs = (kind: BlockNode["class"]): boolean => {
    switch (kind) {
      case "form":
        return false
      case "display":
      case "task":
      case "credential":
        return true
    }
  }

  const emptyInputsOf = (slot: Slot): ReadonlyArray<Blocker> =>
    heldByInputs(slot.node.class)
      ? emptyInputsIn(
          lookupOrder(slot.node, slot, slot.reads),
          inputsHeld(slot),
          formReaderOf(slot.node.class),
        )
      : []

  const formsLastFirst = (
    reads: ReadonlyArray<{ readonly index: number; readonly id: BlockId }>,
    formAt: FormAt,
  ) =>
    [...reads].reverse().flatMap((read) => {
      const form = formAt(read.index)
      if (form === undefined) return []
      const sources = formSourcesOf(read.index, formAt)
      let inputIn: ReturnType<typeof inputsIn> | undefined
      return [
        {
          block: read.id,
          inputIn: (input: string) => (inputIn ??= inputsIn(form, sources))(input),
        },
      ]
    })

  const waitingInputsIn = (
    reads: ReadonlyArray<{ readonly index: number; readonly id: BlockId }>,
    inputs: ReadonlyArray<string>,
    formAt: FormAt,
  ): ReadonlyArray<Blocker> => {
    const lastFirst = formsLastFirst(reads, formAt)
    const forms = new Set(
      inputs.flatMap((input) => {
        const holder = lastFirst.find(({ inputIn }) => inputIn(input) !== "absent")
        return holder === undefined ? [] : [holder.block]
      }),
    )
    return Array.from(forms, (block): Blocker => ({
      _tag: "WaitingFor",
      block,
      capability: "values",
    }))
  }

  const emptyInputsIn = (
    reads: ReadonlyArray<{ readonly index: number; readonly id: BlockId }>,
    inputs: ReadonlyArray<string>,
    formAt: FormAt,
  ): ReadonlyArray<Blocker> => {
    const lastFirst = formsLastFirst(reads, formAt)
    return inputs.flatMap((input) => {
      for (const { block, inputIn } of lastFirst) {
        switch (inputIn(input)) {
          case "absent":
            continue
          case "empty":
            return [{ _tag: "EmptyInput" as const, block, input }]
          case "ready":
            return []
        }
      }
      return []
    })
  }

  // A run that was let through keeps what it was pressed with: nothing typed since holds its step.
  const unsubmittedHolding = (slot: Slot): ReadonlyArray<Blocker> =>
    liveWaits(slot.id).some(
      ({ startsItself, unsubmitted }) => startsItself && unsubmitted.length === 0,
    )
      ? []
      : unsubmittedReadBy(slot)

  const stillRendering = (
    slot: Slot,
  ): Extract<Refusal, { readonly _tag: "Blocked" }> | undefined => {
    const by = renderingRead(slot)
    return Arr.isReadonlyArrayNonEmpty(by) ? { _tag: "Blocked", by } : undefined
  }

  const reviewFor = (
    slot: Slot,
    origin: Origin,
  ): Extract<Refusal, { readonly _tag: "NeedsReview" }> | undefined => {
    switch (origin) {
      case "person":
        return undefined
      case "agent":
        break
    }
    for (const { index, id: form } of [...slot.reads, slot]) {
      const held = formNowAt(index)
      const sources = formSourcesOf(index)
      const [first, ...rest] = held === undefined ? [] : unreviewedOf(held, sources)
      if (held !== undefined && first !== undefined)
        return {
          _tag: "NeedsReview",
          form,
          fields: fieldViews(held, sources),
          unreviewed: [first, ...rest],
        }
    }
    return undefined
  }

  return {
    outputKeysHeld,
    outputKeysTaken,
    heldByInputs,
    emptyInputsOf,
    waitingInputsIn,
    emptyInputsIn,
    renderingRead,
    stillRendering,
    unsubmittedReadBy,
    unsubmittedFor,
    unsubmittedHolding,
    reviewFor,
  }
}
