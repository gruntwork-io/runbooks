import {
  type BlockId,
  type BlockOutputs,
  ifClass,
  type RepositoryRef,
  type RunbookFiles,
  type RunbookTexts,
  TaskFailed,
  type TaskReads,
  type TaskValues,
} from "@runbooks/blocks-core/contract"
import type { AnyBlock } from "@runbooks/blocks-core/registry"
import { withoutSensitiveValues } from "@runbooks/blocks-core/template"
import { Option, Redacted, Result } from "effect"
import { refusedName } from "../../document/writtenNames.ts"
import { fieldViews, readByForm } from "../form.ts"
import { redacted } from "../held.ts"
import { inputsReadBy } from "../nodeReads.ts"
import type { ReadSource, Run, Slot, TaskOf, Upstream } from "../session.ts"
import type { ReadsHost } from "../sessionReads.ts"
import type { ConditionsRead } from "./conditions.ts"
import type { FormReads } from "./forms.ts"
import { type OutputReads, outputsOfRun } from "./outputs.ts"

export const NO_FILES: RunbookTexts = new Map()
const NO_FILE_BYTES: RunbookFiles = new Map()

interface WalkedReads {
  readonly places: ReadonlySet<number>
  readonly sources: ReadonlySet<number>
  /** The output names read of each block, by this one and by the forms it reads through. */
  readonly names: ReadonlyMap<number, ReadonlySet<string>>
}

interface RunReadsHost
  extends
    Pick<ReadsHost, "runbook" | "runAt" | "credentials">,
    Pick<FormReads, "readFormAt" | "formSourcesOf" | "valueSourcesOf" | "formValuesOf">,
    Pick<OutputReads, "outputsPublished" | "enteredOf" | "referenceReaderOf" | "declaredOutputsOf">,
    Pick<ConditionsRead, "conditionOf"> {}

export interface RunReads {
  readonly repositoryRunOf: (slot: Slot) => Run | undefined
  readonly repositoryFor: (slot: Slot) => Option.Option<RepositoryRef>
  readonly readsFor: (slot: Slot) => TaskReads
  readonly walkReads: (slot: Slot) => WalkedReads
  readonly readsOf: (slot: Slot, walked?: WalkedReads) => ReadonlyArray<ReadSource>
  readonly upstreamOf: (slot: Slot) => ReadonlyArray<Upstream>
  readonly formsReadThrough: (slot: Slot) => ReadonlySet<BlockId>
  readonly sensitiveNameRefusal: (
    slot: Slot,
    block: TaskOf<AnyBlock>,
    props: unknown,
    reads: TaskReads,
  ) => TaskFailed | undefined
}

