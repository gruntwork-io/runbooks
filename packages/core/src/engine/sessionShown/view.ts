import { Array as Arr, Option, Redacted } from "effect"
import { BLOCK_ENV, type TaskLabels, type TaskValues } from "@runbooks/blocks-core/contract"
import { blockMarkdownTree } from "../../document/markdown.ts"
import { type EnvLayer, layerEnv, signInContribution } from "../env.ts"
import { fieldViews, heldValuesOf, sectionsOf } from "../form.ts"
import { outputsView } from "../held.ts"
import { draftEnv, envExports } from "../nextRun.ts"
import {
  type BlockView,
  type EnvVariable,
  type Instruction,
  LIMITS,
  type LogPage,
} from "../protocol.ts"
import type { Run, Slot } from "../session.ts"
import type { ShownHost } from "../sessionShown.ts"
import type { Summaries } from "./summary.ts"

interface ViewHost
  extends
    Pick<
      ShownHost,
      | "runbook"
      | "records"
      | "recordAt"
      | "runAt"
      | "credentials"
      | "store"
      | "readsViewData"
      | "lastLogged"
      | "checkingSignIns"
    >,
    Pick<
      ShownHost,
      | "hiddenByAt"
      | "conditionMetAt"
      | "formSourcesOf"
      | "readFormAt"
      | "readsFor"
      | "credentialInstructionOf"
      | "referenceReaderOf"
      | "outputsPublished"
      | "keptAt"
      | "earlierRunOf"
    >,
    Pick<Summaries, "summaryOf" | "waitsForSubmit"> {}

export interface Views {
  readonly checkingSavedLogin: (slot: Slot) => boolean
  readonly signingOut: (slot: Slot) => boolean
  readonly viewOf: (slot: Slot, logOffset?: number, logLimit?: number) => BlockView
}

