import type { FieldValue } from "@runbooks/blocks-core/form"
import { type BlockNode, valueSources } from "../../document/document.ts"
import { filledRead, type FillSources, NOT_DONE } from "../../document/fill.ts"
import { signInFor } from "../../document/suggestFrom.ts"
import { decidedRead } from "../../document/valueTemplate.ts"
import {
  type Form,
  type FormOutputs,
  type FormSources,
  heldFill,
  linkedFieldsOf,
  readValuesOf,
} from "../form.ts"
import type { Held } from "../held.ts"
import type { Linked } from "../linked.ts"
import { inheritsFields, inputsReadBy } from "../nodeReads.ts"
import type { BlockForm, Slot, Submit } from "../session.ts"
import type { ReadsHost } from "../sessionReads.ts"
import type { ReadPass } from "./pass.ts"

type FormAt = (index: number) => Form | undefined

interface FormReadsHost
  extends
    Pick<ReadsHost, "options" | "tally" | "runbook" | "instructionMode" | "renderOfValue">,
    Pick<ReadPass, "formHeld" | "worldRead" | "reading" | "inOneRead"> {
  readonly outputsAsRead: (slot: Slot, formAt: FormAt) => FormOutputs | undefined
  readonly earlierRunOf: (slot: Slot) => boolean
  readonly declaresSensitive: (slot: Slot, key: string) => boolean
}

export interface FormReads {
  readonly formNowAt: FormAt
  readonly submitStateOf: (index: number) => BlockForm["submit"]["state"]
  readonly readFormAt: FormAt
  readonly signInFormAt: FormAt
  readonly formReaderOf: (kind: BlockNode["class"]) => FormAt
  readonly submittedOrLive: (index: number) => boolean
  readonly readsLive: (index: number) => boolean
  readonly valueSourcesOf: (node: BlockNode) => ReadonlyArray<number>
  readonly formSourcesOf: (index: number, formAt?: FormAt) => FormSources
  readonly formValuesOf: (
    node: BlockNode,
    formAt?: FormAt,
  ) => {
    readonly values: ReadonlyMap<string, Held<FieldValue>>
    readonly pending: ReadonlySet<string>
  }
  readonly fillSourcesOf: (node: BlockNode, formAt?: FormAt) => FillSources
}