export const makeRunReads = (host: RunReadsHost): RunReads => {
  const { runbook, runAt, credentials } = host
  const { readFormAt, formSourcesOf, valueSourcesOf, formValuesOf } = host
  const { outputsPublished, enteredOf, referenceReaderOf, declaredOutputsOf, conditionOf } = host

  const formsReadThrough = (slot: Slot): ReadonlySet<BlockId> => {
    const conditions = [slot.index, ...(runbook().enclosing.get(slot.index) ?? [])].flatMap(
      (index) => {
        const node = runbook().document.blocks[index]
        const named = node === undefined ? undefined : conditionOf(node)?.block
        const at = named === undefined ? undefined : runbook().blockIndices.get(named)
        return at === undefined ? [] : [at]
      },
    )
    const reached = new Set([slot.index, ...conditions])
    for (const index of reached) {
      if (index !== slot.index && ifClass(runbook().document.blocks[index], "task") !== undefined)
        continue
      const from = runbook().slotAt.get(index)
      if (from !== undefined) {
        const { places, sources } = walkReads(from)
        for (const read of [...places, ...sources]) reached.add(read)
      }
      for (const edge of runbook().document.edges) if (edge.from === index) reached.add(edge.to)
    }
    return new Set(
      Array.from(reached).flatMap((index) => {
        const block = runbook().document.blocks[index]?.id
        return block === undefined ? [] : [block]
      }),
    )
  }

  const repositoryRunOf = (slot: Slot): Run | undefined => {
    const wait = slot.waits.find(({ blocker }) => blocker.capability === "repository")
    return wait === undefined ? undefined : runAt(wait.target)
  }

  const repositoryFor = (slot: Slot): Option.Option<RepositoryRef> => {
    const state = repositoryRunOf(slot)?.state
    return state?._tag === "Done" ? state.repository : Option.none()
  }

  const anySensitive = (slot: Slot, read: ReturnType<typeof referenceReaderOf>): boolean =>
    [...slot.reads, slot].some(({ index }) =>
      (readFormAt(index) ?? []).some(
        ({ field }) => read({ _tag: "Input", path: [field.name] }, false).sensitive,
      ),
    ) ||
    runbook().slots.some((target) =>
      [
        ...Object.keys(declaredOutputsOf(target)),
        ...Object.keys(target.formOutputs),
        ...(outputsPublished(target)?.keys() ?? []),
      ].some((key) => read({ _tag: "Output", block: target.id, key }, false).sensitive),
    ) ||
    [...slot.envOutputs].some(([block, keys]) =>
      [...keys].some((key) => read({ _tag: "Output", block, key }, false).sensitive),
    )

  const fieldTextsOf = (slot: Slot, reads: TaskReads): ReadonlyMap<string, string> => {
    const form = readFormAt(slot.index) ?? []
    const asked = new Set(fieldViews(form, formSourcesOf(slot.index)).map(({ name }) => name))
    return new Map(
      form.flatMap(({ field, value }) => {
        if (field.sensitive) return []
        const { name } = field
        const written = asked.has(name) && value?.sensitive === false ? value.value : field.default
        const filled = reads.values.get(name)
        const text = reads.sensitive.values.has(name) ? written : filled && Redacted.value(filled)
        return typeof text === "string" ? [[name, text] as const] : []
      }),
    )
  }

  const sensitiveNameRefusal = (
    slot: Slot,
    block: TaskOf<AnyBlock>,
    props: unknown,
    reads: TaskReads,
  ): TaskFailed | undefined => {
    const read = referenceReaderOf(slot)
    const refused = refusedName(
      block.writtenNames?.(props, reads.files, fieldTextsOf(slot, reads)) ?? Result.succeed([]),
      (named) =>
        read(named._tag === "Input" ? { _tag: "Input", path: [named.name] } : named, false)
          .sensitive,
      () => anySensitive(slot, read),
    )
    return refused === undefined
      ? undefined
      : new TaskFailed({
          message: withoutSensitiveValues(refused.message, reads),
          neverStarted: { why: "refused" },
        })
  }

  const readsFor = (slot: Slot): TaskReads => {
    const reader = referenceReaderOf(slot)
    const { values: held, pending } = formValuesOf(slot.node)
    const values: TaskValues = new Map(
      Array.from(held, ([name, value]) => [name, redacted(value)] as const),
    )
    const outputs: BlockOutputs = new Map(
      slot.readsOutputs.flatMap((read) => {
        const target = runbook().slotAt.get(read.index)
        const given = target === undefined ? undefined : outputsPublished(target)
        const named = new Map(
          Array.from(given ?? [])
            .filter(([key]) => read.keys.has(key))
            .map(([key, value]) => [key, redacted(value)]),
        )
        for (const key of read.keys) {
          const entered = enteredOf(slot, read.id, key)
          if (entered !== undefined) named.set(key, redacted(entered))
        }
        return given === undefined && named.size === 0 ? [] : [[read.id, named] as const]
      }),
    )
    return {
      values,
      notDone: pending,
      outputs,
      sensitive: {
        values: new Set(
          Array.from(held).flatMap(([name, value]) => (value.sensitive ? [name] : [])),
        ),
        outputs: new Map(
          Array.from(outputs, ([block, keys]) => [
            block,
            new Set(
              Array.from(keys.keys()).filter(
                (key) => reader({ _tag: "Output", block, key }, false).sensitive,
              ),
            ),
          ]),
        ),
      },
      files: runbook().texts.get(slot.index) ?? NO_FILES,
      fileBytes: runbook().fileBytes.get(slot.index) ?? NO_FILE_BYTES,
      runbookFolder: runbook().copy.folder,
    }
  }

  const walkReads = (slot: Slot): WalkedReads => {
    const isForm = (index: number) =>
      ifClass(runbook().document.blocks[index], "form") !== undefined
    const places = new Set([
      ...valueSourcesOf(slot.node),
      ...slot.readsOutputs.map((from) => from.index).filter(isForm),
    ])
    const sources = new Set<number>()
    const names = new Map<number, Set<string>>()
    const named = (index: number, keys: ReadonlySet<string>) =>
      names.set(index, new Set([...(names.get(index) ?? []), ...keys]))
    for (const place of places) {
      for (const { index, keys } of runbook().slotAt.get(place)?.readsOutputs ?? [])
        named(index, keys)
      const node = runbook().document.blocks[place]
      if (node !== undefined)
        for (const from of inputsReadBy(node, runbook().blockIndices)) places.add(from.index)
      const form = readFormAt(place)
      if (form === undefined) continue
      for (const [block, keys] of readByForm(form)) {
        const index = runbook().blockIndices.get(block)
        if (index === undefined) continue
        named(index, keys)
        ;(isForm(index) ? places : sources).add(index)
      }
    }
    return { places, sources, names }
  }

  const readsOf = (
    slot: Slot,
    { places, sources } = walkReads(slot),
  ): ReadonlyArray<ReadSource> => {
    return [
      ...Array.from(places, (index) => readFormAt(index)),
      ...Array.from(sources, (index) =>
        runbook().credentialSlotAt.has(index)
          ? credentials.stateOf(index)
          : outputsOfRun(runAt(index)),
      ),
    ]
  }

  const upstreamOf = (slot: Slot): ReadonlyArray<Upstream> => {
    const indices = new Set<number>()
    for (const { id: block } of slot.node.shared.envFrom ?? []) {
      const from = runbook().slots.find((candidate) => candidate.id === block)
      if (from !== undefined) indices.add(from.index)
    }
    for (const { index } of slot.readsOutputs) indices.add(index)
    for (const { target, blocker } of slot.waits)
      if (blocker.capability === "git-credential") indices.add(target)
    return Array.from(indices, (index) => ({
      credential: runbook().credentialSlotAt.has(index) ? credentials.stateOf(index) : undefined,
      roleIds: runbook().credentialSlotAt.has(index)
        ? Object.fromEntries(credentials.roleEnv(index))
        : {},
      form: readFormAt(index),
    }))
  }

  return {
    repositoryRunOf,
    repositoryFor,
    readsFor,
    walkReads,
    readsOf,
    upstreamOf,
    formsReadThrough,
    sensitiveNameRefusal,
  }
}