export const makeView = (host: ViewHost): Views => {
  const { runbook, records, recordAt, runAt, credentials, store, readsViewData } = host
  const { lastLogged, checkingSignIns, hiddenByAt, conditionMetAt, formSourcesOf } = host
  const { readFormAt, readsFor, credentialInstructionOf, referenceReaderOf } = host
  const { outputsPublished, keptAt, earlierRunOf, summaryOf, waitsForSubmit } = host

  const checkingSavedLogin = (slot: Slot): boolean => {
    if (!runbook().credentialSlotAt.has(slot.index)) return false
    if (credentials.checkingSavedLogin(slot.index)) return true
    const status = records.get(slot.index)?.statusLogged
    if (status?._tag !== "Blocked" || !credentials.comesBack(slot.index)) return false
    return status.by.every((blocker) => {
      if (blocker._tag !== "WaitingFor") return false
      const other = runbook().slots.find((candidate) => candidate.id === blocker.block)
      return other !== undefined && checkingSavedLogin(other)
    })
  }

  const signingOut = (slot: Slot): boolean =>
    runbook().credentialSlotAt.has(slot.index) && credentials.signingOut(slot.index)

  const logPage = (run: Run, offset: number, limit: number): LogPage => {
    const from = Math.max(offset, run.log.start())
    return {
      run: run.id,
      offset: from,
      total: run.log.end(),
      lines: run.log.slice(from, from + limit),
    }
  }

  const instructionOf = (slot: Slot): Instruction | undefined => {
    const written = Option.isSome(slot.runnable)
      ? slot.runnable.value.node.block.instruction(slot.runnable.value.node.props, readsFor(slot), {
          viewDrawn: readsViewData(slot.node),
        })
      : credentialInstructionOf(slot)
    return (written === undefined ? undefined : withEnvExports(slot, written))?.map((step) => {
      if (step.kind !== "text") return step
      const tree = blockMarkdownTree(step.markdown)
      return tree === undefined ? step : { ...step, tree }
    })
  }

  /** Only the names each source in `envFrom` sets: no value of a sign-in is read. */
  const envLayersNamed = (slot: Slot): ReadonlyArray<EnvLayer<string>> => {
    const named = (names: Iterable<string>) => new Map(Array.from(names, (name) => [name, name]))
    return (slot.node.shared.envFrom ?? []).flatMap(({ id: block }): EnvLayer<string>[] => {
      const target = runbook().slots.find((candidate) => candidate.id === block)
      if (target === undefined) return []
      const credential = runbook().credentialSlotAt.get(target.index)?.block
      if (credential === undefined) {
        const state = runAt(target.index)?.state
        return state?._tag === "Done"
          ? [{ block, set: named(state.env.keys()), unset: new Set() }]
          : []
      }
      const signedIn = store.get(block)
      const gave =
        signedIn === undefined
          ? undefined
          : signInContribution(credential.envNames, signedIn.values)
      return [
        {
          block,
          groups: credential.envGroups ?? [],
          set: named(gave?.set.keys() ?? []),
          unset: gave?.unset ?? new Set(),
        },
      ]
    })
  }

  /** Each written variable, then the names that take its value in a run. */
  const withFollowers = (slot: Slot, written: ReadonlyArray<EnvVariable>) => {
    const own = new Map(written.map(({ name }) => [name, name]))
    const { given } = layerEnv(new Map(), envLayersNamed(slot), own)
    return written.flatMap((variable) => [
      variable,
      ...Array.from(given).flatMap(([name, { from, follows }]) =>
        from === BLOCK_ENV && follows === variable.name ? [{ ...variable, name }] : [],
      ),
    ])
  }

  const withEnvExports = (slot: Slot, written: Instruction): Instruction => {
    const env = slot.node.shared.env
    if (env === undefined || Option.isNone(slot.runnable)) return written
    const drafted = draftEnv(env, referenceReaderOf(slot))
    const exported = drafted === undefined ? undefined : envExports(withFollowers(slot, drafted))
    if (exported === undefined) return written
    const steps: Instruction = [
      { kind: "code", language: "bash", code: exported.code },
      ...exported.notes.map((markdown): Instruction[number] => ({ kind: "text", markdown })),
    ]
    const first = written.findIndex((step) => step.kind === "code")
    return first < 0
      ? [...written, ...steps]
      : [...written.slice(0, first), ...steps, ...written.slice(first)]
  }

  const labelsFor = (slot: Slot): TaskLabels | undefined => {
    if (Option.isNone(slot.runnable)) return undefined
    const form = readFormAt(slot.node.index)
    const values: TaskValues = new Map(
      Array.from(
        form === undefined ? [] : heldValuesOf(form, formSourcesOf(slot.node.index)),
      ).flatMap(([name, held]) =>
        held.sensitive ? [] : [[name, Redacted.make(held.value)] as const],
      ),
    )
    const { block, props } = slot.runnable.value.node
    return block.labels?.(props, values)
  }

  const viewOf = (
    slot: Slot,
    logOffset = 0,
    logLimit: number = LIMITS.defaultLogLimit,
  ): BlockView => {
    const { run, form: blockForm, onDisk: shown, notices, viewData } = recordAt(slot.index)
    const form = blockForm?.now
    const outputs = outputsPublished(slot)
    const credential =
      runbook().credentialSlotAt.has(slot.index) && credentials.waitingFor(slot.index) === undefined
        ? credentials.shown(slot.index, credentials.stateOf(slot.index))
        : undefined
    const taken = runbook().credentialSlotAt.has(slot.index) ? credentials.taken(slot.index) : []
    const noun = runbook().credentialSlotAt.get(slot.index)?.block.reach?.noun
    const instruction = instructionOf(slot)
    const labels = labelsFor(slot)
    const sections = form === undefined ? [] : sectionsOf(form)
    const keptOutputs =
      keptAt(slot.index) !== undefined &&
      Option.exists(slot.runnable, ({ outputs: declared }) => Object.keys(declared).length > 0)
    const summary = summaryOf(slot)
    const hiddenBy = summary.hidden === true ? hiddenByAt(slot.index) : undefined
    const every = {
      ...lastLogged(),
      ...(hiddenBy === undefined ? {} : { hiddenBy }),
      ...(shown === undefined ? {} : { filesOnDisk: shown }),
    }
    const read = viewData === undefined ? {} : { viewData: viewData.shown }
    const published = { outputs: outputs === undefined ? {} : outputsView(outputs) }
    const fields = {
      ...(form === undefined ? {} : { fields: fieldViews(form, formSourcesOf(slot.index)) }),
      ...(sections.length === 0 ? {} : { sections }),
    }
    const steps = instruction === undefined ? {} : { instruction }
    const checking = checkingSignIns(slot.id)
    switch (summary.class) {
      case "display":
        return { ...summary, ...every, ...read }
      case "form":
        return { ...summary, ...every, ...published, ...fields, ...read }
      case "credential":
        return {
          ...summary,
          ...every,
          ...steps,
          ...published,
          ...(credential === undefined ? {} : { credential }),
          ...(noun === undefined ? {} : { targetNoun: noun }),
          ...(checkingSavedLogin(slot) ? { checkingSavedLogin: true as const } : {}),
          ...(signingOut(slot) ? { signingOut: true as const } : {}),
          ...(Arr.isReadonlyArrayNonEmpty(taken) ? { credentialActions: taken } : {}),
        }
      case "task": {
        const held = waitsForSubmit(slot, summary.status)
        return {
          ...summary,
          ...every,
          ...(held === undefined ? {} : { waitsForSubmit: held }),
          ...(conditionMetAt(slot.index) || summary.hidden === true
            ? {}
            : { heldInView: true as const }),
          ...(run?.state._tag === "Running" && run.byItself ? { byItself: true as const } : {}),
          ...steps,
          ...(checking === undefined || summary.status._tag === "Running"
            ? {}
            : { checkingSignIns: checking }),
          ...(labels === undefined ? {} : { labels }),
          ...(run === undefined ? {} : { log: logPage(run, logOffset, logLimit) }),
          ...published,
          ...(keptOutputs ? { keptOutputs } : {}),
          ...(earlierRunOf(slot) ? { fromEarlierRun: true as const } : {}),
          ...fields,
          ...(run === undefined || run.files.size === 0
            ? {}
            : { files: Array.from(run.files, ([file, change]) => ({ path: file, change })) }),
          ...(run?.filesTruncated === true ? { filesTruncated: true as const } : {}),
          ...(run === undefined || run.state._tag === "Running" || run.findings === undefined
            ? {}
            : { findings: run.findings }),
          ...(run === undefined || run.state._tag === "Running" || run.plan === undefined
            ? {}
            : { plan: run.plan }),
          ...read,
          ...(notices === undefined ? {} : { notices }),
        }
      }
    }
  }

  return { checkingSavedLogin, signingOut, viewOf }
}