export const makeFormReads = (host: FormReadsHost): FormReads => {
  const { options, tally, runbook, instructionMode, renderOfValue } = host
  const { formHeld, worldRead, reading, inOneRead } = host
  const { outputsAsRead, earlierRunOf, declaresSensitive } = host

  const formNowAt = (index: number): Form | undefined => formHeld(index)?.now

  const submitStateOf = (index: number): Submit["state"] => formHeld(index)?.submit.state ?? "never"

  const readFormAt = (index: number): Form | undefined => {
    const as = worldRead()
    if (typeof as !== "string") return as.forms.get(index)?.read
    return readsLive(index) ? formNowAt(index) : formHeld(index)?.start
  }

  const signInFormAt = (index: number): Form | undefined => {
    const as = worldRead()
    if (typeof as !== "string") return as.forms.get(index)?.signIn
    const submit = formHeld(index)?.submit
    return instructionMode() ||
      options.formValues === "live" ||
      submit === undefined ||
      submit.state === "never"
      ? readFormAt(index)
      : submit.last
  }

  const formReaderOf = (kind: BlockNode["class"]): ((index: number) => Form | undefined) => {
    switch (kind) {
      case "credential":
        return signInFormAt
      case "display":
      case "form":
      case "task":
        return readFormAt
    }
  }

  const submittedOrLive = (index: number): boolean => {
    const node = runbook().slotAt.get(index)?.node
    if (options.formValues === "live" || node === undefined) return true
    switch (node.class) {
      case "form":
        return node.nestedIn !== undefined || submitStateOf(index) !== "never"
      case "display":
      case "task":
      case "credential":
        return true
    }
  }

  const readsLive = (index: number): boolean => instructionMode() || submittedOrLive(index)

  const valueSourcesOf = (node: BlockNode): ReadonlyArray<number> =>
    valueSources(node, node.index, (named) => runbook().blockIndices.get(named)).filter(
      (index) => index !== undefined,
    )

  const inheritsAt = (index: number): boolean => {
    const node = runbook().document.blocks[index]
    return node !== undefined && inheritsFields(node)
  }

  const formSourcesOf = (
    index: number,
    formAt: (index: number) => Form | undefined = readFormAt,
  ): FormSources => {
    const node = runbook().document.blocks[index]
    return {
      inherits: inheritsAt(index),
      field: (name) => {
        if (node === undefined || reading.has(index)) return undefined
        return readingFrom(index, formAt, (read) => {
          for (const { index: at } of [...inputsReadBy(node, runbook().blockIndices)].reverse()) {
            const linked = read.values(at)?.get(name)
            if (linked !== undefined) return linked
          }
          return undefined
        })
      },
      output: (block, key) => {
        if (reading.has(index)) return "notRun"
        const slot = runbook().slots.find((candidate) => candidate.id === block)
        return readingFrom(index, formAt, (read) => {
          const outputs = slot === undefined ? undefined : read.outputs(slot)
          return outputs === undefined ? "notRun" : outputs.get(key)
        })
      },
      render: renderOfValue(index),
      fromEarlierRun: (block) => {
        const slot = runbook().slots.find((candidate) => candidate.id === block)
        return slot !== undefined && earlierRunOf(slot)
      },
      suggestedBy: (provider) =>
        node === undefined
          ? undefined
          : signInFor(runbook().document.blocks, node.shared, provider)?.id,
      sensitive: (named) => {
        if (node === undefined) return false
        if (named._tag === "Output") {
          const slot = runbook().slots.find((candidate) => candidate.id === named.block)
          return slot !== undefined && declaresSensitive(slot, named.key)
        }
        for (const { index: at } of [...inputsReadBy(node, runbook().blockIndices)].reverse()) {
          const field = formAt(at)?.find((entry) => entry.field.name === named.name)?.field
          if (field !== undefined) return field.sensitive
        }
        return false
      },
    }
  }

  const readingFrom = <A>(
    index: number,
    formAt: (index: number) => Form | undefined,
    work: (read: {
      readonly values: (index: number) => ReadonlyMap<string, Linked<Held<FieldValue>>> | undefined
      readonly outputs: (slot: Slot) => FormOutputs | undefined
    }) => A,
  ): A =>
    inOneRead(index, ({ values, outputs }) =>
      work({
        values: (at) => {
          if (!values.has(at)) {
            tally.read()
            const form = formAt(at)
            values.set(
              at,
              form === undefined ? undefined : linkedFieldsOf(form, formSourcesOf(at, formAt)),
            )
          }
          return values.get(at)
        },
        outputs: (slot) => {
          if (!outputs.has(slot.index)) {
            tally.read()
            outputs.set(slot.index, outputsAsRead(slot, formAt))
          }
          return outputs.get(slot.index)
        },
      }),
    )

  const formValuesOf = (
    node: BlockNode,
    formAt: (index: number) => Form | undefined = readFormAt,
  ) => {
    const values = new Map<string, Held<FieldValue>>()
    const pending = new Set<string>()
    for (const index of valueSourcesOf(node)) {
      const form = formAt(index)
      if (form === undefined) continue
      const read = readValuesOf(form, formSourcesOf(index, formAt))
      for (const [name, held] of read.held) {
        values.set(name, held)
        if (read.pending.has(name)) pending.add(name)
        else pending.delete(name)
      }
    }
    return { values, pending }
  }

  const fillSourcesOf = (
    node: BlockNode,
    formAt: (index: number) => Form | undefined = readFormAt,
  ): FillSources => {
    const { values, pending } = formValuesOf(node, formAt)
    return {
      input: ([name, ...keys], decides) => {
        const held = name === undefined ? undefined : values.get(name)
        if (held === undefined) return undefined
        return heldFill(held, keys, pending.has(name!) ? "notDone" : "done", decides)
      },
      output: (block, key, decides) => {
        const slot = runbook().slots.find((candidate) => candidate.id === block)
        const published = slot === undefined ? undefined : outputsAsRead(slot, formAt)
        const given = published?.get(key)
        if (given === "rendering") return NOT_DONE
        return filledRead(
          decidedRead(
            given?.value,
            slot === undefined ? "none" : published === undefined ? "notDone" : "done",
            decides,
          ),
          "",
        )
      },
    }
  }

  return {
    formNowAt,
    submitStateOf,
    readFormAt,
    signInFormAt,
    formReaderOf,
    submittedOrLive,
    readsLive,
    valueSourcesOf,
    formSourcesOf,
    formValuesOf,
    fillSourcesOf,
  }
}
