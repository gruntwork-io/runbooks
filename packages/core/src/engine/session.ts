/** A block's status is derived from its node, run, form, trust and waits, never set. */
import { createHash } from "node:crypto"
import nodePath from "node:path"
import type { Duration } from "effect"
import {
  Array as Arr,
  Cause,
  Clock,
  Context,
  DateTime,
  Deferred,
  Effect,
  Equal,
  Exit,
  Fiber,
  FiberMap,
  Function,
  Option,
  Order,
  Predicate,
  PubSub,
  Redacted,
  Result,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect"
import type {
  BlockId,
  BlockOutputs,
  Choice,
  CredentialRequest,
  FormOutputDecls,
  GitCredentialRef,
  LookupBadRequest,
  LookupInput,
  Notice,
  OutputDecls,
  PathOutsideRoot,
  Question,
  QuestionInput,
  RepositoryRef,
  RootedPath,
  Roots,
  RunbookFiles,
  RunbookFolder,
  RunbookPath,
  RunbookTexts,
  RunEnv,
  RenderedOutput,
  ResumedCheck,
  ResumedRun,
  TaskError,
  TaskEvent,
  TaskFold,
  TaskInput,
  TaskLabels,
  TaskReads,
  TaskValues,
  ViewInput,
} from "@runbooks/blocks-core/contract"
import {
  BLOCK_ENV,
  LookupFailed,
  nestedMarkdownKey,
  PropError,
  type PropErrors,
  roleKey,
  TaskCancelled,
  TaskFailed,
} from "@runbooks/blocks-core/contract"
import {
  type Field,
  type FieldValue,
  type FormSpec,
  suggestOf,
  templateText,
} from "@runbooks/blocks-core/form"
import {
  type AnyBlock,
  cosmeticPropsOf,
  lookupOf,
  markdownPropsOf,
  type Registry,
  scriptSourcesOf,
  shownPropsOf,
  templatedProps,
  templateTexts,
  staysDoneOf,
  viewDataOf,
  viewPropsSchema,
} from "@runbooks/blocks-core/registry"
import { type EnvPrefix, trimLikeRust } from "@runbooks/blocks-core/given"
import {
  Blocker,
  BlockStatus,
  finishesSessionWith,
  type Outcome,
} from "@runbooks/blocks-core/status"
import { withoutSensitiveValues } from "@runbooks/blocks-core/template"
import { CredentialAction, holdsRun, machineLogin, targetText } from "../credential/lifecycle.ts"
import {
  holdContaining,
  holdDifferences,
  type HeldRequest,
  maskRequest,
  revealRequest,
} from "../credential/heldRequest.ts"
import type { CredentialState } from "../credential/lifecycle.ts"
import type { ShownState } from "../credential/shownState.ts"
import type { CredentialEnv, IdentityKind } from "../credential/provider.ts"
import { type ConfigError, ConfigWarning, MAX_ERRORS, type Span } from "../document/configError.ts"
import { type FoundError, FoundErrors } from "../document/foundErrors.ts"
import { bugInRunbooks, bugInRunbooksError } from "../errors/bug.ts"
import type { SessionDatabaseError } from "../errors/index.ts"
import {
  type BlockNode,
  type ConfiguredNode,
  type DocumentHash,
  type MisconfiguredNode,
  type ParseResult,
  type RunbookDocument,
  valueSources,
  withError,
  type WrittenInput,
} from "../document/document.ts"
import type { ContentHash } from "../document/contentHash.ts"
import type { TreeNode } from "../document/tree.ts"
import { revealOutput } from "../domain/exec/outputValues.ts"
import { type FileFact, type RunbookFolderRead, sameCopy } from "../document/files.ts"
import {
  type FillSources,
  fill,
  filledRead,
  fillEncodedProps,
  fillJson,
  fillMarkdown,
  fillProps,
  isJsonObject,
  jsonHoldsReference,
  NOT_DONE,
  type FilledMarkdown,
  type FilledProps,
} from "../document/fill.ts"
import { cutText } from "../cut-text.ts"
import { noticesWith, type QuestionWords, shownQuestion, shownReadFailure } from "./blockWords.ts"
import { type PatternScope, withPatternScope } from "../domain/boilerplate/goRegex.ts"
import { oneValueOf } from "../domain/boilerplate/formSpec.ts"
import { said, saidBlock, saidPath } from "../domain/boilerplate/said.ts"
import { refusedName } from "../document/writtenNames.ts"
import { templateExpressionAt } from "../domain/boilerplate/templateString.ts"
import { blockMarkdownTree } from "../document/markdown.ts"
import { tickedItemsIn, tickedTree } from "../document/ticks.ts"
import { nearest } from "../document/nearest.ts"
import { prefillOf, signInFor, suggestsOfSignIn } from "../document/suggestFrom.ts"
import { noListOf } from "../document/suggestParents.ts"
import { blockName } from "../document/graph.ts"
import {
  namedFileLocation,
  onlyShows,
  pointSpan,
  isShownShared,
  runbookHash,
  startParse,
} from "../document/parse.ts"
import { outputsRead, templateReferences } from "../document/templateReferences.ts"
import {
  evaluate,
  decidedRead,
  type EvaluateMode,
  holdsReference,
  type Hold,
  type Reference,
  references,
  SHOWN_POLICY,
  type Template,
  templateOf,
  valueAt,
  writtenOf,
} from "../document/valueTemplate.ts"
import { maskOutput } from "../domain/exec/outputValues.ts"
import { fitPlan, PlanSummary } from "../domain/plan/summary.ts"
import { forgetCompiledLists, redactSecrets } from "../domain/vcs/redact.ts"
import {
  type ConditionReads,
  conditionHolds,
  describeHidden,
  enclosingConditions,
} from "../document/showCondition.ts"
import {
  type ActResult,
  type Approval,
  type ApprovalTarget,
  ApprovalId,
  type BlockAction,
  type BlockSummary,
  type BlockView,
  type CancelResult,
  type Answer,
  type ChoiceView,
  type DocumentBlock,
  type MarkdownTrees,
  type DocumentView,
  type EngineEvent,
  type EnvVariable,
  EventEnvelope,
  type EventPage,
  FieldView,
  type FilesOnDisk,
  Forbidden,
  type Instruction,
  InstructionModeOn,
  isTaskApproval,
  type InstructionModeRequest,
  type FileChange,
  type Finished,
  type LogLine,
  type LogPage,
  LIMITS,
  type EditedFiles,
  type KeepResult,
  type ResetResult,
  type NextFiles,
  type NextFilesState,
  type NextFilesVersion,
  LookupRefused,
  type LookupRefusal,
  SuggestRefused,
  type SuggestRefusal,
  type SuggestReply,
  type NextRun,
  type NextRunScript,
  type NextRunVersion,
  NEVER_WAITING_CREDENTIAL_ACTIONS,
  NoNextFiles,
  type Origin,
  type QuestionView,
  type OutputView,
  type PlanView,
  type PreviousFinished,
  type Refusal,
  RunId,
  type ScriptFile,
  type ScriptFiles,
  type ReloadFilesResult,
  type ReloadHeld,
  type ResolveResult,
  type Follows,
  type SubmitName,
  type RunbookOnDisk,
  type RunResult,
  type SessionId,
  type SessionName,
  type SessionSummary,
  type NotSaved,
  type SessionView,
  type SetValuesResult,
  type EnterOutputsResult,
  ShownView,
  takenInInstructionMode,
  type ViewDataView,
  type TickKey,
  type TrustResult,
  type TrustState,
  UnknownApproval,
  UnknownBlock,
  UnknownSequence,
  UnknownSession,
  type Unwatched,
  WrongClass,
} from "./protocol.ts"
import {
  confirm,
  enter,
  fieldErrors,
  fieldViews,
  type Form,
  type FormSources,
  type PartValues,
  heldValuesOf,
  readValuesOf,
  fieldOutputsOf,
  hasPrefill,
  keptValues,
  prefillWaits,
  typedWaits,
  reloadedValues,
  readByForm,
  sameEntered,
  linkedFieldsOf,
  isReadable,
  isReadOnly,
  optionsWaitFor,
  fieldsReading,
  namesSecret,
  readsOthers,
  renderingFieldsOf,
  viewValuesOf,
  inputReader,
  inputsIn,
  makeForm,
  sectionsOf,
  outputsOf,
  type FormOutputs,
  resumeValues,
  samePrefills,
  sameUneditedPrefills,
  savedValuesOf,
  unreviewedOf,
} from "./form.ts"
import {
  makeCredentials,
  type OpenProvider,
  type PlacedSlot,
  type ProviderNetwork,
  savedLoginOf,
  type SourceRun,
} from "./credentials.ts"
import { type RoleRead, roleIdOf } from "./roleIds.ts"
import { statusOf as credentialStatus } from "./credentialMachine.ts"
import { makeCredentialStore } from "./credentialStore.ts"
import { makeSuggestions } from "./suggestions.ts"
import {
  type BaseEnvironment,
  buildRunEnv,
  credentialFailed,
  credentialSource,
  type EnvConflict,
  type EnvLayer,
  type EnvSource,
  layerEnv,
  ownEnv,
  type PathNotRead,
  signInContribution,
  taskSource,
  withoutNames,
  withReserved,
} from "./env.ts"
import { filesOnDiskOf, sameFiles } from "./filesOnDisk.ts"
import { readersOfOutsideState } from "./outsideState.ts"
import { trustChangesOf } from "./rememberedTrust.ts"
import {
  draftEnv,
  draftNextRun,
  envExports,
  envOutputs,
  lookupFrom,
  nextRunProblems,
  nextRunScript,
  type NextRunDraft,
  type NextRunScripts,
  type ReadReference,
  type ReferenceRead,
  sensitiveNames,
  versioned,
  type Versioned,
} from "./nextRun.ts"
import { type Held, hold, redacted, reveal, visible } from "./held.ts"
import type { Linked, LinkLookup, ValueRender } from "./linked.ts"
import type { Copied, CopyFailed, RunFiles, RunWrote } from "./runFiles.ts"
import { boundedRead, viewInputOf, viewReadKey } from "./viewData.ts"
import { NO_FILE_HASH, type NextFilesRead, type Owned } from "../domain/files/nextFiles.ts"
import {
  type Keeps,
  keptAfter,
  keptBy,
  heldBy,
  heldLeft,
  keptIn,
  leftBy,
  leftExcept,
  newNextFilesVersion,
  NOTHING_KEPT,
  ownedAfter,
  readsKey,
  renderFailure,
  renderKey,
  sameKeeps,
  writesBeyond,
} from "./nextFiles.ts"
import type { RunRoots } from "./roots.ts"
import {
  fileHashesOf,
  logStoreError,
  MAX_SAVED_PLAN_CHARS,
  notSavedOf,
  problemOf,
  type Resume,
  sameRecord,
  type Saved,
  savedFilesOf,
  savedLogOf,
  savedOwnedOf,
  type SavedFiles,
  type SavedEntered,
  type SavedKind,
  type SaveOutcome,
  type SavedOutputs,
  savedTicksOf,
  SavedOverview,
  type SavedReview,
  type SavedOwned,
  type SavedRun,
  type SessionSaver,
  UNENCRYPTED_NOT_SAVED,
} from "./sessionStore.ts"
import { countSteps, stepNameOf } from "../stepCount.ts"
import { makeWindow, type Window, type WindowBounds } from "./window.ts"

const cutNote = (cut: number): string =>
  ` … [Runbooks cut the rest of this line: ${cut} characters]`

const CUT_LINE_KEEPS = LIMITS.maxLogLineLength - cutNote(Number.MAX_SAFE_INTEGER).length

const templateAt = (text: string): number => Math.max(templateExpressionAt(text), 0) + 1

/** At least this many, or `LIMITS.maxValues` for each field the forms hold, if more. */
const VALUE_RENDERS_KEPT = 1_024

export interface TimedRender {
  readonly render: ValueRender
  readonly millis: number
  readonly tookTooLong: boolean
}

function logLine(at: DateTime.Utc, stream: LogLine["stream"], text: string, cut = 0): LogLine {
  if (cut === 0 && text.length <= LIMITS.maxLogLineLength) return { stream, text, at }
  const start = cutText(text, CUT_LINE_KEEPS)
  return { stream, text: start + cutNote(cut + text.length - start.length), at }
}
const LOG_FLUSH_INTERVAL: Duration.Input = "250 millis"

const QUESTION_TIMEOUT: Duration.Input = "2 seconds"

type TaskOf<B> = Extract<B, { readonly class: "task" }>

export interface Runner {
  readonly start: (
    block: TaskOf<AnyBlock>,
    props: unknown,
    input: TaskInput<string>,
    scope: Scope.Scope,
  ) => Stream.Stream<TaskEvent<string, unknown>, TaskError>
  readonly checkResumed: (
    block: TaskOf<AnyBlock>,
    props: unknown,
    resumed: ResumedRun,
  ) => Effect.Effect<Option.Option<ResumedCheck>>
  readonly resolve: (
    at: RunRoots,
    named: Readonly<Record<string, RootedPath>>,
    repository: string | undefined,
  ) => Effect.Effect<Record<string, string>, PathOutsideRoot | TaskFailed>
  readonly ask: (
    block: TaskOf<AnyBlock>,
    props: unknown,
    input: QuestionInput<string>,
  ) => Effect.Effect<Option.Option<Question>>
  readonly makeRunFiles: Effect.Effect<RunFiles, TaskFailed, Scope.Scope>
  readonly readRunFiles: (files: RunFiles) => Effect.Effect<RunWrote, TaskFailed>
  readonly copyGenerated: (from: string, to: string) => Effect.Effect<Copied, CopyFailed>
  readonly readPlan: (files: RunFiles) => Effect.Effect<Option.Option<PlanSummary>>
  readonly openProvider: OpenProvider
  readonly readViewData: (
    block: AnyBlock,
    props: unknown,
    input: ViewInput,
  ) => Effect.Effect<unknown>
  readonly renderOutput: (
    block: TaskOf<AnyBlock>,
    props: unknown,
    reads: TaskReads,
    into: string,
  ) => Effect.Effect<void, TaskError>
  readonly makeRenderFolder: (parent: string) => Effect.Effect<string, TaskFailed, Scope.Scope>
  readonly readNextFiles: (
    rendered: string,
    output: string,
    owned: Owned,
    cut: boolean,
  ) => Effect.Effect<NextFilesRead, TaskFailed>
  readonly lookup: (
    block: AnyBlock,
    props: unknown,
    input: LookupInput,
    request: Schema.Json,
  ) => Effect.Effect<Schema.Json, LookupFailed | LookupBadRequest>
}

type Trust =
  | { readonly _tag: "Untrusted" }
  | { readonly _tag: "Trusted"; readonly runner: Runner; readonly chosen: boolean }

function batches<A>(
  items: ReadonlyArray<A>,
  size: (item: A) => number,
  limit: number,
): Array<readonly [number, ReadonlyArray<A>]> {
  const runs: Array<readonly [number, Array<A>]> = []
  let total = 0
  items.forEach((item, at) => {
    const itemSize = size(item)
    const current = runs.at(-1)
    if (current === undefined || total + itemSize > limit) {
      runs.push([at, [item]])
      total = itemSize
    } else {
      current[1].push(item)
      total += itemSize
    }
  })
  return runs
}

const lineChars = (line: LogLine) => JSON.stringify(line).length

const encodeEnvelope = Schema.encodeSync(Schema.toCodecJson(EventEnvelope))
const envelopeChars = (envelope: EventEnvelope) => JSON.stringify(encodeEnvelope(envelope)).length

const RUN_LOG: WindowBounds<LogLine> = {
  items: LIMITS.maxRunLogLines,
  chars: LIMITS.maxRunLogChars,
  charsOf: (line) => line.text.length,
}

const EVENT_LOG: WindowBounds<EventEnvelope> = {
  items: LIMITS.keptEvents,
  chars: LIMITS.keptEventChars,
  charsOf: envelopeChars,
}

interface Wait {
  readonly target: number
  readonly blocker: Extract<Blocker, { _tag: "WaitingFor" }>
  readonly outputsOnly: boolean
  readonly onlyTemplated: boolean
}

interface Runnable {
  readonly node: ConfiguredNode<"task">
  readonly outputs: OutputDecls<string>
  readonly exclusive: boolean
  readonly staysDone: boolean
  readonly listsRepository: boolean
  readonly runsCommands: boolean
}

interface OutputsRead {
  readonly index: number
  readonly id: BlockId
  readonly keys: ReadonlySet<string>
  readonly filledOnly: ReadonlySet<string>
}

interface Slot {
  readonly index: number
  readonly node: BlockNode
  readonly id: BlockId
  readonly waits: ReadonlyArray<Wait>
  readonly templates: ReadonlyArray<{ readonly template: Template; readonly mode: EvaluateMode }>
  readonly reads: ReadonlyArray<{ readonly index: number; readonly id: BlockId }>
  readonly readsOutputs: ReadonlyArray<OutputsRead>
  readonly envOutputs: ReadonlyMap<BlockId, ReadonlySet<string>>
  readonly readsOutsideState: boolean
  readonly runnable: Option.Option<Runnable>
  readonly formOutputs: FormOutputDecls
}

interface ReadSoFar {
  readonly values: Map<number, ReadonlyMap<string, Linked<Held<FieldValue>>> | undefined>
  readonly outputs: Map<number, FormOutputs | undefined>
}

type RunState =
  | {
      readonly _tag: "Running"
      readonly scope: Scope.Closeable
      readonly outputs: Map<string, Held<string>>
      readonly env: Map<string, Redacted.Redacted<string>>
      warned: boolean
      exitCode: number | undefined
      repository: Option.Option<string>
      branch: Option.Option<string>
      kept: Option.Option<ReadonlyMap<string, Held<string>>>
    }
  | {
      readonly _tag: "Done"
      readonly outcome: Outcome
      readonly exitCode?: number
      readonly outputs: ReadonlyMap<string, Held<string>>
      readonly env: ReadonlyMap<string, Redacted.Redacted<string>>
      readonly repository: Option.Option<RepositoryRef>
      readonly checkedOut: Option.Option<string>
    }
  | {
      readonly _tag: "Failed"
      readonly error: TaskError
      readonly kept: Option.Option<ReadonlyMap<string, Held<string>>>
    }

type Running = Extract<RunState, { readonly _tag: "Running" }>

interface Run {
  readonly id: RunId
  readonly slot: Slot
  readonly log: Window<LogLine>
  flushed: number
  state: RunState
  readonly files: Map<string, FileChange["change"]>
  filesTruncated: boolean
  findings: Schema.Json | undefined
  plan: PlanView | undefined
  awaitsCheck: boolean
  written: Written | undefined
  readonly origin: Origin | undefined
  readonly keptBy: Origin | undefined
  fromEarlierRun: boolean
}

interface Wrote {
  readonly run: string
  readonly files: ReadonlyMap<string, FileChange["change"]>
  readonly filesTruncated: boolean
  readonly written: Written | undefined
}

const wroteOf = (run: Run): Wrote => ({
  run: run.id,
  files: run.files,
  filesTruncated: run.filesTruncated,
  written: run.written,
})

interface Owning {
  readonly output: string
  readonly files: Owned
  readonly cut?: true
  readonly kept: Keeps
}

type Written = Owning | { readonly seeded: ReadonlyArray<string>; readonly cut?: true }

const NOTHING_OWNED: Owned = new Map()

const placeIn = (folder: string, file: string): string | undefined => {
  const relative = nodePath.relative(folder, file)
  return relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${nodePath.sep}`) ||
    nodePath.isAbsolute(relative)
    ? undefined
    : relative.split(nodePath.sep).join("/")
}

const ownedIn = (written: Written | undefined, output: string): Owned => {
  if (written === undefined) return NOTHING_OWNED
  if ("seeded" in written)
    return new Map(
      written.seeded.flatMap((file) => {
        const at = placeIn(output, file)
        return at === undefined ? [] : [[at, NO_FILE_HASH] as const]
      }),
    )
  return written.output === output ? written.files : NOTHING_OWNED
}

const writtenIn = (written: Written | undefined, output: string) =>
  written !== undefined && "output" in written && written.output === output ? written : undefined

const keepsIn = (written: Written | undefined, output: string): Keeps =>
  writtenIn(written, output)?.kept ?? NOTHING_KEPT

const wasCut = (written: Written | undefined, output: string): boolean =>
  (written !== undefined && "seeded" in written ? written : writtenIn(written, output))?.cut ===
  true

const cutIn = (written: Written | undefined, output: string): { readonly cut?: true } =>
  wasCut(written, output) ? { cut: true } : {}

interface KeptRender {
  readonly key: string
  readonly version: NextFilesVersion
  readonly folder: string
  readonly scope: Scope.Closeable
  readonly output: string
  readonly owned: Owned
  readonly cut?: true
  readonly read: NextFilesRead
}

interface AcceptSettings {
  readonly autoAccept: boolean
  readonly editedFiles: EditedFiles
}

interface Accepts {
  readonly kept: KeptRender
  readonly left: ReadonlySet<string>
  readonly keeps: Keeps
  readonly keeping: ReadonlySet<string>
  readonly only?: ReadonlySet<string>
}

interface ReadsChanged {
  readonly seen: string
  readonly sources: ReadonlyArray<ReadSource>
  readonly repository: string | undefined
  readonly signIns: ReadonlyMap<BlockId, ReadonlyMap<string, Held<string>>>
  readonly by: ReadonlySet<Origin>
  /** A run settled this change and left files: the render after it wrote nothing new. */
  readonly ranSince?: true
}

interface NextFilesRequest {
  readonly key: string
  readonly block: TaskOf<AnyBlock>
  readonly props: unknown
  readonly reads: TaskReads
  readonly at: RunRoots
  readonly named: Readonly<Record<string, RootedPath>>
  readonly written: Written | undefined
}

interface NextFilesHeld {
  readonly asked: NextFilesRequest | undefined
  shown: NextFilesState
  kept: KeptRender | undefined
}

interface Pass {
  readonly statuses: Map<number, BlockStatus>
  readonly holds: Map<number, ReadonlyArray<Hold>>
  readonly outputs: Map<number, FormOutputs | undefined>
  readonly published: Map<number, ReadonlyMap<string, Held<string>> | undefined>
  running: ReadonlyArray<Run> | undefined
}

const inNameOrder = <K extends string, A>(named: Iterable<readonly [K, A]>): ReadonlyMap<K, A> =>
  new Map(Array.from(named).sort(([a], [b]) => (a < b ? -1 : 1)))

const outputsOfRun = (run: Run | undefined): ReadonlyMap<string, Held<string>> | undefined => {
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

const outputsByOf = (run: Run | undefined): Origin | undefined => {
  switch (run?.state._tag) {
    case "Done":
      return run.origin
    case "Failed":
      return run.keptBy
    case "Running":
    case undefined:
      return undefined
  }
}

type Submit =
  | { readonly state: "never" }
  | { readonly state: "submitted"; readonly last: Form; readonly by: Origin | undefined }
  | { readonly state: "reset"; readonly last: Form }

const NEVER_SUBMITTED: Submit = { state: "never" }

interface BlockForm {
  now: Form
  readonly start: Form
  submit: Submit
  /** A confirmation is somebody's change, though it changes nothing that is saved. */
  confirmations?: number
}

interface FieldRenders {
  spentMillis: number
  held: number
  readonly lock: Semaphore.Semaphore
}

const giveTimeAgain = (fieldRenders: Map<string, FieldRenders>): void => {
  for (const [field, queue] of fieldRenders)
    if (queue.held === 0) fieldRenders.delete(field)
    else queue.spentMillis = 0
}

interface ViewDataAsk {
  readonly key: string
  readonly token: number
  readonly input: ViewInput
  readonly ended: boolean
}

interface BlockViewData {
  readonly shown: ViewDataView
  readonly asked: ViewDataAsk | undefined
}

const MAX_READ_FAILURES_LOGGED = 4

interface LoggedReadFailures {
  readonly messages: ReadonlyArray<string>
  readonly rest: boolean
}

type ReadFailureToLog =
  | { readonly _tag: "Message"; readonly message: string }
  | { readonly _tag: "Rest" }

interface BlockRecord {
  run: Run | undefined
  wrote: Wrote | undefined
  form: BlockForm | undefined
  notices: Notices | undefined
  readonly fieldRenders: Map<string, FieldRenders>
  published: ReadonlyMap<string, Held<string>> | undefined
  status: BlockStatus | undefined
  actionsLogged: string | undefined
  fieldsLogged: ReadonlyArray<FieldView> | undefined
  onDisk: FilesOnDisk | undefined
  viewData: BlockViewData | undefined
  viewDataStarted: number | undefined
  viewDataFailuresLogged: LoggedReadFailures | undefined
  nextFiles: NextFilesHeld | undefined
  nextFilesStarted: number | undefined
  readsChanged: ReadsChanged | undefined
  held: Keeps
  wroteNothing: boolean
  readonly keptElsewhere: Map<string, Keeps>
  shownLogged: ShownView | undefined
  readonly markdownFilled: FilledMarkdown
  nextRun: Versioned | undefined
  nextRunScripts: { readonly scripts: NextRunScripts | undefined } | undefined
  readPlaces: ReadonlySet<number> | undefined
  request: PersonRequest | undefined
  entered: EnteredOutputs | undefined
  markedDone: boolean
}

type EnteredOutputs = ReadonlyMap<string, ReadonlyMap<string, Held<string>>>

type Before =
  | { readonly _tag: "New" }
  | {
      readonly _tag: "Kept" | "StartsOver"
      readonly record: BlockRecord
      readonly stays: boolean
    }

const withoutPerson = (changed: ReadsChanged | undefined): ReadsChanged | undefined =>
  changed?.by.has("person") === true
    ? { ...changed, by: new Set([...changed.by].filter((by) => by !== "person")) }
    : changed

const keptForm = ({ now, start, submit }: BlockForm, fresh: Form): BlockForm => {
  if (samePrefills(start, fresh)) return { now, start: fresh, submit }
  return {
    now: keptValues(fresh, now),
    start: fresh,
    submit: submit.state === "never" ? submit : { ...submit, last: keptValues(fresh, submit.last) },
  }
}

const reloadedRecord = (before: Before, fresh: Form | undefined): BlockRecord => {
  const kept = before._tag === "Kept" ? before.record : undefined
  const had = before._tag === "New" ? undefined : before.record
  const values = had?.form?.now
  const fieldRenders = kept?.fieldRenders ?? new Map<string, FieldRenders>()
  giveTimeAgain(fieldRenders)
  return {
    run: kept?.run,
    wrote: kept?.wrote,
    form:
      fresh === undefined
        ? undefined
        : kept?.form !== undefined
          ? keptForm(kept.form, fresh)
          : {
              now: values === undefined ? fresh : reloadedValues(fresh, values),
              start: fresh,
              submit: NEVER_SUBMITTED,
            },
    notices: kept?.notices,
    fieldRenders,
    published: had?.published,
    status: had?.status,
    actionsLogged: had?.actionsLogged,
    fieldsLogged: had?.fieldsLogged,
    onDisk: had?.onDisk,
    viewData:
      had?.viewData === undefined
        ? undefined
        : {
            shown: had.viewData.shown,
            asked:
              before._tag !== "New" && (before.stays || had.viewData.asked?.ended === true)
                ? had.viewData.asked
                : undefined,
          },
    viewDataStarted: had?.viewDataStarted,
    viewDataFailuresLogged: had?.viewDataFailuresLogged,
    nextFiles: undefined,
    nextFilesStarted: had?.nextFilesStarted,
    readsChanged: withoutPerson(kept?.readsChanged),
    held: NOTHING_KEPT,
    wroteNothing: kept?.wroteNothing ?? false,
    keptElsewhere: kept?.keptElsewhere ?? new Map(),
    shownLogged: undefined,
    markdownFilled: new Map(),
    nextRun: undefined,
    nextRunScripts: undefined,
    readPlaces: undefined,
    request: undefined,
    entered: had?.entered,
    markedDone: had?.markedDone ?? false,
  }
}

const NEW: Before = { _tag: "New" }

const RECORD_FIELDS = Object.keys(reloadedRecord(NEW, undefined))

const sameStatus = Schema.toEquivalence(BlockStatus)
const sameBlocker = Schema.toEquivalence(Blocker)
const sameShown = Schema.toEquivalence(ShownView)
const sameOverview = Schema.toEquivalence(SavedOverview)

const listedTitle = (title: string): string =>
  title.length > LIMITS.maxListedTitleChars
    ? `${cutText(title, LIMITS.maxListedTitleChars)}…`
    : title
const decodeRunId = Schema.decodeSync(RunId)

const sameFields = Schema.toEquivalence(Schema.Array(FieldView))
const sameWarnings = Schema.toEquivalence(Schema.Array(ConfigWarning))

const NO_FILES: RunbookTexts = new Map()
const NO_FILE_BYTES: RunbookFiles = new Map()

export const runbookFolderOf = (
  read: RunbookFolderRead | undefined,
  path: string,
): RunbookFolder => ({
  path,
  files: read?._tag === "Read" ? Option.some(read.files) : Option.none(),
  placeOf: (file) => placeIn(path, nodePath.resolve(path, file)),
})

const withEnvPrefix = (
  request: CredentialRequest,
  prefix: EnvPrefix | undefined,
): CredentialRequest =>
  prefix === undefined
    ? request
    : {
        ...request,
        detect: [
          { kind: "env", prefix: Option.some(prefix) },
          ...request.detect.filter(
            (source) => !(source.kind === "env" && Option.getOrUndefined(source.prefix) === prefix),
          ),
        ],
      }

const notedReads = (sources: FillSources, found: Set<string>): FillSources => ({
  input: (path, decides) => {
    const value = sources.input(path, decides)
    if (Redacted.isRedacted(value)) found.add(templateText(Redacted.value(value)))
    return value
  },
  output: (block, key, decides) => {
    const value = sources.output(block, key, decides)
    if (Redacted.isRedacted(value)) found.add(Redacted.value(value))
    return value
  },
})

const waitsMessage = (reference: Reference): string =>
  reference._tag === "Output"
    ? `waits for the outputs of block ${reference.block}, which has not given them yet.`
    : `waits for the field ${reference.path[0] ?? ""}, which is not done: it is still rendering, waits for an output, or has an error.`

/** What a credential block's props are with each one that read a sensitive value shown masked, or undefined where a prop is no plain string. They are not decoded again, so a credential block's `request` must take any text in a string prop, `<redacted>` among it. */
const maskedPropsOf = (
  node: ConfiguredNode,
  props: unknown,
  sensitive: ReadonlyArray<string>,
  sources: FillSources,
): unknown => {
  const shown = fillEncodedProps(node.block.props, node.props, sources, [], "show")
  if (Result.isFailure(shown)) return undefined
  const { entries } = shown.success
  if (!Predicate.isObject(props) || !Predicate.isObject(entries)) return undefined
  const masked: { [prop: string]: unknown } = { ...props }
  for (const prop of sensitive) {
    const used = props[prop]
    const text = entries[prop]
    if (typeof used !== "string" || typeof text !== "string") return undefined
    masked[prop] = text
  }
  return masked
}

const repoFiles = (at: RunRoots): { readonly REPO_FILES?: string } =>
  Option.match(at.repository, { onNone: () => ({}), onSome: (ref) => ({ REPO_FILES: ref.path }) })

interface Referenced {
  readonly repository?: RepositoryRef
  readonly gitCredential?: GitCredentialRef
}

const taskInput = (
  at: RunRoots,
  reads: TaskReads,
  { env, envSources }: RunEnvBuilt,
  paths: Readonly<Record<string, string>>,
  gitCredential: Option.Option<GitCredentialRef>,
  answer: string | undefined,
  rendered: RenderedOutput | undefined,
  earlierFindings: Schema.Json | undefined,
): TaskInput<string, string, Referenced> => ({
  ...reads,
  env,
  cwd: Option.match(at.repository, { onNone: () => at.roots.working, onSome: (ref) => ref.path }),
  roots: at.roots,
  paths,
  ...Option.match(at.repository, { onNone: () => ({}), onSome: (repository) => ({ repository }) }),
  ...Option.match(gitCredential, {
    onNone: () => ({}),
    onSome: (credential) => ({ gitCredential: credential }),
  }),
  envSources,
  answer: Option.fromUndefinedOr(answer),
  ...(rendered === undefined ? {} : { rendered }),
  ...(earlierFindings === undefined ? {} : { findings: earlierFindings }),
})

const outputOf = (paths: Readonly<Record<string, string>>): Effect.Effect<string> => {
  const output = paths["output"]
  return output === undefined
    ? bugInRunbooks("a task that renders its output names no `output` path")
    : Effect.succeed(output)
}

type RunEnvBuilt = Pick<TaskInput, "env" | "envSources">

type Notices = Arr.NonEmptyReadonlyArray<Notice>

const pathNotReadNotice = ({ message }: PathNotRead): Notice => ({
  heading: "The run used the PATH from before",
  message,
})

interface Met {
  readonly question: QuestionWords
  readonly choices: Arr.NonEmptyReadonlyArray<Choice<string>>
}

interface Taken {
  readonly subject: string
  readonly choices: ReadonlyArray<string>
}

type QuestionVerdict =
  | { readonly _tag: "Clear" }
  | { readonly _tag: "TooLong"; readonly fails: TaskFailed }
  | { readonly _tag: "Ask"; readonly met: Met }
  | { readonly _tag: "NotOffered"; readonly offered: ReadonlyArray<string> }
  | { readonly _tag: "Unchecked" }
  | { readonly _tag: "Gone" }

const questionHolds = (asked: RunAsked, verdict: QuestionVerdict): boolean => {
  switch (verdict._tag) {
    case "Clear":
      return asked.fails === undefined
    case "TooLong":
      return asked.fails !== undefined
    case "Ask":
    case "NotOffered":
    case "Unchecked":
    case "Gone":
      return false
    default:
      return Function.absurd(verdict)
  }
}

const answers = (taken: Taken | undefined, answer: Answer, met: Option.Option<Met>): boolean =>
  "ahead" in answer ||
  (taken?.subject === answer.subject &&
    Option.exists(met, ({ question }) => question.subject === answer.subject))

const questionVerdict = (
  looked: Option.Option<Met> | "unchecked",
  answer: Answer | undefined,
  taken: Taken | undefined,
): QuestionVerdict => {
  const met = looked === "unchecked" ? Option.none<Met>() : looked
  if (Option.isSome(met) && met.value.question.subject.length > LIMITS.maxQuestionChars)
    return { _tag: "TooLong", fails: subjectTooLong(met.value.question.subject.length) }
  if (
    answer !== undefined &&
    !("ahead" in answer) &&
    Option.isSome(met) &&
    answers(taken, answer, met)
  ) {
    const offered = taken?.choices ?? []
    if (!offered.includes(answer.choice)) return { _tag: "NotOffered", offered }
    if (!met.value.choices.some(({ key }) => key === answer.choice))
      return { _tag: "Ask", met: met.value }
  }
  if (answer === undefined || !answers(taken, answer, met)) {
    if (Option.isSome(met)) return { _tag: "Ask", met: met.value }
    if (answer !== undefined) return { _tag: looked === "unchecked" ? "Unchecked" : "Gone" }
  }
  return { _tag: "Clear" }
}

const choiceView = (choice: Choice<string>): ChoiceView => {
  const { key, label } = choice
  if (choice.personOnly !== true) return { key, label, does: choice.does }
  return {
    key,
    label,
    personOnly: true,
    ...(choice.destructive === true ? { destructive: true } : {}),
    ...(choice.effects === undefined ? {} : { effects: choice.effects }),
  }
}

const choicesOf = (
  question: Question,
  offered: Arr.NonEmptyReadonlyArray<Choice<string>>,
): Effect.Effect<Arr.NonEmptyReadonlyArray<Choice<string>>> => {
  const named: ReadonlyArray<string> = question.choices
  const unknown = named.filter((key) => !offered.some((choice) => choice.key === key))
  if (unknown.length > 0)
    return bugInRunbooks(
      `a question offers ${unknown.map((key) => JSON.stringify(key)).join(", ")}, which its block has no choice for`,
    )
  const kept = offered.filter((choice) => named.includes(choice.key))
  return Arr.isReadonlyArrayNonEmpty(kept)
    ? Effect.succeed(kept)
    : bugInRunbooks("a question offers none of its block's choices")
}

const repliesOnly = (slot: Slot, choice: string): boolean =>
  Option.exists(
    slot.runnable,
    ({ node }) =>
      node.block.question?.choices.some(
        (offered) => offered.key === choice && offered.effects !== undefined,
      ) === true,
  )

const sameQuestion = (a: QuestionView, b: QuestionView): boolean =>
  a.subject === b.subject &&
  a.subjectLabel === b.subjectLabel &&
  a.heading === b.heading &&
  a.message === b.message &&
  a.origin === b.origin &&
  a.choices.length === b.choices.length &&
  a.choices.every((choice, i) => choice.key === b.choices[i]?.key)

const subjectTooLong = (length: number): TaskFailed =>
  new TaskFailed({
    message: `The block asked a question about a subject of ${length.toLocaleString("en-US")} characters, more than the ${LIMITS.maxQuestionChars.toLocaleString("en-US")} a question's subject may have, so nothing of the block's ran. A subject is never cut, as an answer names it.`,
  })

const personOnly = (slot: Slot, choice: string): boolean =>
  Option.exists(
    slot.runnable,
    ({ node }) =>
      node.block.question?.choices.some(
        (offered) => offered.key === choice && offered.personOnly === true,
      ) === true,
  )

const offeredBy = (runnable: Runnable): ReadonlyArray<string> =>
  runnable.node.block.question?.choices.map(({ key }) => key) ?? []

interface BlockRead {
  readonly node: BlockNode
  readonly form: Option.Option<Form>
  readonly props: Option.Option<Schema.Json>
  readonly problems: ReadonlyArray<FoundError>
}

const readBlocks = Effect.fnUntraced(function* (
  document: RunbookDocument,
  texts: ReadonlyMap<number, RunbookTexts>,
  patterns: PatternScope,
) {
  const read = yield* Effect.forEach(document.blocks, (node): Effect.Effect<BlockRead> => {
    const none: BlockRead = { node, form: Option.none(), props: Option.none(), problems: [] }
    if (node._tag === "Misconfigured")
      return Effect.map(
        stillReadForm(document, node, texts.get(node.index) ?? NO_FILES, patterns),
        (problems) => ({ ...none, problems }),
      )
    const { props } = node
    switch (node.class) {
      case "credential":
        return Effect.succeed(withShownProps(document, none))
      case "form":
        return Effect.map(
          readForm(
            document,
            node,
            withPatternScope(patterns, () =>
              node.block.fields(props, texts.get(node.index) ?? NO_FILES),
            ),
          ),
          (formRead) =>
            withShownProps(
              document,
              withOutputFields(document, formRead, node.block.outputs(props)),
            ),
        )
      case "task": {
        const fields = node.block.fields
        return Effect.map(
          fields === undefined
            ? Effect.succeed(readProps(document, node))
            : Effect.map(
                readForm(
                  document,
                  node,
                  withPatternScope(patterns, () =>
                    fields(props, texts.get(node.index) ?? NO_FILES),
                  ),
                ),
                (formRead) => withShownProps(document, formRead),
              ),
          (taskRead) => withNextRunShown(document, taskRead, node, texts.get(node.index)),
        )
      }
      case "display":
        return Effect.succeed(readProps(document, node))
    }
  })
  const formsOf = (reads: ReadonlyArray<BlockRead>) =>
    new Map(
      reads.flatMap(({ node, form }) => (Option.isSome(form) ? [[node.index, form.value]] : [])),
    )
  const forms = formsOf(read)
  const indices = blockIndicesOf(document)
  const checked = read.map((blockRead) => withKeyedReads(document, blockRead, forms, indices))
  return {
    document: { ...document, blocks: withProblems(document, checked) },
    forms: formsOf(checked),
    props: new Map(
      checked.flatMap(({ node, props }) =>
        Option.isSome(props) ? [[node.index, props.value]] : [],
      ),
    ),
  }
})

const namedAs = (reference: Reference): string =>
  reference._tag === "Input"
    ? reference.path.join(".")
    : `${reference.blockAsWritten}.${reference.key}`

const stillReadForm = (
  document: RunbookDocument,
  node: MisconfiguredNode,
  texts: RunbookTexts,
  patterns: PatternScope,
): Effect.Effect<ReadonlyArray<FoundError>> => {
  const { block, readable } = node
  const fields = block.class === "form" || block.class === "task" ? block.fields : undefined
  if (readable === undefined || fields === undefined) return Effect.succeed([])
  return Effect.map(
    readForm(
      document,
      node,
      withPatternScope(patterns, () => fields(readable.props, texts)),
    ),
    ({ problems }) =>
      readable.without.size === 0
        ? problems
        : problems.filter(
            ({ location: { file, prop } }) =>
              file !== document.file || (prop !== undefined && !readable.without.has(prop)),
          ),
  )
}

const prefilled = (document: RunbookDocument, { shared }: BlockNode, field: Field): Field => {
  const current = prefillOf(document.blocks, shared, field)
  return current === undefined ? field : { ...field, default: `{{ ${writtenOf(current)} }}` }
}

const readForm = (
  document: RunbookDocument,
  node: BlockNode,
  fields: Effect.Effect<FormSpec, PropErrors>,
): Effect.Effect<BlockRead> =>
  Effect.match(fields, {
    onSuccess: (spec) =>
      Result.match(
        makeForm({ ...spec, fields: spec.fields.map((field) => prefilled(document, node, field)) }),
        {
          onSuccess: (form) => ({
            node,
            form: Option.some(form),
            props: Option.none(),
            problems: [],
          }),
          onFailure: (problems) => ({
            node,
            form: Option.none(),
            props: Option.none(),
            problems: problems.map((problem) => openProblem(document, node, problem)),
          }),
        },
      ),
    onFailure: (errors) => ({
      node,
      form: Option.none(),
      props: Option.none(),
      problems: errors.map(({ message, prop, at }) =>
        openProblem(document, node, message, { prop, at }),
      ),
    }),
  })

function withOutputFields(
  document: RunbookDocument,
  read: BlockRead,
  outputs: FormOutputDecls,
): BlockRead {
  if (Option.isNone(read.form)) return read
  const fields = read.form.value.map(({ field }) => field.name)
  const named = new Set(fields)
  const has =
    fields.length > 0
      ? `Its fields: ${fields.map((name) => said(name)).join(", ")}.`
      : "It has no fields."
  const problems = Object.entries(outputs).flatMap(([output, { field }]) =>
    named.has(field)
      ? []
      : [
          openProblem(
            document,
            read.node,
            `The output "${said(output)}" carries the field "${said(field)}", which the form does not have. ${has}`,
            {
              suggestion: () => {
                const near = nearest(field, fields)
                return near === undefined ? undefined : said(near)
              },
            },
          ),
        ],
  )
  if (problems.length === 0) return read
  return { node: read.node, form: Option.none(), props: Option.none(), problems }
}

const inheritsFields = (node: BlockNode): boolean =>
  node._tag === "Configured" && node.class === "task" && node.block.inheritsFields === true

const lookupOrder = <A>(node: BlockNode, own: A, named: ReadonlyArray<A>): ReadonlyArray<A> =>
  inheritsFields(node) ? [own, ...named] : [...named, own]

const KEYLESS_TYPE: Record<Exclude<Field["type"], "map">, string> = {
  string: "a string",
  int: "an int",
  float: "a float",
  bool: "a bool",
  list: "a list",
  enum: "an enum",
}

function viewDataReads(node: Extract<BlockNode, { readonly _tag: "Configured" }>): {
  readonly inputs: ReadonlyArray<string>
  readonly outputs: ReadonlyArray<{ readonly block: BlockId; readonly key: string }>
} {
  if (viewDataOf(node.block) === undefined) return { inputs: [], outputs: [] }
  const templates = templateTexts(node.block, node.props, "boilerplate")
  const rendered = templates.flatMap(templateReferences)
  const filled = templateTexts(node.block, node.props, "runbooks").flatMap((text) =>
    references(templateOf(text, SHOWN_POLICY)),
  )
  return {
    inputs: [
      ...rendered.flatMap((ref) => (ref._tag === "Input" ? [ref.path] : [])),
      ...filled.flatMap(({ reference }) =>
        reference._tag === "Input" ? [reference.path.join(".")] : [],
      ),
    ],
    outputs: [
      ...outputsRead(...templates),
      ...filled.flatMap(({ reference }) => (reference._tag === "Output" ? [reference] : [])),
    ],
  }
}

function withKeyedReads(
  document: RunbookDocument,
  read: BlockRead,
  forms: ReadonlyMap<number, Form>,
  indices: ReadonlyMap<BlockId, number>,
): BlockRead {
  const { node } = read
  if (node._tag === "Misconfigured" || read.problems.length > 0) return read
  const given = new Set(node.inputs.map(({ path }) => path))
  const viewed = viewDataReads(node).inputs
  const reads: ReadonlyArray<WrittenInput> = [
    ...node.inputs,
    ...Array.from(new Set(viewed), (path) => ({ path, span: node.span })).filter(
      ({ path }) => !given.has(path),
    ),
  ]
  const lastFirst = [
    ...lookupOrder(
      node,
      node.index,
      inputsReadBy(node, indices).map(({ index }) => index),
    ),
  ].reverse()
  const problems = reads.flatMap((written) => {
    const [name = "", ...keys] = written.path.split(".")
    if (keys.length === 0) return []
    for (const index of lastFirst) {
      const field = forms.get(index)?.find((entry) => entry.field.name === name)?.field
      const form = document.blocks[index]
      if (field === undefined || form === undefined) continue
      return field.type === "map" ? [] : [keyedReadProblem(document, node, written, field, form)]
    }
    return []
  })
  return problems.length === 0
    ? read
    : { node, form: Option.none(), props: Option.none(), problems }
}

function keyedReadProblem(
  document: RunbookDocument,
  node: ConfiguredNode,
  written: WrittenInput,
  field: Exclude<Field, { readonly type: "map" }>,
  form: BlockNode,
): FoundError {
  const { path, prop, span, inFile } = written
  const where =
    inFile !== undefined
      ? `${saidPath(inFile)}, a file ${blockName(node)} names,`
      : prop === undefined
        ? blockName(node)
        : `\`${prop}\` on ${blockName(node)}`
  const name = said(field.name)
  const quoted = `${name}.${said(path.slice(field.name.length + 1))}`
  return openProblem(
    document,
    node,
    `${where} reads {{ .inputs.${quoted} }}, but ${name} is ${KEYLESS_TYPE[field.type]} field of ${blockName(form)}, and only a map field has keys. Read {{ .inputs.${name} }}, or make ${name} a map field.`,
    {
      ...(prop === undefined ? {} : { prop }),
      ...(inFile === undefined
        ? { span }
        : { at: { file: inFile, line: span.start.line, column: span.start.column } }),
    },
  )
}

const sentProps = (block: AnyBlock, props: unknown) =>
  Result.flatMap(Schema.encodeUnknownResult(block.props)(props), (encoded) =>
    Schema.decodeUnknownResult(Schema.Json)(encoded),
  )

function readProps(document: RunbookDocument, node: ConfiguredNode): BlockRead {
  return Result.match(sentProps(node.block, node.props), {
    onSuccess: (props) => ({ node, form: Option.none(), props: Option.some(props), problems: [] }),
    onFailure: (error) => ({
      node,
      form: Option.none(),
      props: Option.none(),
      problems: [
        openProblem(
          document,
          node,
          `Runbooks could not send <${node.tag}>'s props to the window (${error.message.replace(/\s+/g, " ")}). This is a bug in Runbooks, not in the runbook.`,
        ),
      ],
    }),
  })
}

function withShownProps(document: RunbookDocument, read: BlockRead): BlockRead {
  if (read.node._tag === "Misconfigured" || read.problems.length > 0) return read
  const shown = shownPropsOf(read.node.block)
  if (shown.length === 0) return read
  const sent = readProps(document, read.node)
  if (Option.isNone(sent.props)) return sent
  const picked = pickedProps(sent.props.value, shown)
  return Object.keys(picked).length === 0 ? read : { ...read, props: Option.some(picked) }
}

type EncodedProps = { readonly [name: string]: Schema.Json }

const propsIn = (props: Schema.Json): EncodedProps =>
  isJsonObject(props) ? Object.fromEntries(Object.entries(props)) : {}

const pickedProps = (props: Schema.Json, names: ReadonlyArray<string>): EncodedProps =>
  Object.fromEntries(Object.entries(propsIn(props)).filter(([name]) => names.includes(name)))

const openProblem = (
  document: RunbookDocument,
  node: BlockNode,
  message: string,
  {
    prop,
    suggestion,
    at,
    span,
  }: {
    readonly prop?: string
    readonly suggestion?: NonNullable<FoundError["suggestion"]>
    readonly at?: PropError["at"]
    readonly span?: Span
  } = {},
): FoundError => ({
  code: "badProp",
  message,
  location: {
    file: at === undefined ? document.file : namedFileLocation(document.file, at.file),
    span: at === undefined ? (span ?? node.span) : pointSpan(at.line, at.column),
    block: saidBlock({
      tag: node.tag,
      ...(node.idAsWritten === undefined ? {} : { id: node.idAsWritten }),
    }),
    ...(prop === undefined ? {} : { prop }),
  },
  ...(suggestion === undefined ? {} : { suggestion }),
  index: node.index,
})

function withProblems(
  document: RunbookDocument,
  read: ReadonlyArray<BlockRead>,
): ReadonlyArray<BlockNode> {
  const parsed = new Set(
    document.blocks.flatMap((node) => (node._tag === "Misconfigured" ? node.errors : [])),
  )
  const found = new FoundErrors(document.file, Math.max(0, MAX_ERRORS - parsed.size))
  for (const { problems } of read) for (const problem of problems) found.add(problem)
  const { errors, more } = found.list()
  const own = new Map<number, ConfigError[]>()
  for (const { error, index } of errors) {
    if (index === undefined) continue
    const list = own.get(index)
    if (list === undefined) own.set(index, [error])
    else list.push(error)
  }
  return read.map(({ node }) => {
    const listed = (own.get(node.index) ?? []).reduce(withError, node)
    return more?.blocks.has(node.index) === true ? withError(listed, more.error) : listed
  })
}

interface HeldScriptFile {
  readonly path: RunbookPath
  readonly text: string
}

function foldsOf(folds: ReadonlyArray<TaskFold> | undefined): {
  readonly folds?: readonly [TaskFold, ...Array<TaskFold>]
} {
  const [first, ...rest] = [...new Set(folds)]
  return first === undefined ? {} : { folds: [first, ...rest] }
}

function choiceEffectsOf(
  choices: ReadonlyArray<Choice<string>> | undefined,
): Pick<
  Extract<DocumentBlock, { readonly _tag: "Configured"; readonly class: "task" }>,
  "choiceEffects"
> {
  const listed = (choices ?? []).flatMap(({ label, effects }) =>
    effects === undefined ? [] : [{ label, effects }],
  )
  return Arr.isReadonlyArrayNonEmpty(listed) ? { choiceEffects: listed } : {}
}

function heldScriptFiles(
  node: ConfiguredNode<"task">,
  files: RunbookTexts,
): ReadonlyArray<HeldScriptFile> {
  return scriptSourcesOf(node.block, node.props).flatMap(
    (source): ReadonlyArray<HeldScriptFile> => {
      if (source._tag !== "File") return []
      const text = files.get(source.path)
      return text === undefined ? [] : [{ path: source.path, text }]
    },
  )
}

function scriptLanguageOf(node: ConfiguredNode<"task">, text: string): string {
  return node.block.scripts?.language?.(node.props, text) ?? "text"
}

function nextRunScriptsOf(
  node: ConfiguredNode<"task">,
  files: RunbookTexts,
): ReadonlyArray<NextRunScript> {
  const props: Readonly<Record<string, unknown>> = propsRecord(node.props)
  return scriptSourcesOf(node.block, node.props).flatMap((source): ReadonlyArray<NextRunScript> => {
    const text = source._tag === "File" ? files.get(source.path) : props[source.prop]
    return typeof text === "string"
      ? [nextRunScript(source, text, scriptLanguageOf(node, text))]
      : []
  })
}

const propsRecord = (props: unknown): Readonly<Record<string, unknown>> =>
  Predicate.isObjectOrArray(props) ? Object.fromEntries(Object.entries(props)) : {}

function withNextRunShown(
  document: RunbookDocument,
  read: BlockRead,
  task: ConfiguredNode<"task">,
  files: RunbookTexts | undefined,
): BlockRead {
  if (read.node._tag === "Misconfigured" || read.problems.length > 0) return read
  const scripts = nextRunScriptsOf(task, files ?? NO_FILES)
  if (scripts.length === 0) return read
  const problems = nextRunProblems(scripts, read.node.shared.env ?? {})
  if (problems.length === 0) return read
  return {
    node: read.node,
    form: Option.none(),
    props: Option.none(),
    problems: problems.map(({ message, prop }) =>
      openProblem(document, read.node, message, prop === undefined ? {} : { prop }),
    ),
  }
}

const ownerOf = (node: {
  readonly id?: BlockId
  readonly tag: string
  readonly index: number
}): string => node.id ?? `${node.tag}@${node.index}`

function markdownOf(
  owner: string,
  block: AnyBlock,
  props: Schema.Json | undefined,
  decoded: unknown,
  tree: (text: string) => TreeNode | undefined,
): MarkdownTrees | undefined {
  if (!Predicate.isObjectOrArray(props)) return undefined
  const entries = new Map(Object.entries(props))
  const trees = markdownPropsOf(block).flatMap((name) => {
    const text = entries.get(name)
    const made = typeof text === "string" ? tree(text) : undefined
    return made === undefined ? [] : [[name, made] as const]
  })
  const all = [...trees, ...nestedMarkdownOf(block, decoded, tree)]
  return all.length === 0
    ? undefined
    : Object.fromEntries(
        all.map(([name, made]) => [name, tickedTree(made, { block: owner, prop: name })]),
      )
}

function nestedMarkdownOf(
  block: AnyBlock,
  decoded: unknown,
  tree: (text: string) => TreeNode | undefined,
): ReadonlyArray<readonly [string, TreeNode]> {
  switch (block.class) {
    case "form":
    case "task":
      break
    case "display":
    case "credential":
      return []
  }
  const nested = block.shown?.nestedMarkdown
  if (nested === undefined || !Predicate.isObjectOrArray(decoded)) return []
  const values = new Map(Object.entries(decoded))
  return Object.entries(nested).flatMap(([prop, textsOf]) => {
    const value = values.get(prop)
    if (textsOf === undefined || value === undefined || value === null) return []
    return Object.entries(textsOf(value)).flatMap(([key, text]) => {
      const made = tree(text)
      return made === undefined
        ? []
        : [[nestedMarkdownKey<Readonly<Record<string, unknown>>>(prop, key), made] as const]
    })
  })
}

const tickedItemsOf = (trees: ReadonlyArray<TreeNode | undefined>): ReadonlyMap<TickKey, boolean> =>
  new Map(trees.flatMap((tree) => (tree === undefined ? [] : [...tickedItemsIn(tree)])))

const shownTickedItems = (shown: ShownView | undefined): ReadonlyMap<TickKey, boolean> =>
  shown === undefined
    ? new Map()
    : tickedItemsOf([shown.descriptionTree, ...Object.values(shown.markdown ?? {})])

const authoredTicksOf = ({
  tree,
  blocks,
}: Pick<DocumentView, "tree" | "blocks">): ReadonlyMap<TickKey, boolean> =>
  tickedItemsOf([
    tree,
    ...blocks.flatMap((block) => [
      block.descriptionTree,
      ...Object.values(block._tag === "Configured" ? (block.markdown ?? {}) : {}),
    ]),
  ])

const viewDataDoesOf = (block: AnyBlock): string | undefined => viewDataOf(block)?.does

const tickedAt = (tree: TreeNode | undefined, block: string, prop: string): TreeNode | undefined =>
  tree === undefined ? undefined : tickedTree(tree, { block, prop })

const descriptionTreeOf = (
  node: BlockNode,
  description: string | undefined,
  tree: (description: string) => TreeNode | undefined,
): TreeNode | undefined =>
  description === undefined || (node._tag === "Configured" && node.class === "display")
    ? undefined
    : tickedAt(tree(description), ownerOf(node), "description")

function documentViewOf(
  document: RunbookDocument,
  props: ReadonlyMap<number, Schema.Json>,
  texts: ReadonlyMap<number, RunbookTexts>,
): DocumentView {
  const { frontMatter } = document
  const topLevel = new Set(
    (document.tree.children ?? []).flatMap((child) =>
      child.type === "block" && typeof child["index"] === "number" ? [child["index"]] : [],
    ),
  )
  return {
    hash: document.hash.combined,
    ...(frontMatter.title === undefined ? {} : { title: frontMatter.title }),
    tree: document.tree,
    blocks: document.blocks.map((node): DocumentBlock => {
      const { title, description, autoCollapse } = node.shared
      const descriptionTree = descriptionTreeOf(node, description, blockMarkdownTree)
      const { block } = node
      const noun =
        block.class === "display" && topLevel.has(node.index) ? block.page?.noun : undefined
      const placed = {
        index: node.index,
        tag: node.tag,
        block: block.name,
        ...(node.id === undefined ? {} : { id: node.id }),
        ...(node.idAsWritten === undefined || node.idAsWritten === node.id
          ? {}
          : { idAsWritten: node.idAsWritten }),
        ...(block.class === "task" && block.icon !== undefined ? { icon: block.icon } : {}),
        span: node.span,
        ...(title === undefined ? {} : { title }),
        ...(description === undefined ? {} : { description }),
        ...(descriptionTree === undefined ? {} : { descriptionTree }),
        ...(autoCollapse === undefined ? {} : { autoCollapse }),
      }
      const page = noun === undefined ? {} : { page: { noun } }
      if (node._tag === "Misconfigured") {
        const broken = { _tag: "Misconfigured", ...placed, errors: node.errors } as const
        switch (node.class) {
          case "display":
            return { ...broken, class: "display", ...page, step: false }
          case "task":
            return { ...broken, class: "task", step: true }
          case "credential":
            return { ...broken, class: "credential", step: true }
          case "form":
            return node.nestedIn === undefined
              ? { ...broken, class: "form", step: true }
              : { ...broken, class: "form", step: false, nestedIn: node.nestedIn }
        }
      }
      const sent = props.get(node.index)
      const markdown = markdownOf(ownerOf(node), block, sent, node.props, blockMarkdownTree)
      const content = {
        ...(sent === undefined ? {} : { props: sent }),
        ...(markdown === undefined ? {} : { markdown }),
      }
      const does = viewDataDoesOf(block)
      const reads = does === undefined ? {} : { viewDataDoes: does }
      const shows = node.showWhen === undefined ? {} : { showWhen: node.showWhen }
      switch (node.class) {
        case "display":
          return {
            _tag: "Configured",
            ...placed,
            class: "display",
            ...page,
            step: false,
            effects: [],
            ...reads,
            ...content,
            ...shows,
          }
        case "form":
          return node.nestedIn === undefined
            ? {
                _tag: "Configured",
                ...placed,
                class: "form",
                step: true,
                effects: [],
                ...reads,
                ...content,
              }
            : {
                _tag: "Configured",
                ...placed,
                class: "form",
                step: false,
                nestedIn: node.nestedIn,
                effects: [],
                ...reads,
                ...content,
              }
        case "task": {
          const scriptFiles = heldScriptFiles(node, texts.get(node.index) ?? NO_FILES)
          return {
            _tag: "Configured",
            ...placed,
            class: "task",
            step: true,
            effects: node.block.effects,
            ...(node.block.finishesSession === true ? { finishesSession: true } : {}),
            ...foldsOf(node.block.folds),
            ...choiceEffectsOf(node.block.question?.choices),
            ...(node.block.messages === undefined ? {} : { messages: node.block.messages }),
            ...reads,
            ...content,
            ...(scriptFiles.length === 0
              ? {}
              : { scriptFiles: scriptFiles.map((held) => held.path) }),
            ...shows,
          }
        }
        case "credential":
          return {
            _tag: "Configured",
            ...placed,
            class: "credential",
            step: true,
            effects: node.block.effects,
            ...(node.block.alwaysFindsSignIns === true ||
            node.block.request(node.props).detect.some(({ kind }) => kind !== "outputs")
              ? { findsSignIns: true }
              : {}),
            ...content,
          }
      }
    }),
    warnings: document.warnings,
  }
}

function blockIndicesOf(document: RunbookDocument): ReadonlyMap<BlockId, number> {
  const indices = new Map<BlockId, number>()
  for (const node of document.blocks)
    if (node.id !== undefined && !indices.has(node.id)) indices.set(node.id, node.index)
  return indices
}

function inputsReadBy(node: BlockNode, indices: ReadonlyMap<BlockId, number>): Slot["reads"] {
  return Array.from(new Set(node.shared.inputsId)).flatMap((id) => {
    const index = indices.get(id)
    return index === undefined ? [] : [{ index, id }]
  })
}

/** The blocks that can wait for a prefill: by their own form, or by one they read, however far. */
function blocksReachingPrefill(
  document: RunbookDocument,
  forms: ReadonlyMap<number, Form>,
): ReadonlySet<number> {
  const indices = blockIndicesOf(document)
  const found = new Set([...forms].flatMap(([index, form]) => (hasPrefill(form) ? [index] : [])))
  for (let grew = found.size > 0; grew;) {
    grew = false
    for (const node of document.blocks)
      if (
        !found.has(node.index) &&
        inputsReadBy(node, indices).some((read) => found.has(read.index))
      ) {
        found.add(node.index)
        grew = true
      }
  }
  return found
}

function slotsOf(document: RunbookDocument): ReadonlyArray<Slot> {
  const outside = readersOfOutsideState(document)
  const ids = new Map<number, BlockId>()
  for (const node of document.blocks) if (node.id !== undefined) ids.set(node.index, node.id)
  const indices = blockIndicesOf(document)
  return document.blocks.flatMap((node) => {
    if (node.id === undefined) return []
    const walked = walkedBy(node)
    const templates = node.templates.map(({ text, mode }) => ({
      template: templateOf(text, SHOWN_POLICY),
      mode,
    }))
    const waits: Wait[] = []
    for (const edge of document.edges) {
      const target = ids.get(edge.to)
      if (edge.from !== node.index || target === undefined) continue
      if (walked.has(target) && edge.source._tag !== "Output") continue
      const capability = edge.source._tag === "Prop" ? edge.source.capability : "run"
      const outputsOnly = edge.source._tag === "Output"
      const fromTemplate = edge.source._tag === "Output" && edge.filledIn === true
      const seen = waits.findIndex(
        (wait) => wait.target === edge.to && wait.blocker.capability === capability,
      )
      if (seen === -1)
        waits.push({
          target: edge.to,
          blocker: { _tag: "WaitingFor", block: target, capability },
          outputsOnly,
          onlyTemplated: fromTemplate,
        })
      else {
        const wait = waits[seen]!
        waits[seen] = {
          ...wait,
          outputsOnly: wait.outputsOnly && outputsOnly,
          onlyTemplated: wait.onlyTemplated && fromTemplate,
        }
      }
    }
    const reads = inputsReadBy(node, indices)
    const keysRead = new Map<number, Map<string, boolean>>()
    for (const { from, to, source, filledIn } of document.edges) {
      if (from !== node.index || source._tag !== "Output") continue
      const keys = keysRead.get(to) ?? new Map<string, boolean>()
      keysRead.set(to, keys.set(source.key, filledIn === true && keys.get(source.key) !== false))
    }
    const readsOutputs = Array.from(keysRead, ([index, filled]) => {
      const id = ids.get(index)
      const keys: ReadonlySet<string> = new Set(filled.keys())
      const filledOnly = new Set(Array.from(filled).flatMap(([key, only]) => (only ? [key] : [])))
      return id === undefined ? [] : [{ index, id, keys, filledOnly }]
    }).flat()
    return [
      {
        index: node.index,
        node,
        id: node.id,
        waits,
        templates,
        reads,
        readsOutputs,
        envOutputs: node.class === "task" ? envOutputs(node.shared.env ?? {}) : new Map(),
        readsOutsideState: outside.has(node.index),
        runnable: runnableOf(node),
        formOutputs: formOutputsOf(node),
      },
    ]
  })
}

function walkedBy(node: BlockNode): ReadonlySet<BlockId> {
  if (node._tag === "Misconfigured" || node.class !== "credential") return new Set()
  return new Set(
    node.block
      .request(node.props)
      .detect.flatMap((source) => (source.kind === "outputs" ? [source.from] : [])),
  )
}

interface ConfiguredCredential extends PlacedSlot {
  readonly node: ConfiguredNode<"credential">
}

function credentialSlotsOf(slots: ReadonlyArray<Slot>): ReadonlyArray<ConfiguredCredential> {
  return slots.flatMap(({ node, index, id }) =>
    node._tag === "Misconfigured" || node.class !== "credential"
      ? []
      : [{ index, id, node, block: node.block, outputs: node.block.outputs(node.props) }],
  )
}

const signInNamesOf = (document: RunbookDocument): ReadonlySet<string> =>
  new Set(
    document.blocks.flatMap((node) => (node.class === "credential" ? node.block.envNames : [])),
  )

function formOutputsOf(node: BlockNode): FormOutputDecls {
  return node._tag === "Configured" && node.class === "form" ? node.block.outputs(node.props) : {}
}

function runnableOf(node: BlockNode): Option.Option<Runnable> {
  if (node._tag === "Misconfigured" || node.class !== "task") return Option.none()
  const { block, props, shared } = node
  return Option.some({
    node,
    outputs: block.outputs(props),
    exclusive: shared.exclusive === true,
    staysDone: staysDoneOf(block, props),
    listsRepository: block.repository?.listed?.(props) ?? true,
    runsCommands: block.effects.includes("process"),
  })
}

const unlistedIf = (slot: Slot): { readonly unlisted?: true } =>
  Option.exists(slot.runnable, ({ listsRepository }) => !listsRepository) ? { unlisted: true } : {}

const outputsView = (outputs: ReadonlyMap<string, Held<string>>): Record<string, OutputView> =>
  Object.fromEntries(Array.from(outputs, ([key, output]) => [key, visible(output)]))

const sameOutput = (a: Held<string> | undefined, b: Held<string> | undefined): boolean =>
  a === undefined || b === undefined
    ? a === b
    : a.sensitive === b.sensitive && reveal(a) === reveal(b)

const sameOutputs = (
  a: ReadonlyMap<string, Held<string>>,
  b: ReadonlyMap<string, Held<string>>,
): boolean =>
  a.size === b.size && Array.from(a).every(([key, output]) => sameOutput(output, b.get(key)))

const sourceChanged = (had: ReadSource, now: ReadSource): boolean => {
  if (had === now) return false
  if (now instanceof Map) return !(had instanceof Map) || !sameOutputs(had, now)
  if (Array.isArray(now)) return !Array.isArray(had) || !sameEntered(had, now)
  return had instanceof Map || Array.isArray(had)
}

function taskErrorOf(cause: Cause.Cause<TaskError>): TaskError {
  const error = Cause.findErrorOption(cause)
  if (Option.isSome(error)) return error.value
  if (Cause.hasInterruptsOnly(cause)) return new TaskCancelled({})
  const defect = Cause.squash(cause)
  return new TaskFailed({
    message: `The block stopped with an unexpected error: ${defect instanceof Error ? defect.message : String(defect)}`,
  })
}

const startedBy = (origin: Origin | undefined): { readonly startedBy?: "agent" } =>
  origin === "agent" ? { startedBy: origin } : {}
const submittedBy = (origin: Origin | undefined): Saved => ({
  kind: "run",
  payload: { _tag: "Submitted", ...startedBy(origin) },
})
const RESET_AFTER_SUBMIT: Saved = { kind: "run", payload: { _tag: "ResetAfterSubmit" } }

type SubmitState = "never" | "submitted" | "reset"

interface SavedBlock {
  readonly form: Form | undefined
  readonly confirmations: number | undefined
  readonly submitted: SubmitState | undefined
  readonly submittedBy: Origin | undefined
  readonly run: RunState | null | undefined
  readonly wrote: Wrote | undefined
  readonly written: Written | null | undefined
  readonly agentChange: boolean | undefined
  readonly credential: CredentialState | undefined
  readonly env: CredentialEnv | undefined
  readonly kept: string | undefined
  readonly signingOut: boolean
  readonly actedAt: number | undefined
  readonly entered: EnteredOutputs | undefined
  readonly markedDone: boolean | undefined
}

const SAVED_BLOCK_KINDS: ReadonlyArray<SavedKind> = [
  "values",
  "run",
  "owned",
  "credential",
  "entered",
  "markedDone",
]

const NOTHING_SAVED: SavedBlock = {
  form: undefined,
  confirmations: undefined,
  submittedBy: undefined,
  submitted: undefined,
  run: undefined,
  wrote: undefined,
  written: undefined,
  agentChange: undefined,
  credential: undefined,
  env: undefined,
  kept: undefined,
  signingOut: false,
  actedAt: undefined,
  entered: undefined,
  markedDone: undefined,
}

const sameSavedValues = (a: Form, b: Form | undefined): boolean =>
  a === b ||
  (b !== undefined && JSON.stringify(savedValuesOf(a)) === JSON.stringify(savedValuesOf(b)))

const comparableLinked = (linked: Linked<Held<FieldValue>> | undefined) => {
  switch (linked?._tag) {
    case "Ready":
      return [linked._tag, reveal(linked.value)]
    case "Failed":
      return [linked._tag, linked.error]
    case "Waiting":
    case "Rendering":
    case undefined:
      return [linked?._tag]
  }
}

const sameOutputsEntered = (a: EnteredOutputs | undefined, b: EnteredOutputs | undefined) =>
  a === b ||
  (a !== undefined &&
    b !== undefined &&
    a.size === b.size &&
    Array.from(a).every(([block, keys]) => {
      const other = b.get(block)
      return (
        other?.size === keys.size &&
        Array.from(keys).every(([key, held]) => {
          const had = other.get(key)
          return (
            had !== undefined && had.sensitive === held.sensitive && reveal(had) === reveal(held)
          )
        })
      )
    }))

/** Another block's checkout gives a done run a new state that holds the same outputs. */
const sameRun = (a: RunState | null | undefined, b: RunState | null | undefined): boolean =>
  (a ?? null) === (b ?? null) ||
  (a?._tag === "Done" && b?._tag === "Done" && a.outputs === b.outputs)

/** A framed page fills its form as it loads, so only a reset of one is surely a person's. */
const formChanged = (last: SavedBlock, now: SavedBlock): boolean => {
  const byView =
    now.form !== undefined &&
    now.form.length > 0 &&
    now.form.every(({ field }) => field.setBy === "view")
  if (byView) return now.submitted !== last.submitted && now.submitted === "reset"
  return (
    (last.form !== undefined && !sameSavedValues(last.form, now.form)) ||
    now.confirmations !== last.confirmations ||
    (now.submitted ?? "never") !== (last.submitted ?? "never")
  )
}

const somebodyChanged = (last: SavedBlock, now: SavedBlock): boolean =>
  formChanged(last, now) ||
  !sameRun(last.run, now.run) ||
  now.wrote?.run !== last.wrote?.run ||
  !sameOutputsEntered(last.entered, now.entered) ||
  (now.markedDone ?? false) !== (last.markedDone ?? false) ||
  now.actedAt !== last.actedAt

const FORSAKEN_KINDS = SAVED_BLOCK_KINDS.filter((kind) => kind !== "owned")

const savedEnteredOf = (entered: EnteredOutputs): SavedEntered => ({
  outputs: Object.fromEntries(
    Array.from(entered, ([block, keys]) => [
      block,
      Object.fromEntries(
        Array.from(keys, ([key, held]) => [
          key,
          { value: reveal(held), sensitive: held.sensitive },
        ]),
      ),
    ]),
  ),
})

const restoredEntered = (saved: SavedEntered): EnteredOutputs =>
  new Map(
    Object.entries(saved.outputs).map(([block, keys]) => [
      block,
      new Map(
        Object.entries(keys).map(([key, { value, sensitive }]) => [key, hold(sensitive, value)]),
      ),
    ]),
  )

export type FormValues = "afterSubmit" | "live"

const planIsRead = (ran: Exit.Exit<unknown, TaskError>): boolean =>
  Exit.isSuccess(ran) ||
  Option.exists(
    Cause.findErrorOption(ran.cause),
    (error) => error._tag === "TaskFailed" || error._tag === "TaskTimedOut",
  )

function keptFindings(
  block: TaskOf<AnyBlock>,
  findings: unknown,
): Result.Result<Schema.Json, string> {
  const schema = block.findings
  if (schema === undefined)
    return Result.fail(
      "Runbooks did not keep what the run found: its block declares no findings. This is a bug in Runbooks, not in the runbook.",
    )
  const encoded = Result.flatMap(Schema.encodeUnknownResult(schema)(findings), (json) =>
    Schema.decodeUnknownResult(Schema.Json)(json),
  )
  if (Result.isFailure(encoded))
    return Result.fail(
      `Runbooks did not keep what the run found: its block could not encode it (${encoded.failure.message.replace(/\s+/g, " ")}). This is a bug in Runbooks, not in the runbook.`,
    )
  const chars = JSON.stringify(encoded.success).length
  return chars > LIMITS.maxFindingsChars
    ? Result.fail(
        `Runbooks did not keep what the run found for the block's view: it is ${chars} characters as JSON, over the limit of ${LIMITS.maxFindingsChars}.`,
      )
    : Result.succeed(encoded.success)
}

function restoredFindings(slot: Slot, saved: Schema.Json | undefined): Schema.Json | undefined {
  if (saved === undefined || Option.isNone(slot.runnable)) return undefined
  const { block } = slot.runnable.value.node
  if (block.findings === undefined) return undefined
  return Option.match(Schema.decodeUnknownOption(block.findings)(saved), {
    onNone: () => undefined,
    onSome: (findings) => Result.getOrUndefined(keptFindings(block, findings)),
  })
}

const savedFindingsOf = (run: Run): { readonly findings?: Schema.Json } =>
  run.findings === undefined ? {} : { findings: run.findings }

const encodePlan = Schema.encodeSync(PlanSummary)
const decodePlan = Schema.decodeUnknownOption(PlanSummary)

const savedPlanOf = (run: Run): { readonly plan?: Schema.Json } =>
  run.plan === undefined
    ? {}
    : { plan: encodePlan(fitPlan(run.plan.summary, MAX_SAVED_PLAN_CHARS)) }

const restoredPlan = (saved: Schema.Json | undefined): PlanView | undefined =>
  saved === undefined
    ? undefined
    : Option.getOrUndefined(
        Option.map(decodePlan(saved), (summary) => ({
          summary: fitPlan(summary, LIMITS.maxPlanChars),
          fromEarlierRun: true as const,
        })),
      )

const savedFilesOfRun = (run: Run) =>
  savedFilesOf(
    Array.from(run.files, ([file, change]) => ({ path: file, change })),
    run.filesTruncated,
  )

const savedOutputsOf = (outputs: ReadonlyMap<string, Held<string>>): SavedOutputs =>
  Array.from(outputs, ([key, output]) => ({
    key,
    value: reveal(output),
    sensitive: output.sensitive,
  }))

const restoredOutputs = (saved: SavedOutputs): ReadonlyMap<string, Held<string>> =>
  new Map(saved.map(({ key, value, sensitive }) => [key, hold(sensitive, value)]))

function savedRunOf(run: Run): SavedRun {
  const { state, log } = run
  switch (state._tag) {
    case "Running":
      return { _tag: "Running", ...startedBy(run.origin) }
    case "Done":
      return {
        _tag: "Done",
        ...startedBy(run.origin),
        outcome: state.outcome,
        ...(state.exitCode === undefined ? {} : { exitCode: state.exitCode }),
        outputs: savedOutputsOf(state.outputs),
        env: Object.fromEntries(
          Array.from(state.env, ([name, value]) => [name, Redacted.value(value)]),
        ),
        repository: Option.match(state.repository, {
          onNone: () => null,
          onSome: (ref) => ({
            path: ref.path,
            remoteUrl: Option.getOrNull(ref.remoteUrl),
            ...Option.match(ref.branch, { onNone: () => ({}), onSome: (branch) => ({ branch }) }),
            ...Option.match(state.checkedOut, {
              onNone: () => ({}),
              onSome: (checkedOut) => ({ checkedOut }),
            }),
          }),
        }),
        log: savedLogOf(log.slice(log.start()), log.end()),
        ...savedFindingsOf(run),
        ...savedPlanOf(run),
        ...savedFilesOfRun(run),
      }
    case "Failed":
      return {
        _tag: "Failed",
        ...startedBy(run.origin),
        error: state.error,
        ...Option.match(state.kept, {
          onNone: () => ({}),
          onSome: (kept) => ({
            kept: savedOutputsOf(kept),
            ...(run.keptBy === "agent" ? { keptBy: run.keptBy } : {}),
          }),
        }),
        log: savedLogOf(log.slice(log.start()), log.end()),
        ...savedFindingsOf(run),
        ...savedPlanOf(run),
        ...savedFilesOfRun(run),
      }
  }
}

/** An ownership with no output owns nothing: its row is there for the agent's mark. */
const savedWrittenOf = (written: Written | null, agentChange: boolean): SavedOwned | undefined => {
  if (written !== null && "output" in written) {
    const { output, files, cut, kept } = written
    return savedOwnedOf(output, files, cut === true, kept, agentChange)
  }
  const seeded = written?.seeded ?? []
  return agentChange || seeded.length > 0
    ? savedOwnedOf("", NOTHING_OWNED, written?.cut === true, NOTHING_KEPT, agentChange, seeded)
    : undefined
}

const restoredWritten = (
  saved: SavedOwned | undefined,
  files: ReadonlyMap<string, FileChange["change"]>,
  filesCut: boolean,
): Written => {
  const cut = saved?.cut === true ? { cut: true as const } : {}
  if (saved !== undefined && saved.output !== "")
    return {
      output: saved.output,
      files: new Map(saved.files),
      kept: new Map((saved.kept ?? []).map(([at, rendered, disk]) => [at, { rendered, disk }])),
      ...cut,
    }
  const there = Array.from(files, ([file, change]) => (change === "deleted" ? [] : [file])).flat()
  if (saved?.seeded !== undefined) return { seeded: saved.seeded, ...cut }
  return { seeded: there, ...(filesCut ? { cut: true as const } : cut) }
}

const savedResetOf = (wrote: Wrote): SavedRun => ({
  _tag: "Reset",
  ...savedFilesOf(
    Array.from(wrote.files, ([file, change]) => ({ path: file, change })),
    wrote.filesTruncated,
  ),
})

/** No hashes: an unsaved run may have written any of these, so no difference is known to be anyone's. */
const wroteFromOwned = (owned: SavedOwned): Wrote | undefined => {
  if (owned.output === "" && owned.seeded === undefined) return undefined
  const paths =
    owned.output === ""
      ? (owned.seeded ?? [])
      : [...owned.files, ...(owned.kept ?? [])].map(([at]) => nodePath.join(owned.output, at))
  return {
    run: crypto.randomUUID(),
    files: new Map(paths.map((file) => [file, "created" as const])),
    filesTruncated: owned.cut === true,
    written: { seeded: paths, ...(owned.cut === true ? { cut: true as const } : {}) },
  }
}

const restoredWrote = (saved: SavedRun, owned: SavedOwned | undefined): Wrote | undefined => {
  if (saved._tag !== "Reset") return undefined
  const files = new Map((saved.files ?? []).map(({ path: file, change }) => [file, change]))
  return {
    run: crypto.randomUUID(),
    files,
    filesTruncated: saved.filesTruncated === true,
    written: restoredWritten(owned, files, saved.filesTruncated === true),
  }
}

function restoredRun(slot: Slot, saved: SavedRun, owned: SavedOwned | undefined): Run | undefined {
  if (Option.isNone(slot.runnable)) return undefined
  const restore = (
    state: RunState,
    kept: {
      readonly omitted: number
      readonly lines: ReadonlyArray<LogLine>
      readonly findings?: Schema.Json
      readonly plan?: Schema.Json
    },
    touched: SavedFiles = {},
  ): Run => {
    const log = makeWindow(RUN_LOG, kept.omitted)
    log.push(kept.lines)
    const files = new Map((touched.files ?? []).map(({ path: file, change }) => [file, change]))
    return {
      id: decodeRunId(crypto.randomUUID()),
      slot,
      log,
      flushed: log.start(),
      state,
      files,
      filesTruncated: touched.filesTruncated === true,
      findings: restoredFindings(slot, kept.findings),
      plan: restoredPlan(kept.plan),
      written: restoredWritten(owned, files, touched.filesTruncated === true),
      origin: "startedBy" in saved ? saved.startedBy : undefined,
      keptBy: "keptBy" in saved ? saved.keptBy : undefined,
      awaitsCheck:
        state._tag === "Done" &&
        Option.exists(slot.runnable, ({ node }) => node.block.checkResumed !== undefined),
      fromEarlierRun: true,
    }
  }
  switch (saved._tag) {
    case "Submitted":
    case "ResetAfterSubmit":
    case "Reset":
      return undefined
    case "Running":
      return restore(
        {
          _tag: "Failed",
          error: new TaskFailed({ message: "Runbooks stopped before the run ended." }),
          kept: Option.none(),
        },
        { omitted: 0, lines: [] },
      )
    case "Done":
      return restore(
        {
          _tag: "Done",
          outcome: saved.outcome,
          ...(saved.exitCode === undefined ? {} : { exitCode: saved.exitCode }),
          outputs: restoredOutputs(saved.outputs),
          env: new Map(
            Object.entries(saved.env).map(([name, value]) => [name, Redacted.make(value)]),
          ),
          repository: Option.map(
            Option.fromNullOr(saved.repository),
            ({ path: folder, remoteUrl, branch }) => ({
              block: slot.id,
              path: folder,
              remoteUrl: Option.fromNullOr(remoteUrl),
              branch: Option.fromUndefinedOr(branch),
              ...unlistedIf(slot),
            }),
          ),
          checkedOut: Option.fromUndefinedOr(saved.repository?.checkedOut),
        },
        {
          ...saved.log,
          ...(saved.findings === undefined ? {} : { findings: saved.findings }),
          ...(saved.plan === undefined ? {} : { plan: saved.plan }),
        },
        saved,
      )
    case "Failed":
      return restore(
        {
          _tag: "Failed",
          error: saved.error,
          kept: Option.map(Option.fromUndefinedOr(saved.kept), restoredOutputs),
        },
        {
          ...saved.log,
          ...(saved.findings === undefined ? {} : { findings: saved.findings }),
          ...(saved.plan === undefined ? {} : { plan: saved.plan }),
        },
        saved,
      )
  }
}

export type ParsedRunbook = Extract<ParseResult, { readonly _tag: "Parsed" }>

export type ReloadResult =
  | { readonly _tag: "Reloaded" }
  | { readonly _tag: "Unchanged" }
  | Extract<ReloadHeld, { readonly _tag: "Running" }>

export interface RunbookRead {
  readonly text: string | undefined
  readonly parsed: ParseResult | { readonly _tag: "Unreadable"; readonly message: string }
  readonly missing?: true
}

/** What a look found at the runbook's path. `There` has no text to compare. */
export type RunbookSeen =
  | { readonly _tag: "Text"; readonly hash: ContentHash; readonly cut: boolean }
  | { readonly _tag: "There" }
  | { readonly _tag: "Gone" }

export type ReloadFilesFrom = "read" | "held"

export type ReloadBy = "watcher" | "reread"

export type RunbookReload = ReloadResult | Exclude<ReloadHeld, { readonly _tag: "Running" }>

function keepKeyOf(node: BlockNode): string | undefined {
  if (node._tag === "Misconfigured") return undefined
  const { block } = node
  const cosmetic = new Set(cosmeticPropsOf(block))
  const shared = Object.entries(node.shared)
    // `suggestFrom` decides what prefilled fields start with, compared apart, and lists.
    .filter(([prop]) => !isShownShared(prop) && prop !== "suggestFrom")
    .sort(Order.mapInput(Order.String, ([prop]) => prop))
  const encoded = Result.flatMap(Schema.encodeUnknownResult(block.props)(node.props), (props) =>
    Schema.decodeUnknownResult(Schema.Record(Schema.String, Schema.Json))(props),
  )
  if (Result.isFailure(encoded)) return undefined
  const own = Object.entries(encoded.success).filter(([prop]) => !cosmetic.has(prop))
  return JSON.stringify([block.name, own, shared])
}

interface RunAsked {
  readonly _tag: "run"
  readonly runnable: Runnable
  readonly run: Run | undefined
  readonly reads: ReadonlyArray<ReadSource>
  readonly upstream: ReadonlyArray<Upstream>
  readonly answer: Answer | undefined
  readonly nextFilesVersion: NextFilesVersion | undefined
  readonly copy: number | undefined
  readonly fails?: TaskFailed
}

interface StopAsked {
  readonly _tag: "stop"
  readonly action: "cancel" | "reset"
  /** The person's run that waited to start when this was asked: approved, it stops that run, started or not. */
  readonly covers: WaitingRun | undefined
  readonly run: Run | undefined
  readonly state: RunState["_tag"] | undefined
  readonly submit: Submit | undefined
  readonly markedDone: boolean
}

interface Press {
  readonly documents: number
  readonly forms: ReadonlyMap<
    number,
    { readonly now: Form; readonly read: Form | undefined; readonly signIn: Form | undefined }
  >
  readonly outputs: ReadonlyMap<number, ReadonlyMap<string, Held<string>> | undefined>
  readonly gave: ReadonlySet<number>
  readonly entered: BlockRecord["entered"]
}

interface RunPress extends Press {
  readonly uses: string
  readonly reads: string | undefined
}

interface SubmitPress extends Press {
  readonly entries: Form
  readonly rendering: ReadonlyArray<string>
}

interface PressedSubmit {
  readonly form: BlockId
  readonly ended: Deferred.Deferred<void>
  wentThrough: boolean
}

interface Followed {
  readonly form: BlockId
  readonly submit: PressedSubmit | undefined
}

export interface RequestOrder {
  readonly submit?: SubmitName | undefined
  readonly follows?: Follows | undefined
}

interface WaitingRun {
  readonly asked: RunPress | undefined
  readonly values: SubmitPress | undefined
  readonly submit: PressedSubmit | undefined
  readonly follows: ReadonlyArray<Followed>
  behindSubmit: boolean
  readonly block: BlockId
  readonly origin: Origin
  readonly startsItself: boolean
  readonly approval: ApprovalId | undefined
  approved: boolean
  readonly renderRefusal: Refusal | undefined
  readonly stopped: Deferred.Deferred<StopAsked["action"]>
  /** The last sign-in stays until the request ends, checked or not. */
  checking: Arr.NonEmptyReadonlyArray<BlockId> | undefined
  second: boolean
}

interface Pending {
  readonly approval: Approval
  readonly slot: Slot
  /** The question a person met that this request stands in for. */
  readonly replaced: Extract<PersonRequest, { readonly _tag: "Asking" }> | undefined
  readonly asked:
    | RunAsked
    | StopAsked
    | {
        readonly _tag: "act"
        readonly action: CredentialAction
        readonly state: CredentialState | undefined
      }
}

interface Asking {
  readonly question: QuestionView
  readonly metByPerson: boolean
  readonly slot: Slot
  readonly asked: RunAsked
}

type PersonRequest =
  | { readonly _tag: "Approval"; readonly order: number; readonly pending: Pending }
  | { readonly _tag: "Asking"; readonly order: number; readonly asking: Asking }

const QUESTION_OPEN = { _tag: "Refused", reason: { _tag: "QuestionOpen" } } as const

const OPENED_BY_AGENT = {
  _tag: "Refused",
  reason: {
    _tag: "OpenedByAgent",
    message:
      "The window doesn't show a session that an agent opened, so the person can't approve this. Close this session, ask them to open the runbook in the window, and work in the session they opened: it goes on from what this one holds.",
  },
} as const

const sameAsked = (held: Pending["asked"], asked: Pending["asked"]): boolean => {
  switch (held._tag) {
    case "run":
      return asked._tag === "run" && asked.answer?.choice === held.answer?.choice
    case "act":
      return asked._tag === "act" && sameAction(held.action, asked.action)
    case "stop":
      return asked._tag === "stop" && asked.action === held.action
  }
}

const approvalIn = (request: PersonRequest): ReadonlyArray<Pending> => {
  switch (request._tag) {
    case "Approval":
      return [request.pending]
    case "Asking":
      return []
  }
}

const askingIn = (request: PersonRequest): ReadonlyArray<Asking> => {
  switch (request._tag) {
    case "Approval":
      return []
    case "Asking":
      return [request.asking]
  }
}

type ReadSource = Form | CredentialState | ReadonlyMap<string, Held<string>> | undefined

type SameForm = (now: Form | undefined, then: Form | undefined) => boolean

/** What an approval shows the person holds only while its forms are the very ones. */
const sameForm: SameForm = (now, then) => now === then

/** A question holds while what is entered in its forms stays. */
const sameFormEntered: SameForm = (now, then) =>
  now === then || (now !== undefined && then !== undefined && sameEntered(now, then))

interface Upstream {
  readonly credential: CredentialState | undefined
  readonly roleIds: Readonly<Record<string, string>>
  readonly form: Form | undefined
}

const decodeApprovalId = Schema.decodeSync(ApprovalId)
const sameAction = Schema.toEquivalence(CredentialAction)

const neverWaits = (
  tag: CredentialAction["_tag"],
): tag is (typeof NEVER_WAITING_CREDENTIAL_ACTIONS)[number] =>
  (NEVER_WAITING_CREDENTIAL_ACTIONS as ReadonlyArray<string>).includes(tag)

function targetOf(
  action: CredentialAction,
  state: ShownState | undefined,
): { readonly target: ApprovalTarget } | Record<string, never> {
  switch (action._tag) {
    case "SignInTo": {
      if (!("role" in action)) {
        const named =
          state?._tag === "ChoosingTarget" &&
          state.level.name === action.level &&
          state.needsSignIn?.id === action.id
            ? state.needsSignIn.name
            : undefined
        return {
          target: {
            level: targetText(action.level),
            id: targetText(action.id),
            ...(named === undefined ? {} : { name: targetText(named) }),
          },
        }
      }
      const row =
        state?._tag === "Ready"
          ? (state.reach ?? []).find(({ role }) => roleKey(role) === roleKey(action.role))
          : undefined
      return {
        target: {
          role: targetText(row?.role ?? action.role),
          ...(row?.id === undefined ? {} : { id: targetText(row.id) }),
          ...(row?.name === undefined ? {} : { name: targetText(row.name) }),
        },
      }
    }
    case "ChooseTarget": {
      const named =
        state?._tag === "ChoosingTarget" && action.id !== null
          ? state.options.find((option) => option.id === action.id)?.name
          : undefined
      return {
        target: {
          level: targetText(action.level),
          id: action.id === null ? null : targetText(action.id),
          ...(named === undefined ? {} : { name: targetText(named) }),
        },
      }
    }
    case "ChangeTarget":
    case "Switch":
      return { target: { level: targetText(action.level) } }
    case "SignIn": {
      if (state?._tag !== "Switching") return {}
      const [level, id] = Object.entries(action.targets ?? {})[0] ?? []
      if (level === undefined || id === undefined) return {}
      const named = state.choices
        .find((choice) => choice.level.name === level)
        ?.options.find((option) => option.id === id)?.name
      return {
        target: {
          level: targetText(level),
          id: targetText(id),
          ...(named === undefined ? {} : { name: targetText(named) }),
        },
      }
    }
    case "Confirm":
    case "Decline":
    case "Cancel":
    case "CheckAgain":
    case "SignOut":
      return {}
    default: {
      const unhandled: never = action
      return unhandled
    }
  }
}

function approvedAction(
  action: CredentialAction,
  state: CredentialState | undefined,
): Approval["action"] | undefined {
  if (neverWaits(action._tag)) return undefined
  if (action._tag !== "ChooseTarget") return action._tag
  return state?._tag === "Ready" ||
    (state?._tag === "ChoosingTarget" && state.identity !== undefined)
    ? action._tag
    : undefined
}

const movesReadyTarget = (action: CredentialAction, state: CredentialState | undefined): boolean =>
  state?._tag === "Ready" &&
  (action._tag === "ChangeTarget" ||
    action._tag === "Switch" ||
    action._tag === "ChooseTarget" ||
    action._tag === "SignInTo")

export interface Session {
  readonly id: SessionId
  readonly name: () => SessionName
  readonly rename: (name: SessionName) => Effect.Effect<void, UnknownSession>
  readonly summary: () => Omit<SessionSummary, "openedBy">
  /** The runbook's title and the count of its steps, as a list of sessions shows them. */
  readonly overview: () => SavedOverview
  readonly view: () => SessionView
  readonly documentView: () => DocumentView
  readonly trust: (hash: ContentHash, runner: Runner) => Effect.Effect<TrustResult>
  readonly documentHash: () => DocumentHash
  readonly rememberedTrust: (hashes: Option.Option<DocumentHash>) => Effect.Effect<void>
  readonly forgetTrust: Effect.Effect<void>
  readonly events: (after: number | undefined) => Stream.Stream<EventEnvelope, UnknownSequence>
  readonly readEvents: (
    after: number | undefined,
    limit: number,
    timeoutMillis: number,
  ) => Effect.Effect<EventPage, UnknownSequence>
  readonly getBlock: (
    block: BlockId,
    logOffset: number | undefined,
    logLimit: number | undefined,
  ) => Effect.Effect<BlockView, UnknownBlock>
  readonly getScriptFiles: (block: BlockId) => Effect.Effect<ScriptFiles, UnknownBlock>
  readonly suggest: (
    block: BlockId,
    ask: { readonly field: string; readonly query: string; readonly refresh?: true },
  ) => Effect.Effect<SuggestReply, UnknownBlock | InstructionModeOn | SuggestRefused>
  readonly lookup: (
    block: BlockId,
    request: Schema.Json,
  ) => Effect.Effect<Schema.Json, UnknownBlock | InstructionModeOn | LookupRefused | LookupFailed>
  readonly runBlock: (
    block: BlockId,
    origin: Origin,
    nextRunVersion?: NextRunVersion,
    answer?: Answer,
    nextFilesVersion?: NextFilesVersion,
    accepting?: ReadonlySet<string>,
    order?: RequestOrder,
  ) => Effect.Effect<
    RunResult,
    UnknownSession | UnknownBlock | WrongClass | Forbidden | InstructionModeOn
  >
  readonly acceptNextFiles: (
    block: BlockId,
    nextFilesVersion: NextFilesVersion,
    files: ReadonlyArray<string>,
    follows?: Follows,
  ) => Effect.Effect<
    RunResult,
    UnknownSession | UnknownBlock | WrongClass | Forbidden | InstructionModeOn
  >
  readonly keepNextFiles: (
    block: BlockId,
    nextFilesVersion: NextFilesVersion,
    files: ReadonlyArray<string>,
  ) => Effect.Effect<KeepResult, UnknownSession | UnknownBlock | WrongClass>
  readonly acceptingChanged: (was: AcceptSettings) => Effect.Effect<void>
  readonly getNextFiles: (block: BlockId) => Effect.Effect<NextFiles, UnknownBlock | NoNextFiles>
  readonly setValues: (
    block: BlockId,
    values: Readonly<Record<string, FieldValue>>,
    origin: Origin,
    parts?: PartValues,
  ) => Effect.Effect<SetValuesResult, UnknownSession | UnknownBlock | WrongClass>
  readonly enterOutputs: (
    block: BlockId,
    outputs: ReadonlyArray<{
      readonly block: BlockId
      readonly key: string
      readonly value: string | null
    }>,
  ) => Effect.Effect<EnterOutputsResult, UnknownSession | UnknownBlock | WrongClass>
  readonly markDone: (
    block: BlockId,
    done: boolean,
  ) => Effect.Effect<void, UnknownSession | UnknownBlock>
  readonly tick: (tick: TickKey, ticked: boolean) => Effect.Effect<void, UnknownSession>
  readonly confirmValues: (
    block: BlockId,
    origin: Origin,
  ) => Effect.Effect<ReadonlyArray<FieldView>, UnknownSession | UnknownBlock | WrongClass>
  readonly cancelBlock: (
    block: BlockId,
    origin: Origin,
    subject?: string,
  ) => Effect.Effect<
    CancelResult,
    UnknownSession | UnknownBlock | WrongClass | Forbidden | InstructionModeOn
  >
  readonly resetBlock: (
    block: BlockId,
    origin: Origin,
  ) => Effect.Effect<
    ResetResult,
    UnknownSession | UnknownBlock | WrongClass | Forbidden | InstructionModeOn
  >
  readonly fromDisk: {
    readonly lastRead: () => string | undefined
    readonly reload: (
      readDisk: Effect.Effect<RunbookRead>,
      files: ReloadFilesFrom,
      by?: ReloadBy,
    ) => Effect.Effect<RunbookReload, UnknownSession>
    readonly filesChanged: (
      readDisk: Effect.Effect<ReadonlyMap<RunbookPath, FileFact>>,
    ) => Effect.Effect<void, UnknownSession>
    readonly reloadFolder: (
      folder: Effect.Effect<RunbookFolderRead>,
    ) => Effect.Effect<void, UnknownSession>
    readonly runbookSeen: (
      look: Effect.Effect<RunbookSeen | undefined>,
    ) => Effect.Effect<void, UnknownSession>
    readonly isGone: () => boolean
    readonly refusedAsMissing: () => boolean
    readonly refusedUnread: () => boolean
    readonly unwatched: (
      message: string,
      of: "runbook" | "rest",
    ) => Effect.Effect<void, UnknownSession>
  }
  readonly saveReview: (saved: SavedReview) => Effect.Effect<void>
  readonly reloadFiles: (
    block: BlockId,
    hash: ContentHash,
    folder: Effect.Effect<RunbookFolderRead>,
  ) => Effect.Effect<ReloadFilesResult, UnknownSession | UnknownBlock>
  readonly waitForBlock: (
    block: BlockId,
    timeoutMillis: number,
    logOffset: number | undefined,
    logLimit: number | undefined,
  ) => Effect.Effect<{ readonly block: BlockView; readonly timedOut: boolean }, UnknownBlock>
  readonly actOnCredential: (
    block: BlockId,
    action: CredentialAction,
    origin: Origin,
  ) => Effect.Effect<
    ActResult,
    UnknownSession | UnknownBlock | WrongClass | Forbidden | InstructionModeOn
  >
  readonly resolveApproval: (
    approval: ApprovalId,
    approve: boolean,
    follows?: Follows,
  ) => Effect.Effect<ResolveResult, UnknownSession | UnknownApproval | InstructionModeOn>
  readonly denyApprovals: Effect.Effect<void>
  readonly instructionModeChanged: Effect.Effect<void>
  readonly outputs: () => Record<string, Record<string, OutputView>>
  readonly repositories: () => ReadonlyArray<RepositoryRef>
  readonly markUsed: (at: number, save: boolean) => Effect.Effect<boolean>
  readonly close: Effect.Effect<void>
  readonly closing: () => boolean
  /** Told who asks for each step that changes the session, before anything judges it. */
  readonly askedBy: (origin: Origin) => void
}

export interface SessionWork {
  readonly decided: () => void
  readonly read: () => void
  readonly reloaded: (held: {
    readonly blocks: number
    readonly before: Readonly<Record<string, number>>
    readonly stores: Readonly<Record<string, number>>
  }) => void
}

export const SessionWork = Context.Reference<SessionWork>("runbooks/engine/SessionWork", {
  defaultValue: () => ({ decided: () => {}, read: () => {}, reloaded: () => {} }),
})

const openSession = Effect.fnUntraced(function* (
  options: {
    readonly id: SessionId
    readonly name: SessionName
    readonly opener: Origin
    readonly runbook: ParsedRunbook
    readonly appVersion: string
    readonly roots: Roots
    readonly baseEnvironment: Effect.Effect<BaseEnvironment>
    readonly freshPath: Effect.Effect<Option.Option<PathNotRead>>
    readonly registry: Registry
    readonly stateFolder: string
    readonly secrets: ReadonlyArray<Redacted.Redacted<string>>
    readonly network: Effect.Effect<ProviderNetwork>
    readonly rereadTrust: Effect.Effect<void>
    readonly resume: Option.Option<Resume>
    readonly previousFinished: Option.Option<PreviousFinished>
    readonly saver: SessionSaver
    readonly remembered: Option.Option<DocumentHash>
    readonly firstSequence: number
    readonly formValues: FormValues
    readonly renderValue: (
      template: string,
      variables: Readonly<Record<string, unknown>>,
      timeLimitMillis: number,
    ) => Effect.Effect<TimedRender>
    readonly envPrefixes: ReadonlyMap<BlockId, EnvPrefix>
    readonly machineLoginTargets: "check" | "ignore"
    readonly agents: Effect.Effect<{ readonly access: boolean; readonly confirm: boolean }>
    readonly autoAccept: Effect.Effect<boolean>
    readonly instructionMode: Effect.Effect<boolean>
    readonly editedFiles: Effect.Effect<EditedFiles>
    readonly reloadsOnSave: boolean
    readonly watch?: (
      session: Session,
      files: () => ReadonlyMap<RunbookPath, FileFact>,
      copied: () => boolean,
    ) => Effect.Effect<void>
  },
  scope: Scope.Closeable,
) {
  const { id, roots, baseEnvironment, freshPath, saver, registry, appVersion } = options
  const resume = Option.getOrUndefined(options.resume)
  const previousFinished = Option.getOrUndefined(options.previousFinished)
  const tally = yield* SessionWork
  let instructionMode = false
  let editedPolicy: EditedFiles = "template"
  let autoAccepting = false
  const policyAndAccepting = Effect.zip(options.editedFiles, options.autoAccept)
  const opening = yield* readBlocks(
    options.runbook.document,
    options.runbook.texts,
    options.runbook.patterns,
  )
  let document = opening.document
  let texts = options.runbook.texts
  let fileBytes = options.runbook.fileBytes
  let scriptBlocks = options.runbook.scriptBlocks
  let folderRead = options.runbook.runbookFolder
  let runbookFolder = runbookFolderOf(folderRead, roots.runbook)
  let copyVersion = 0
  let source = options.runbook.source
  let lastRead: string | undefined = source
  let lastReloadFoundNone = false
  /** Undefined while nothing watches the runbook. */
  let runbookSeen: RunbookSeen | undefined
  let runbookOnDiskShown: RunbookOnDisk | undefined
  let heldFiles = options.runbook.files
  const disk = new Map<RunbookPath, FileFact>()
  let agentAsked = false
  let reloadHold:
    | {
        readonly _tag: "Refused"
        readonly why: Exclude<ReloadHeld, { readonly _tag: "Running" }>
        readonly files: ReloadFilesFrom
        readonly by: ReloadBy
      }
    | {
        readonly _tag: "Waiting"
        readonly read: ParsedRunbook
        readonly files: ReloadFilesFrom
        readonly by: ReloadBy
      }
    | undefined
  let rereadsAsked = 0
  let documentsTaken = 0
  let heldShown: ReloadHeld | undefined
  let unwatched: Unwatched | undefined
  let notSaved: NotSaved | undefined = saver.locked() ? UNENCRYPTED_NOT_SAVED : undefined
  let finishedBy: { readonly finished: Finished; logged: boolean } | undefined
  const runBase = Effect.map(baseEnvironment, (base) => withoutNames(base, signInNamesOf(document)))
  let documentView = documentViewOf(document, opening.props, texts)
  let slots = slotsOf(document)
  let blockIndices = blockIndicesOf(document)
  let reachingPrefill = blocksReachingPrefill(document, opening.forms)
  let enclosing = enclosingConditions(document)
  const credentialSlots = credentialSlotsOf(slots)
  let credentialSlotAt = new Map(credentialSlots.map((slot) => [slot.index, slot]))
  const viewReads = yield* Scope.provide(FiberMap.make<number>(), scope)
  const startViewRead = yield* FiberMap.runtime(viewReads)()
  const nextRenders = yield* Scope.provide(FiberMap.make<number>(), scope)
  const startNextRender = yield* FiberMap.runtime(nextRenders)()
  let unkept: Scope.Closeable[] = []
  const rendersFolder = nodePath.join(options.stateFolder, "renders")
  let viewDataAsks = 0
  const viewDataChars = new WeakMap<ViewDataView, number>()
  const charsOfViewData = (shown: ViewDataView | undefined): number => {
    if (shown?._tag !== "Read") return 0
    const known = viewDataChars.get(shown)
    if (known !== undefined) return known
    const chars = JSON.stringify(shown.data).length
    viewDataChars.set(shown, chars)
    return chars
  }
  const propsKeys = new WeakMap<ConfiguredNode, string>()
  /** At most `VALUE_RENDERS_KEPT`, or as many as the forms' fields may hold parts, if more. */
  const valueRenders = new Map<string, ValueRender>()
  const valueRendersKept = () => {
    let fields = 0
    for (const { form } of records.values()) fields += form?.now.length ?? 0
    return Math.max(VALUE_RENDERS_KEPT, fields * LIMITS.maxValues)
  }
  const valueRendering = yield* Scope.provide(FiberMap.make<string, void, never>(), scope)
  const startValueRender = yield* FiberMap.runtime(valueRendering)()
  const valueRendered = yield* PubSub.sliding<void>(1)
  let moves = 0
  let valuesSent = 0
  const valueRendersRunning = new Map<string, number>()
  const fieldRendersOf = (index: number, field: string): FieldRenders => {
    const { fieldRenders } = recordAt(index)
    const known = fieldRenders.get(field)
    if (known !== undefined) return known
    const made = { spentMillis: 0, held: 0, lock: Semaphore.makeUnsafe(1) }
    fieldRenders.set(field, made)
    return made
  }
  const BUDGET_SPENT: ValueRender = {
    _tag: "OutOfTime",
    error: `This field's templates took over ${LIMITS.previewTimeLimitMillis} ms to render together. They render again when a value or an output changes, or the runbook reloads.`,
  }
  let missingRenders:
    | { readonly form: number; readonly fields: ReadonlyArray<string>; readonly keys: Set<string> }
    | undefined
  const renderOfValue =
    (index: number): LinkLookup["render"] =>
    (template, variables, field, secret) => {
      const key = JSON.stringify(secret ? [template, variables, valuesSent] : [template, variables])
      const known = valueRenders.get(key)
      if (
        known === undefined &&
        missingRenders !== undefined &&
        (index !== missingRenders.form || missingRenders.fields.includes(field))
      )
        missingRenders.keys.add(JSON.stringify([template, variables]))
      if (typeof world === "object") {
        const spent = recordAt(index).fieldRenders.get(field)?.spentMillis ?? 0
        return known ?? (spent >= LIMITS.previewTimeLimitMillis ? BUDGET_SPENT : undefined)
      }
      if (known !== undefined) {
        valueRenders.delete(key)
        valueRenders.set(key, known)
        return known
      }
      const queue = fieldRendersOf(index, field)
      if (queue.spentMillis >= LIMITS.previewTimeLimitMillis) return BUDGET_SPENT
      if (closing()) return undefined
      const asked = valueRendersRunning.has(key)
      valueRendersRunning.set(key, moves)
      if (asked) return undefined
      queue.held += 1
      const rendering = queue.lock.withPermits(1)(
        Effect.suspend((): Effect.Effect<ValueRender | undefined> => {
          if (valueRendersRunning.get(key) !== moves) return Effect.succeed(undefined)
          const left = LIMITS.previewTimeLimitMillis - queue.spentMillis
          if (left <= 0) return Effect.succeed(BUDGET_SPENT)
          const startedAt = moves
          return Effect.map(options.renderValue(template, variables, left), (timed) => {
            if (moves === startedAt) queue.spentMillis += timed.millis
            if (!timed.tookTooLong) return timed.render
            return left < LIMITS.previewTimeLimitMillis
              ? BUDGET_SPENT
              : {
                  _tag: "OutOfTime" as const,
                  error: `A template in this field took over ${LIMITS.previewTimeLimitMillis} ms to render.`,
                }
          })
        }),
      )
      const keep = (rendered: ValueRender | undefined) => {
        if (rendered !== undefined && rendered !== BUDGET_SPENT) {
          valueRenders.set(key, rendered)
          const kept = valueRendersKept()
          for (const old of valueRenders.keys()) {
            if (valueRenders.size <= kept) break
            valueRenders.delete(old)
          }
        }
        valueRendersRunning.delete(key)
        queue.held -= 1
        return queue.held === 0
          ? Effect.andThen(
              update(() => {}),
              PubSub.publish(valueRendered, undefined),
            )
          : Effect.void
      }
      // A fork runs at once: without this yield, a renderer that answers at once ends mid-read.
      startValueRender(key, Effect.yieldNow.pipe(Effect.andThen(rendering), Effect.flatMap(keep)))
      return undefined
    }

  const rendersEnd = (rendering: () => boolean): Effect.Effect<void> =>
    Effect.asVoid(
      Effect.timeoutOption(
        Effect.scoped(
          Effect.gen(function* () {
            const wake = yield* PubSub.subscribe(valueRendered)
            while (rendering()) yield* PubSub.take(wake)
          }),
        ),
        LIMITS.maxRenderWaitMillis,
      ),
    )

  const rendersAmong = (index: number, names: ReadonlySet<string>): boolean => {
    const form = formNowAt(index)
    return (
      form !== undefined &&
      renderingFieldsOf(form, formSourcesOf(index)).some((name) => names.has(name))
    )
  }

  const givingForm = (index: number): Slot | undefined => {
    const slot = slotAt.get(index)
    return slot?.node.class === "form" && outputsPublished(slot) !== undefined ? slot : undefined
  }

  const renderingRead = (slot: Slot): ReadonlyArray<Blocker> => {
    const found = new Map<string, Blocker>()
    const add = (
      block: BlockId,
      index: number,
      form: Form | undefined,
      formAt: (index: number) => Form | undefined,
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
    for (const read of slot.node.class === "form" ? [] : slot.readsOutputs) {
      const target = givingForm(read.index)
      if (target === undefined) continue
      const held = read.filledOnly.size === 0 ? undefined : outputKeysHeld(slot, read.id)
      const fields = Array.from(read.keys)
        .filter((key) => !read.filledOnly.has(key) || held?.has(key) === true)
        .filter((key) => enteredOf(slot, read.id, key) === undefined)
        .map((key) => target.formOutputs[key]?.field)
      add(read.id, read.index, formAt(read.index), formAt, new Set(fields))
    }
    for (const index of [slot.index, ...(enclosing.get(slot.index) ?? [])]) {
      const node = document.blocks[index]
      const condition = node === undefined ? undefined : conditionOf(node)
      if (condition?._tag !== "Output") continue
      const target = givingForm(blockIndices.get(condition.block) ?? -1)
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
          const target = givingForm(blockIndices.get(block) ?? -1)
          if (target === undefined) continue
          const fields = new Set([target.formOutputs[key]?.field])
          add(target.id, target.index, signInFormAt(target.index), signInFormAt, fields)
        }
      }
    }
    return Array.from(found.values())
  }

  const waitingRuns = new Set<WaitingRun>()
  const namedSubmits = new Map<SubmitName, PressedSubmit>()

  const submittedForms = (
    block: BlockId,
    press: SubmitPress | undefined,
  ): ReadonlyMap<number, BlockForm> => {
    if (press === undefined || press.documents !== documentsTaken) return NONE_SUPPOSED
    const index = blockIndices.get(block) ?? -1
    const held = records.get(index)?.form
    return held === undefined ? NONE_SUPPOSED : new Map([[index, { ...held, now: press.entries }]])
  }

  const asPressed = <A>({ block, values }: WaitingRun, work: () => A): A =>
    values === undefined ? work() : readingAs("now", work, submittedForms(block, values))

  const readsRendering = (wait: WaitingRun): boolean => {
    const slot = slots.find((candidate) => candidate.id === wait.block)
    return slot !== undefined && asPressed(wait, () => renderingRead(slot).length > 0)
  }
  const lock = yield* Semaphore.make(1)
  const diskReads = yield* Semaphore.make(1)
  const lookups = yield* Semaphore.make(LIMITS.maxLookupsInFlight)
  const changed = yield* PubSub.sliding<void>(1)

  let trust: Trust = { _tag: "Untrusted" }
  let remembered = Option.getOrUndefined(options.remembered)
  const trustState = (): TrustState => {
    const hash = document.hash.combined
    if (trust._tag === "Trusted")
      return remembered?.combined === hash
        ? { trusted: true, hash, remembered: true }
        : { trusted: true, hash }
    return remembered === undefined || remembered.combined === hash
      ? { trusted: false, hash }
      : { trusted: false, hash, changed: trustChangesOf(document.file, remembered, document.hash) }
  }
  const changeTrust = (emit: (event: EngineEvent) => void, change: () => void) => {
    const before = JSON.stringify(trustState())
    change()
    const after = trustState()
    if (JSON.stringify(after) !== before) emit({ _tag: "TrustChanged", trust: after })
  }
  let closeState: "open" | "closing" | "closed" = "open"
  const closing = () => closeState !== "open"
  const records = new Map<number, BlockRecord>(
    document.blocks.map((node) => [node.index, reloadedRecord(NEW, opening.forms.get(node.index))]),
  )
  const recordAt = (index: number): BlockRecord => {
    const record = records.get(index)
    if (record === undefined)
      throw bugInRunbooksError(`the session has no record of a block at place ${index}`)
    return record
  }
  const runAt = (index: number): Run | undefined => records.get(index)?.run
  const wroteAt = (index: number): Wrote | undefined => {
    const run = runAt(index)
    return run === undefined ? records.get(index)?.wrote : wroteOf(run)
  }
  const turnSeed = (index: number, seed: Written | undefined, turned: Owning) => {
    if (seed === undefined || !("seeded" in seed)) return
    const run = runAt(index)
    if (run !== undefined) {
      run.written = turned
      return
    }
    const record = records.get(index)
    if (record?.wrote !== undefined) record.wrote = { ...record.wrote, written: turned }
  }
  const NONE_SUPPOSED: ReadonlyMap<number, BlockForm> = new Map()
  let supposed = NONE_SUPPOSED
  const formHeld = (index: number): BlockForm | undefined =>
    supposed.get(index) ?? records.get(index)?.form
  const formNowAt = (index: number): Form | undefined => formHeld(index)?.now
  let nextRequestOrder = 0
  let withdrawnByReload: ReadonlyArray<PersonRequest> = []
  const requestsAsked = (): ReadonlyArray<PersonRequest> =>
    Array.from(records.values())
      .flatMap(({ request }) => (request === undefined ? [] : [request]))
      .sort((a, b) => a.order - b.order)
  const approvalsAsked = (): ReadonlyArray<Pending> => requestsAsked().flatMap(approvalIn)
  const askingsAsked = (): ReadonlyArray<Asking> => requestsAsked().flatMap(askingIn)
  const requestOf = (block: BlockId): PersonRequest | undefined => {
    const index = blockIndices.get(block)
    return index === undefined ? undefined : records.get(index)?.request
  }
  const approvalOf = (block: BlockId): Pending | undefined => {
    const request = requestOf(block)
    switch (request?._tag) {
      case "Approval":
        return request.pending
      case "Asking":
      case undefined:
        return undefined
    }
  }
  const askingOf = (block: BlockId): Asking | undefined => {
    const request = requestOf(block)
    switch (request?._tag) {
      case "Approval":
      case undefined:
        return undefined
      case "Asking":
        return request.asking
    }
  }
  const takenBy = (asking: Asking | undefined): Taken | undefined =>
    asking === undefined
      ? undefined
      : {
          subject: asking.question.subject,
          choices: asking.question.choices.map(({ key }) => key),
        }
  const settle = (held: Pending | Asking) => {
    const blockRecord = records.get(held.slot.index)
    if (blockRecord !== undefined) blockRecord.request = undefined
  }
  const log = makeWindow(EVENT_LOG, options.firstSequence)
  const lastLogged = (): { readonly sequence?: number } =>
    log.end() === 0 ? {} : { sequence: log.end() - 1 }
  const logEnded = () => log.slice(log.end() - 1)[0]?.event._tag === "SessionClosed"

  for (const slot of slots) {
    const record = recordAt(slot.index)
    const { form } = record
    const values = resume?.values.get(slot.id)
    if (values !== undefined && form !== undefined) form.now = resumeValues(form.now, values)
    const entered = resume?.entered.get(slot.id)
    if (entered !== undefined && slot.node.class === "task")
      record.entered = restoredEntered(entered)
    if (resume?.markedDone.has(slot.id) === true && blockIndices.get(slot.id) === slot.index)
      record.markedDone = true
    const owned = resume?.owned.get(slot.id)
    if (slot.node.class === "task") {
      const alone = resume?.ownedAlone.get(slot.id)
      if (alone !== undefined) record.wrote = wroteFromOwned(alone)
      if (owned?.agentChange === true)
        record.readsChanged = {
          seen: "",
          sources: [],
          repository: undefined,
          signIns: new Map(),
          by: new Set<Origin>(["agent"]),
        }
    }
    const saved = resume?.runs.get(slot.id)
    if (saved === undefined) continue
    if (slot.node._tag === "Configured" && slot.node.class === "form" && form !== undefined)
      switch (saved._tag) {
        case "Submitted":
          form.submit = { state: "submitted", last: form.now, by: saved.startedBy }
          break
        case "ResetAfterSubmit":
          form.submit = { state: "reset", last: form.now }
          break
        case "Reset":
        case "Running":
        case "Done":
        case "Failed":
          break
      }
    if (slot.node.class === "task") {
      record.run = restoredRun(slot, saved, owned)
      record.wrote = restoredWrote(saved, owned)
    }
  }

  let saved: {
    trust: boolean
    readonly blocks: Map<number, SavedBlock>
  } = { trust: false, blocks: new Map() }
  const submitStateOf = (index: number): SubmitState => formHeld(index)?.submit.state ?? "never"
  const submitter = (index: number): Origin | undefined => {
    const submit = records.get(index)?.form?.submit
    return submit?.state === "submitted" ? submit.by : undefined
  }

  let review: SavedReview | undefined
  let savedReview: SavedReview | undefined
  let authoredTicks = authoredTicksOf(documentView)
  let savedTicks: ReadonlyMap<TickKey, boolean> = resume?.ticks ?? new Map()
  let ticks = savedTicks
  let savedOverview: SavedOverview = resume?.overview ?? {}
  let savedRunbook = document.hash.runbook
  let sessionName = options.name
  let savedName = sessionName
  const saving = yield* Semaphore.make(1)
  let refusalsWarned: ReadonlySet<string> = new Set()
  const removedSaved = new Set<BlockId>()
  let fileHashes = fileHashesOf(document)

  const credentialWrite = (
    slot: PlacedSlot,
    state: CredentialState | undefined,
    env: CredentialEnv | undefined,
    files: Readonly<Record<string, string>>,
  ): Effect.Effect<SaveOutcome | void, SessionDatabaseError> | undefined => {
    switch (state?._tag) {
      case "Ready":
        return env === undefined
          ? undefined
          : saver.put(
              slot.id,
              {
                kind: "credential",
                payload: savedLoginOf(slot, state, env, credentials.sourceSecrets(slot.index)),
              },
              files,
            )
      case "SignedOut":
      case "Expired":
      case "RequirementNotMet":
        return saver.drop(slot.id, "credential")
      case undefined:
      case "Detecting":
      case "Found":
      case "Confirming":
      case "SigningIn":
      case "SigningInTo":
      case "ChoosingTarget":
      case "Switching":
      case "Unavailable":
        return undefined
    }
  }

  const forsaken = new Map<string, ReadonlyArray<SavedKind>>()

  const savedNow = (slot: Slot): SavedBlock => {
    const blockRecord = records.get(slot.index)
    const run = blockRecord?.run
    const task = slot.node.class === "task"
    const credential = credentialSlotAt.has(slot.index)
    const login = credential ? credentials.stateOf(slot.index) : undefined
    return {
      form: blockRecord?.form?.now,
      confirmations: blockRecord?.form?.confirmations,
      submitted: slot.node.class === "form" ? submitStateOf(slot.index) : undefined,
      submittedBy: submitter(slot.index),
      run: task ? (run?.state ?? null) : undefined,
      wrote: task && run === undefined ? blockRecord?.wrote : undefined,
      written: task
        ? ((run === undefined ? blockRecord?.wrote?.written : run.written) ?? null)
        : undefined,
      agentChange: task ? blockRecord?.readsChanged?.by.has("agent") === true : undefined,
      credential: login,
      env: credential ? store.get(slot.id) : undefined,
      // A value newly kept masked changes what a login saves, not its state.
      kept:
        login?._tag === "Ready"
          ? JSON.stringify(Array.from(credentials.sourceSecrets(slot.index)))
          : undefined,
      signingOut: credential && credentials.signingOut(slot.index),
      actedAt: credential ? credentials.actedAt(slot.index) : undefined,
      entered: blockRecord?.entered,
      markedDone: blockRecord?.markedDone === true,
    }
  }

  const titleNow = (index: number): ShownView | undefined => {
    const node = document.blocks[index]
    const title = node?.shared.title
    return node === undefined || title === undefined || !holdsReference(title)
      ? undefined
      : { index, title: fill(title, fillSourcesOf(node)).value }
  }

  const checkingSavedLogin = (slot: Slot): boolean => {
    if (!credentialSlotAt.has(slot.index)) return false
    if (credentials.checkingSavedLogin(slot.index)) return true
    const status = records.get(slot.index)?.status
    if (status?._tag !== "Blocked" || !credentials.comesBack(slot.index)) return false
    return status.by.every((blocker) => {
      if (blocker._tag !== "WaitingFor") return false
      const other = slots.find((candidate) => candidate.id === blocker.block)
      return other !== undefined && checkingSavedLogin(other)
    })
  }

  /** Reads what the last update logged, so a save draws no view again, unless it is `onceTrusted`. */
  const overviewNow = (onceTrusted = false): SavedOverview => {
    const { title } = document.frontMatter
    const views = new Map(
      slots.map((slot) => {
        const blockRecord = records.get(slot.index)
        const view = {
          class: slot.node.class,
          status: onceTrusted ? statusOf(slot) : blockRecord?.status,
          markedDone: blockRecord?.markedDone,
          checkingSavedLogin: checkingSavedLogin(slot),
          fields: blockRecord?.fieldsLogged,
        }
        return [slot.id, view] as const
      }),
    )
    const shownAt = (index: number) => records.get(index)?.shownLogged
    const { done, total, cantRun, next } = countSteps(
      documentView,
      views,
      (index) => (onceTrusted ? hiddenAt(index) : shownAt(index)?.hidden === true),
      instructionMode,
    )
    const following =
      next === undefined
        ? {}
        : {
            next: listedTitle(
              stepNameOf(next.block, onceTrusted ? titleNow(next.index) : shownAt(next.index)),
            ),
          }
    return {
      ...(title?.trim() ? { title: listedTitle(title) } : {}),
      ...(total === 0 ? {} : { progress: { done, total, cantRun, ...following } }),
    }
  }

  /** Until trust, what the session shows once it is trusted: trust comes back after it opens. */
  const overviewToSave = () =>
    trust._tag === "Trusted" ? overviewNow() : readingAs("trusted", () => overviewNow(true))

  const forsakeState = (kind: SavedKind) => {
    forsaken.set("", Array.from(new Set([...(forsaken.get("") ?? []), kind])))
  }

  const savePass: Effect.Effect<void> = Effect.suspend(() => {
    const locked = saver.locked()
    let runbookChanged: Effect.Effect<void> = Effect.void
    if (savedRunbook !== document.hash.runbook) {
      savedRunbook = document.hash.runbook
      runbookChanged = saver.runbookChanged(savedRunbook)
    }
    const problems = new Set<string>()
    const warnOf = (error: SessionDatabaseError) =>
      Effect.suspend(() => {
        const problem = problemOf(error)
        const told = refusalsWarned.has(problem) || problems.has(problem)
        problems.add(problem)
        return told ? Effect.void : Effect.logWarning(problem)
      })
    let lastRefusal: SessionDatabaseError | undefined
    const noteRefusal = (error: SessionDatabaseError) =>
      Effect.suspend(() => {
        lastRefusal = error
        return warnOf(error)
      })
    const writes: Array<Effect.Effect<void>> = []
    const write = (save: Effect.Effect<unknown, SessionDatabaseError>, done: () => void) =>
      writes.push(save.pipe(Effect.andThen(Effect.sync(done)), Effect.catch(noteRefusal)))
    const writeState = (
      save: Effect.Effect<SaveOutcome | void, SessionDatabaseError>,
      done: () => void,
    ) =>
      writes.push(
        Effect.suspend(() => (saver.locked() ? Effect.succeed("locked" as const) : save)).pipe(
          Effect.map((outcome) => {
            if (outcome !== "locked") done()
          }),
          Effect.catch(noteRefusal),
        ),
      )
    const record = saved
    if (trust._tag === "Trusted" && trust.chosen && !record.trust)
      write(saver.trust(document.hash.combined), () => {
        record.trust = true
      })
    if (finishedBy !== undefined)
      write(saver.finish(DateTime.toEpochMillis(finishedBy.finished.at)), () => {})
    if (sessionName !== savedName) {
      const name = sessionName
      writes.push(
        saver.rename(name).pipe(
          Effect.andThen(
            Effect.sync(() => {
              savedName = name
            }),
          ),
          Effect.catch(warnOf),
        ),
      )
    }
    if (locked) {
      savedReview = review
      if (ticks !== savedTicks) {
        savedTicks = ticks
        forsakeState("ticks")
      }
      removedSaved.clear()
      for (const slot of slots) {
        if (blockIndices.get(slot.id) !== slot.index) continue
        const last = record.blocks.get(slot.index)
        const now = savedNow(slot)
        if (last !== undefined && somebodyChanged(last, now)) forsaken.set(slot.id, FORSAKEN_KINDS)
        record.blocks.set(slot.index, now)
      }
      // The overview may count a step whose own rows are deleted here.
      if (forsaken.size > 0) forsakeState("overview")
      for (const [block, kinds] of forsaken)
        write(saver.forsake(block, kinds), () => forsaken.delete(block))
    } else {
      if (review !== undefined && review !== savedReview) {
        const reviewed = review
        writeState(saver.review(reviewed), () => {
          savedReview = reviewed
        })
      }
      if (ticks !== savedTicks) {
        const ticked = ticks
        writeState(saver.ticks(savedTicksOf(ticked)), () => {
          savedTicks = ticked
        })
      }
      for (const block of removedSaved)
        writeState(
          Effect.forEach(SAVED_BLOCK_KINDS, (kind) => saver.drop(block, kind), {
            discard: true,
          }),
          () => {
            removedSaved.delete(block)
            const back = slots.find((slot) => slot.id === block)
            if (back !== undefined) record.blocks.delete(back.index)
          },
        )
      let marks = writes.length
      for (const slot of slots) {
        if (blockIndices.get(slot.id) !== slot.index) continue
        const last = record.blocks.get(slot.index) ?? NOTHING_SAVED
        const now = savedNow(slot)
        const mark = (part: Partial<SavedBlock>) => () => {
          record.blocks.set(slot.index, {
            ...(record.blocks.get(slot.index) ?? NOTHING_SAVED),
            ...part,
          })
        }
        const files = fileHashes.get(slot.id) ?? {}
        const { form, confirmations, submitted, submittedBy: by } = now
        const { run: state, wrote, written, agentChange } = now
        if (form !== undefined && form !== last.form)
          writeState(
            saver.put(slot.id, { kind: "values", payload: savedValuesOf(form) }, files),
            mark({ form, confirmations }),
          )
        if (submitted !== undefined && (submitted !== last.submitted || by !== last.submittedBy))
          writeState(
            submitted === "submitted"
              ? saver.put(slot.id, submittedBy(by), files)
              : submitted === "reset"
                ? saver.put(slot.id, RESET_AFTER_SUBMIT, files)
                : saver.drop(slot.id, "run"),
            mark({ submitted, submittedBy: by }),
          )
        const run = runAt(slot.index)
        if (slot.node.class === "task" && (state !== last.run || wrote !== last.wrote))
          writeState(
            run !== undefined
              ? saver.put(slot.id, { kind: "run", payload: savedRunOf(run) }, files)
              : wrote !== undefined
                ? saver.put(slot.id, { kind: "run", payload: savedResetOf(wrote) }, files)
                : saver.drop(slot.id, "run"),
            mark({ run: state, wrote }),
          )
        if (
          written !== undefined &&
          agentChange !== undefined &&
          (written !== last.written || agentChange !== last.agentChange)
        ) {
          // A restored run of any task has a seed, and only one that renders reads it.
          const rendersNone = Option.isSome(slot.runnable) && !declaresRender(slot.node)
          const owned = savedWrittenOf(rendersNone ? null : written, agentChange)
          writeState(
            owned === undefined
              ? saver.drop(slot.id, "owned")
              : saver.put(slot.id, { kind: "owned", payload: owned }, files),
            mark({ written, agentChange }),
          )
          // Before any value, so a crash between two writes saves no agent's value unmarked.
          if (agentChange) writes.splice(marks++, 0, ...writes.splice(-1))
        }
        const { entered, markedDone } = now
        if (entered !== last.entered)
          writeState(
            entered === undefined
              ? saver.drop(slot.id, "entered")
              : saver.put(slot.id, { kind: "entered", payload: savedEnteredOf(entered) }, files),
            mark({ entered }),
          )
        if (markedDone !== (last.markedDone ?? false))
          writeState(
            markedDone
              ? saver.put(slot.id, { kind: "markedDone", payload: {} }, files)
              : saver.drop(slot.id, "markedDone"),
            mark({ markedDone }),
          )
        const credential = credentialSlotAt.get(slot.index)
        const { credential: login, env, kept, signingOut, actedAt } = now
        if (
          credential !== undefined &&
          (login !== last.credential ||
            env !== last.env ||
            kept !== last.kept ||
            signingOut !== last.signingOut)
        ) {
          // While a sign-out is under way, a crash or a close must open the session signed out.
          const loginWrite = signingOut
            ? saver.drop(slot.id, "credential")
            : credentialWrite(credential, login, env, files)
          const marked = mark({ credential: login, env, kept, signingOut, actedAt })
          if (loginWrite === undefined) marked()
          else writeState(loginWrite, marked)
        }
      }
      const overview = overviewToSave()
      if (!sameOverview(overview, savedOverview))
        writeState(saver.overview(overview), () => {
          savedOverview = overview
        })
    }
    return runbookChanged.pipe(
      Effect.andThen(saver.saveRow),
      Effect.matchEffect({
        onFailure: noteRefusal,
        onSuccess: () => Effect.all(writes, { discard: true }),
      }),
      Effect.andThen(
        Effect.suspend(() => {
          if (!locked && saver.locked()) return savePass
          refusalsWarned = problems
          if (saver.locked()) return sayNotSaved(UNENCRYPTED_NOT_SAVED)
          return sayNotSaved(lastRefusal === undefined ? undefined : notSavedOf(lastRefusal))
        }),
      ),
    )
  })
  const persist: Effect.Effect<void> = Effect.uninterruptible(saving.withPermit(savePass))

  const sayNotSaved = (next: NotSaved | undefined): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (closing() || next?.message === notSaved?.message) return Effect.void
      notSaved = next
      return updateRunning((emit) =>
        emit({ _tag: "NotSavedChanged", ...(next === undefined ? {} : { notSaved: next }) }),
      )
    })

  const byId = (block: BlockId): Effect.Effect<Slot, UnknownBlock> => {
    const slot = slots.find((candidate) => candidate.id === block)
    return slot === undefined
      ? Effect.fail(new UnknownBlock({ session: id, block }))
      : Effect.succeed(slot)
  }

  let slotAt = new Map(slots.map((slot) => [slot.index, slot]))
  const deciding = new Set<number>()
  const reading = new Set<number>()
  let readSoFar: ReadSoFar | undefined

  let currentPass: Pass | undefined
  let world: "now" | "trusted" | Press = "now"

  const inOnePass = <A>(work: (pass: Pass) => A): A => {
    if (currentPass !== undefined) return work(currentPass)
    const pass: Pass = {
      statuses: new Map(),
      holds: new Map(),
      outputs: new Map(),
      published: new Map(),
      running: undefined,
    }
    currentPass = pass
    try {
      return work(pass)
    } finally {
      currentPass = undefined
    }
  }

  const readingAs = <A>(as: "now" | "trusted" | Press, work: () => A, forms = NONE_SUPPOSED): A => {
    const heldWorld = world
    const heldSupposed = supposed
    const held = currentPass
    const heldRead = readSoFar
    currentPass = undefined
    readSoFar = undefined
    world = as
    supposed = forms
    try {
      return inOnePass(work)
    } finally {
      world = heldWorld
      supposed = heldSupposed
      currentPass = held
      readSoFar = heldRead
    }
  }

  const isDone = (index: number): boolean => {
    const slot = slotAt.get(index)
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

  const readFormAt = (index: number): Form | undefined => {
    if (typeof world === "object") return world.forms.get(index)?.read
    return readsLive(index) ? formNowAt(index) : formHeld(index)?.start
  }

  const signInFormAt = (index: number): Form | undefined => {
    if (typeof world === "object") return world.forms.get(index)?.signIn
    const submit = formHeld(index)?.submit
    return instructionMode ||
      options.formValues === "live" ||
      submit === undefined ||
      submit.state === "never"
      ? readFormAt(index)
      : submit.last
  }

  const formReaderOf = (kind: BlockNode["class"]): ((index: number) => Form | undefined) =>
    kind === "credential" ? signInFormAt : readFormAt

  const submittedOrLive = (index: number): boolean => {
    const node = slotAt.get(index)?.node
    return (
      options.formValues === "live" ||
      node?.class !== "form" ||
      node.nestedIn !== undefined ||
      submitStateOf(index) !== "never"
    )
  }

  const readsLive = (index: number): boolean => instructionMode || submittedOrLive(index)

  const unsubmittedFor = (
    slot: Slot,
    origin: Origin,
  ): Extract<Refusal, { readonly _tag: "Blocked" }> | undefined => {
    switch (origin) {
      case "person":
        return undefined
      case "agent":
        break
    }
    const form = slot.reads.find(({ index }) => !submittedOrLive(index))
    return form === undefined
      ? undefined
      : { _tag: "Blocked", by: [{ _tag: "WaitingFor", block: form.id, capability: "values" }] }
  }

  const isSatisfied = (
    { target, blocker, outputsOnly }: Wait,
    formAt: (index: number) => Form | undefined,
  ): boolean => {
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

  const holdsOf = (slot: Slot): ReadonlyArray<Hold> =>
    inOnePass(({ holds }) => {
      const known = holds.get(slot.index)
      if (known !== undefined) return known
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

  const inputsHeld = (slot: Slot): ReadonlyArray<string> => [
    ...new Set([
      ...slot.node.inputs.flatMap(({ path, filledIn }) => (filledIn === true ? [] : [path])),
      ...holdsOf(slot).flatMap(({ reference, decides }) =>
        reference._tag === "Input" && !decides ? [reference.path.join(".")] : [],
      ),
    ]),
  ]

  const emptyInputsOf = (slot: Slot): ReadonlyArray<Blocker> =>
    slot.node.class === "form"
      ? []
      : emptyInputsIn(
          lookupOrder(slot.node, slot, slot.reads),
          inputsHeld(slot),
          formReaderOf(slot.node.class),
        )

  const formsLastFirst = (
    reads: ReadonlyArray<{ readonly index: number; readonly id: BlockId }>,
    formAt: (index: number) => Form | undefined,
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
    formAt: (index: number) => Form | undefined,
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
    formAt: (index: number) => Form | undefined,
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

  const runningNow = (): ReadonlyArray<Run> =>
    inOnePass(
      (pass) =>
        (pass.running ??= Array.from(records.values())
          .flatMap(({ run }) => (run?.state._tag === "Running" ? [run] : []))
          .sort((a, b) => a.slot.index - b.slot.index)),
    )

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

  const waitsOnlyForFields = (slot: Slot, { target, blocker }: Wait): boolean => {
    const form = formNowAt(slot.index)
    const read = slot.readsOutputs.find(({ index }) => index === target)
    if (slot.node.class !== "form" || blocker.capability !== "run") return false
    if (form === undefined || read === undefined) return false
    const byFields = fieldOutputsOf(form).get(blocker.block)
    return (
      byFields !== undefined &&
      Array.from(read.keys).every((key) => byFields.has(key)) &&
      !optionsWaitFor(form, formSourcesOf(slot.index)).has(blocker.block)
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
      ...(trust._tag === "Trusted" || world === "trusted" ? [] : [{ _tag: "Untrusted" as const }]),
      ...waiting,
      ...emptyInputsOf(slot),
      ...(slot.node.class === "form" ? [] : [...prefillHeld(slot), ...heldByOwnTyped(slot)]),
      ...targetBlockersOf(slot),
      ...exclusiveOf(slot),
    ]
    return Arr.dedupeWith(listed, sameBlocker)
  }

  const rolesOfCredential = (
    credential: ConfiguredCredential,
    sources: FillSources = fillSourcesOf(credential.node, signInFormAt),
  ): ReadonlyArray<RoleRead> => {
    const { reach } = credential.block
    if (reach === undefined) return []
    return reach.roles(credential.node.props).map((role) => ({
      role,
      id: roleIdOf(role, sources, reach.idProblem),
    }))
  }

  const rolesNeededBy = (
    slot: Slot,
  ): ReadonlyArray<{
    readonly signIn: ConfiguredCredential
    readonly wanted: ReadonlyArray<string>
  }> => {
    const { node } = slot
    if (node._tag === "Misconfigured" || node.class !== "task") return []
    return (node.shared.envFrom ?? []).flatMap(({ id: block, needs }) => {
      const target = slots.find((candidate) => candidate.id === block)
      const signIn = target === undefined ? undefined : credentialSlotAt.get(target.index)
      return signIn === undefined || needs === undefined ? [] : [{ signIn, wanted: needs.names }]
    })
  }

  const ignoresTargetsOf = (state: {
    readonly identity: { readonly kind: IdentityKind }
  }): boolean =>
    options.machineLoginTargets === "ignore" && machineLogin(state.identity.kind) !== undefined

  const targetBlockersOf = (slot: Slot): ReadonlyArray<Blocker> =>
    rolesNeededBy(slot).flatMap(({ signIn, wanted }) => unreachedIn(slot, signIn, wanted))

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
      const unreachable = {
        _tag: "TargetUnreachable" as const,
        block: signIn.id,
        role: read.role.role,
      }
      switch (read.id._tag) {
        case "NotNeeded":
          return []
        case "Invalid":
          return [unreachable]
        case "Pending": {
          const waiting = read.id.blocks.flatMap((block): ReadonlyArray<Blocker> => {
            const target = slots.find((candidate) => candidate.id === block)
            return target === undefined || isDone(target.index)
              ? []
              : [{ _tag: "WaitingFor", block, capability: "run" }]
          })
          const forms = slotAt.get(signIn.index)?.reads ?? []
          const held = waitingInputsIn(forms, read.id.waited ?? [], signInFormAt)
          const empty = emptyInputsIn(forms, read.id.inputs, signInFormAt)
          if (waiting.length > 0 || held.length > 0 || empty.length > 0)
            return [...waiting, ...held, ...empty]
          return renderingRead(slot).length > 0 ? [] : [unreachable]
        }
        case "Own":
        case "Known": {
          if (ignoresTargetsOf(state)) return []
          const row = (state.reach ?? []).find(({ role }) => roleKey(role) === roleKey(name))
          return row !== undefined && holdsRun(row.status) ? [unreachable] : []
        }
      }
    })
  }

  const targetChecks = (
    block: BlockId,
  ): ReadonlyArray<{ readonly signIn: BlockId; readonly check: Effect.Effect<void> }> => {
    const slot = slots.find((candidate) => candidate.id === block)
    if (slot === undefined) return []
    if (notReady(slot) !== undefined || statusOf(slot)?._tag === "Running") return []
    return rolesNeededBy(slot).flatMap(({ signIn, wanted }) => {
      const state = credentials.stateOf(signIn.index)
      const check =
        state?._tag === "Ready" && ignoresTargetsOf(state)
          ? undefined
          : credentials.recheck(signIn.index, wanted)
      return check === undefined ? [] : [{ signIn: signIn.id, check }]
    })
  }

  const isStopped = (wait: WaitingRun): boolean => Deferred.isDoneUnsafe(wait.stopped)

  const isLive = (wait: WaitingRun): boolean =>
    !isStopped(wait) &&
    !wait.second &&
    (wait.approval === undefined ||
      wait.approved ||
      approvalOf(wait.block)?.approval.approval === wait.approval)

  const liveWaits = (block: BlockId): ReadonlyArray<WaitingRun> =>
    Array.from(waitingRuns).filter((wait) => wait.block === block && isLive(wait))

  const personsWait = (block: BlockId): WaitingRun | undefined =>
    liveWaits(block).find(({ origin }) => origin === "person")

  const checkingWaits = (block: BlockId): ReadonlyArray<WaitingRun> =>
    liveWaits(block).filter(({ checking }) => checking !== undefined)

  const checkingSignIns = (block: BlockId): Arr.NonEmptyReadonlyArray<BlockId> | undefined => {
    const [first, ...rest] = new Set(checkingWaits(block).flatMap(({ checking }) => checking ?? []))
    return first === undefined ? undefined : [first, ...rest]
  }

  const isSecondRun = (wait: WaitingRun): boolean => {
    wait.second ||=
      wait.approval === undefined &&
      checkingWaits(wait.block).some((other) => other !== wait && other.startsItself)
    return wait.second
  }

  const oneChecked = (wait: WaitingRun, signIn: BlockId): Effect.Effect<void> =>
    Effect.suspend(() => {
      const [first, ...rest] = wait.checking?.filter((other) => other !== signIn) ?? []
      if (first === undefined || !waitingRuns.has(wait)) return Effect.void
      wait.checking = [first, ...rest]
      return update(() => undefined)
    })

  // The checks run in the session's scope, so neither a stop nor an interrupted request
  // interrupts one: a provider interrupted in `reach` is retired.
  const beginCheck = (wait: WaitingRun): Effect.Effect<Effect.Effect<void> | undefined> =>
    Effect.gen(function* () {
      if (closing() || isStopped(wait) || isSecondRun(wait)) return undefined
      const checks = targetChecks(wait.block)
      if (!Arr.isReadonlyArrayNonEmpty(checks)) return undefined
      wait.checking = Arr.map(checks, ({ signIn }) => signIn)
      yield* update(() => undefined)
      const checked = yield* Effect.forkIn(
        Effect.forEach(
          checks,
          ({ signIn, check }) => Effect.andThen(check, oneChecked(wait, signIn)),
          { concurrency: "unbounded", discard: true },
        ),
        scope,
      )
      return Effect.asVoid(
        Effect.raceFirst(
          Effect.flatMap(Fiber.await(checked), (exit) =>
            Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
              ? Effect.failCause(exit.cause)
              : Effect.void,
          ),
          Deferred.await(wait.stopped),
        ),
      )
    })

  const isLost = ({ form, submit }: Followed): boolean => {
    if (submit === undefined) return true
    if (!Deferred.isDoneUnsafe(submit.ended)) return false
    return !submit.wentThrough || submitStateOf(blockIndices.get(form) ?? -1) !== "submitted"
  }

  const lostRefusal = ({ follows }: WaitingRun): Refusal | undefined => {
    const forms = new Set(follows.filter(isLost).map(({ form }) => form))
    const by = Array.from(forms, (block): Blocker => ({
      _tag: "WaitingFor",
      block,
      capability: "values",
    }))
    return Arr.isReadonlyArrayNonEmpty(by) ? { _tag: "Blocked", by } : undefined
  }

  const beginWait = (wait: WaitingRun): Effect.Effect<Effect.Effect<void> | undefined> =>
    Effect.suspend(() => {
      if (lostRefusal(wait) !== undefined) return Effect.succeed(undefined)
      const ahead = wait.follows.flatMap(({ submit }) =>
        submit === undefined || Deferred.isDoneUnsafe(submit.ended) ? [] : [submit.ended],
      )
      if (isSecondRun(wait) || (ahead.length === 0 && wait.renderRefusal === undefined))
        return beginCheck(wait)
      const rendered = Effect.forEach(ahead, (ended) => Deferred.await(ended), {
        discard: true,
      }).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            wait.behindSubmit = false
            return lostRefusal(wait) === undefined
              ? rendersEnd(() => readsRendering(wait))
              : Effect.void
          }),
        ),
      )
      const afterRenders = Effect.suspend(() =>
        isStopped(wait) || lostRefusal(wait) !== undefined || targetChecks(wait.block).length === 0
          ? Effect.void
          : Effect.flatMap(lock.withPermit(beginCheck(wait)), (check) => check ?? Effect.void),
      )
      return Effect.succeed(
        Effect.raceFirst(rendered, Deferred.await(wait.stopped)).pipe(Effect.andThen(afterRenders)),
      )
    })

  const release = (wait: WaitingRun): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (wait.submit !== undefined) Deferred.doneUnsafe(wait.submit.ended, Effect.void)
      return waitingRuns.delete(wait) &&
        (wait.renderRefusal !== undefined ||
          wait.checking !== undefined ||
          wait.follows.length > 0) &&
        !closing()
        ? update(() => undefined)
        : Effect.void
    })

  const formsReadThrough = (slot: Slot): ReadonlySet<BlockId> => {
    const conditions = [slot.index, ...(enclosing.get(slot.index) ?? [])].flatMap((index) => {
      const node = document.blocks[index]
      const named = node === undefined ? undefined : conditionOf(node)?.block
      const at = named === undefined ? undefined : blockIndices.get(named)
      return at === undefined ? [] : [at]
    })
    const reached = new Set([slot.index, ...conditions])
    for (const index of reached) {
      if (index !== slot.index && document.blocks[index]?.class === "task") continue
      const from = slotAt.get(index)
      if (from !== undefined) {
        const { places, sources } = walkReads(from)
        for (const read of [...places, ...sources]) reached.add(read)
      }
      for (const edge of document.edges) if (edge.from === index) reached.add(edge.to)
    }
    return new Set(
      Array.from(reached).flatMap((index) => {
        const block = document.blocks[index]?.id
        return block === undefined ? [] : [block]
      }),
    )
  }

  const supposedSubmitted = (submits: ReadonlyArray<WaitingRun>): ReadonlyMap<number, BlockForm> =>
    new Map(
      submits.flatMap(({ block, origin, values }) => {
        const index = blockIndices.get(block) ?? -1
        const held = records.get(index)?.form
        return held === undefined || values === undefined || values.documents !== documentsTaken
          ? []
          : [
              [
                index,
                { ...held, submit: { state: "submitted", last: values.entries, by: origin } },
              ] as const,
            ]
      }),
    )

  const followedBy = (slot: Slot, named: Follows) => {
    const waiting = Array.from(waitingRuns).filter(
      (wait) => wait.submit !== undefined && wait.block !== slot.id && isLive(wait),
    )
    if (waiting.length === 0 && named.length === 0) return { follows: [], forms: NONE_SUPPOSED }
    const read = readingAs("trusted", () => formsReadThrough(slot), supposedSubmitted(waiting))
    const last = new Map(waiting.map(({ block, submit }) => [block, submit]))
    const follows: ReadonlyArray<Followed> = [
      ...Array.from(last, ([form, submit]) => ({ form, submit })),
      ...named.map(({ form, submit: name }) => {
        const submit = namedSubmits.get(name)
        return { form, submit: submit?.form === form ? submit : undefined }
      }),
    ].filter(({ form }) => form !== slot.id && read.has(form))
    return {
      follows,
      forms: supposedSubmitted(
        waiting.filter((wait) => follows.some(({ submit }) => submit === wait.submit)),
      ),
    }
  }

  const pressedSubmit = (form: BlockId, name: SubmitName | undefined): PressedSubmit => {
    const submit = { form, ended: Deferred.makeUnsafe<void>(), wentThrough: false }
    if (name === undefined) return submit
    namedSubmits.delete(name)
    namedSubmits.set(name, submit)
    for (const oldest of namedSubmits.keys()) {
      if (namedSubmits.size <= LIMITS.maxNamedSubmits) break
      namedSubmits.delete(oldest)
    }
    return submit
  }

  const submitPressOf = (slot: Slot): SubmitPress | undefined => {
    const entries = formNowAt(slot.index)
    return entries === undefined
      ? undefined
      : {
          ...pressOf(slot),
          entries,
          rendering: renderingFieldsOf(entries, formSourcesOf(slot.index)),
        }
  }

  const waitingRun = (
    slot: Slot,
    origin: Origin,
    startsItself: boolean,
    order: RequestOrder,
    approval?: ApprovalId,
  ): Effect.Effect<WaitingRun, never, Scope.Scope> =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const { follows, forms } = followedBy(slot, order.follows ?? [])
        const press = () => {
          const late = stillRendering(slot)
          return {
            asked:
              slot.node.class === "task" && Option.isSome(slot.runnable)
                ? runPressOf(slot, slot.runnable.value)
                : undefined,
            values: slot.node.class === "form" ? submitPressOf(slot) : undefined,
            renderRefusal: late === undefined ? undefined : (notReady(slot) ?? late),
          }
        }
        const wait: WaitingRun = {
          ...(forms.size === 0 ? press() : readingAs("trusted", press, forms)),
          submit: slot.node.class === "form" ? pressedSubmit(slot.id, order.submit) : undefined,
          follows,
          behindSubmit: follows.some(
            ({ submit }) => submit !== undefined && !Deferred.isDoneUnsafe(submit.ended),
          ),
          block: slot.id,
          origin,
          startsItself,
          approval,
          approved: false,
          stopped: Deferred.makeUnsafe<StopAsked["action"]>(),
          checking: undefined,
          second: false,
        }
        waitingRuns.add(wait)
        return wait
      }),
      (wait) =>
        Effect.suspend(() =>
          waitingRuns.has(wait) ? lock.withPermit(release(wait)) : Effect.void,
        ),
    )

  const stoppedRun = (wait: WaitingRun) =>
    isStopped(wait)
      ? Effect.map(Deferred.await(wait.stopped), (action) => {
          const reason: Refusal =
            wait.checking === undefined && wait.renderRefusal !== undefined && !wait.behindSubmit
              ? wait.renderRefusal
              : { _tag: "Stopped", action }
          return { _tag: "Refused", reason } as const
        })
      : Effect.succeed(undefined)

  const stopWaiting = (
    slot: Slot,
    action: StopAsked["action"],
    only?: Origin,
  ): Effect.Effect<boolean> =>
    Effect.suspend(() => {
      const found = Array.from(waitingRuns).filter(
        (wait) =>
          wait.block === slot.id && isLive(wait) && (only === undefined || wait.origin === only),
      )
      for (const { stopped } of found) Deferred.doneUnsafe(stopped, Effect.succeed(action))
      return found.some(({ checking }) => checking !== undefined)
        ? Effect.as(
            update(() => undefined),
            true,
          )
        : Effect.succeed(found.length > 0)
    })

  const notReady = (
    slot: Slot,
  ): Extract<BlockStatus, { readonly _tag: "Blocked" | "NeedsInput" }> | undefined => {
    const by = blockersOf(slot)
    if (Arr.isReadonlyArrayNonEmpty(by)) return { _tag: "Blocked", by }
    const fields = needsInput(slot.index)
    return fields.length > 0 ? { _tag: "NeedsInput", fields } : undefined
  }

  const heldByOwnTyped = (slot: Slot): ReadonlyArray<Blocker> => {
    const form = formNowAt(slot.index)
    return form === undefined
      ? []
      : typedWaits(form, formSourcesOf(slot.index)).map((block) => ({
          _tag: "WaitingFor",
          block,
          capability: "run",
        }))
  }

  const prefillHeld = (slot: Slot): ReadonlyArray<Blocker> => {
    if (!reachingPrefill.has(slot.index)) return []
    const waitedFor = (blocks: ReadonlyArray<BlockId>) =>
      blocks.map((block): Blocker => ({ _tag: "WaitingFor", block, capability: "run" }))
    const formAt = formReaderOf(slot.node.class)
    const read = slot.reads.flatMap(({ index }) => {
      const form = reachingPrefill.has(index) ? formAt(index) : undefined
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

  const repositoryRunOf = (slot: Slot): Run | undefined => {
    const wait = slot.waits.find(({ blocker }) => blocker.capability === "repository")
    return wait === undefined ? undefined : runAt(wait.target)
  }

  const repositoryFor = (slot: Slot): Option.Option<RepositoryRef> => {
    const state = repositoryRunOf(slot)?.state
    return state?._tag === "Done" ? state.repository : Option.none()
  }

  const valueSourcesOf = (node: BlockNode): ReadonlyArray<number> =>
    valueSources(node, node.index, (named) => blockIndices.get(named)).filter(
      (index) => index !== undefined,
    )

  const inheritsAt = (index: number): boolean => {
    const node = document.blocks[index]
    return node !== undefined && inheritsFields(node)
  }

  const formSourcesOf = (
    index: number,
    formAt: (index: number) => Form | undefined = readFormAt,
  ): FormSources => {
    const node = document.blocks[index]
    return {
      inherits: inheritsAt(index),
      field: (name) => {
        if (node === undefined || reading.has(index)) return undefined
        return readingFrom(index, formAt, (read) => {
          for (const { index: at } of [...inputsReadBy(node, blockIndices)].reverse()) {
            const linked = read.values(at)?.get(name)
            if (linked !== undefined) return linked
          }
          return undefined
        })
      },
      output: (block, key) => {
        if (reading.has(index)) return "notRun"
        const slot = slots.find((candidate) => candidate.id === block)
        return readingFrom(index, formAt, (read) => {
          const outputs = slot === undefined ? undefined : read.outputs(slot)
          return outputs === undefined ? "notRun" : outputs.get(key)
        })
      },
      render: renderOfValue(index),
      fromEarlierRun: (block) => {
        const slot = slots.find((candidate) => candidate.id === block)
        return slot !== undefined && earlierRunOf(slot)
      },
      suggestedBy: (provider) =>
        node === undefined ? undefined : signInFor(document.blocks, node.shared, provider)?.id,
      sensitive: (named) => {
        if (node === undefined) return false
        if (named._tag === "Output") {
          const slot = slots.find((candidate) => candidate.id === named.block)
          return slot !== undefined && declaresSensitive(slot, named.key)
        }
        for (const { index: at } of [...inputsReadBy(node, blockIndices)].reverse()) {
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
  ): A => {
    const outermost = readSoFar === undefined
    const soFar: ReadSoFar = readSoFar ?? { values: new Map(), outputs: new Map() }
    readSoFar = soFar
    const { values, outputs } = soFar
    reading.add(index)
    try {
      return work({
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
      })
    } finally {
      reading.delete(index)
      if (outermost) readSoFar = undefined
    }
  }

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
        const value = filledRead(
          decidedRead(
            valueAt(reveal(held), keys),
            pending.has(name!) ? "notDone" : "done",
            decides,
          ),
          "",
        )
        if (value === undefined || value === NOT_DONE) return value
        return held.sensitive ? Redacted.make(value) : value
      },
      output: (block, key, decides) => {
        const slot = slots.find((candidate) => candidate.id === block)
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

  const outputsAsRead = (
    slot: Slot,
    formAt: (index: number) => Form | undefined,
  ): FormOutputs | undefined => {
    const given = outputsPublished(slot)
    if (given === undefined || slot.node.class !== "form") return given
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

  const showingOf = (
    node: BlockNode,
  ):
    | {
        readonly node: ConfiguredNode
        readonly written: Schema.Json
        readonly showing: EncodedProps
      }
    | undefined => {
    if (node._tag === "Misconfigured") return undefined
    const sent = documentView.blocks[node.index]
    if (sent?._tag !== "Configured" || sent.props === undefined) return undefined
    const { block } = node
    const names = shownPropsOf(block)
    if (block.class === "display") {
      const asWritten = templatedProps(block, "boilerplate")
      const showing = Object.fromEntries(
        Object.entries(propsIn(sent.props)).filter(([name]) => !asWritten.includes(name)),
      )
      return { node, written: sent.props, showing }
    }
    const showing = pickedProps(sent.props, names)
    return jsonHoldsReference(showing) ? { node, written: sent.props, showing } : undefined
  }

  const filledProps = (
    { node: { block, props }, written, showing }: NonNullable<ReturnType<typeof showingOf>>,
    sources: FillSources,
  ): Result.Result<Schema.Json, unknown> => {
    if (block.class === "display")
      return Result.flatMap(
        fillProps(block.props, props, sources, templatedProps(block, "boilerplate")),
        ({ value }) => sentProps(block, value),
      )
    const schema = viewPropsSchema(block)
    if (schema === undefined) return Result.fail("no struct to pick its shown props from")
    const filled = Object.fromEntries(
      Object.entries(showing).map(([name, value]) => [name, fillJson(value, sources).value]),
    )
    return Result.map(Schema.decodeUnknownResult(schema)(filled), () => ({
      ...propsIn(written),
      ...filled,
    }))
  }

  const shownOf = (node: BlockNode): ShownView | undefined => {
    const { title, description } = node.shared
    const shows = showingOf(node)
    const values = viewValuesFor(node)
    const hidden = mayHide(node) ? hiddenAt(node.index) : undefined
    const viewData = records.get(node.index)?.viewData?.shown
    const nextRun = nextRunOf(node)
    const nextFiles = records.get(node.index)?.nextFiles?.shown
    const mayShowFiles = nextFiles !== undefined || rendersOutput(node)
    const reads =
      (title !== undefined && holdsReference(title)) ||
      (description !== undefined && holdsReference(description)) ||
      (shows !== undefined && jsonHoldsReference(shows.showing))
    if (!reads)
      return values === undefined &&
        hidden === undefined &&
        viewData === undefined &&
        nextRun === undefined &&
        !mayShowFiles
        ? undefined
        : {
            index: node.index,
            ...(values === undefined ? {} : { values }),
            ...(hidden === true ? { hidden } : {}),
            ...(viewData === undefined ? {} : { viewData }),
            ...(nextRun === undefined ? {} : { nextRun }),
            ...(nextFiles === undefined ? {} : { nextFiles }),
          }
    const sources = fillSourcesOf(node)
    const kept = recordAt(node.index).markdownFilled
    const descriptionTree = descriptionTreeOf(
      node,
      description,
      (text) => fillMarkdown(text, sources, kept).value,
    )
    const filled = shows === undefined ? undefined : filledProps(shows, sources)
    const shownProps =
      shows === undefined || filled === undefined
        ? undefined
        : Result.getOrElse(filled, () => shows.written)
    const markdown =
      shows === undefined || filled === undefined
        ? undefined
        : markdownOf(
            ownerOf(shows.node),
            shows.node.block,
            shows.written,
            shows.node.props,
            Result.isSuccess(filled)
              ? (text) => fillMarkdown(text, sources, kept).value
              : blockMarkdownTree,
          )
    return {
      index: node.index,
      ...(title === undefined ? {} : { title: fill(title, sources).value }),
      ...(description === undefined ? {} : { description: fill(description, sources).value }),
      ...(descriptionTree === undefined ? {} : { descriptionTree }),
      ...(shownProps === undefined ? {} : { props: shownProps }),
      ...(markdown === undefined ? {} : { markdown }),
      ...(values === undefined ? {} : { values }),
      ...(hidden === true ? { hidden } : {}),
      ...(viewData === undefined ? {} : { viewData }),
      ...(nextRun === undefined ? {} : { nextRun }),
      ...(nextFiles === undefined ? {} : { nextFiles }),
    }
  }

  const mayHide = (node: BlockNode): boolean =>
    conditionOf(node) !== undefined || enclosing.has(node.index)

  const conditionOf = (node: BlockNode) =>
    node._tag === "Misconfigured" ? undefined : node.showWhen

  const conditionReads: ConditionReads = {
    status: ({ block }) => {
      const target = slotAt.get(blockIndices.get(block) ?? -1)
      return target === undefined ? undefined : statusOf(target)
    },
    output: ({ block, key }) => {
      const target = slotAt.get(blockIndices.get(block) ?? -1)
      if (target === undefined) return undefined
      const value = outputsAsRead(target, readFormAt)?.get(key)
      return value === "rendering" ? undefined : value?.value
    },
  }

  const conditionMetAt = (index: number): boolean => {
    const node = document.blocks[index]
    const condition = node === undefined ? undefined : conditionOf(node)
    return condition === undefined || conditionHolds(condition, conditionReads)
  }

  const runsTaskAt = (index: number): boolean => {
    const slot = slotAt.get(index)
    return slot?.node.class === "task" && statusOf(slot)?._tag === "Running"
  }

  const showsByOwn = (index: number): boolean => runsTaskAt(index) || conditionMetAt(index)

  const hiddenAt = (index: number): boolean =>
    !showsByOwn(index) || (enclosing.get(index) ?? []).some((outer) => !showsByOwn(outer))

  const hiddenByAt = (index: number): string | undefined => {
    const outer = (enclosing.get(index) ?? []).find((each) => !showsByOwn(each))
    const node = document.blocks[outer ?? index]
    const condition = node === undefined ? undefined : conditionOf(node)
    return node === undefined || condition === undefined
      ? undefined
      : describeHidden(condition, conditionReads, outer === undefined ? undefined : blockName(node))
  }

  const viewValuesFor = (node: BlockNode): Record<string, FieldValue> | undefined => {
    if (node._tag === "Misconfigured") return undefined
    const { block } = node
    if (block.class !== "display" && block.class !== "form") return undefined
    if (block.viewValues?.(node.props) !== true) return undefined
    const read = inputsReadBy(node, blockIndices)
    if (read.length === 0) return undefined
    const values = new Map<string, FieldValue>()
    for (const { index } of read)
      for (const [name, held] of viewValuesOf(readFormAt(index) ?? [], formSourcesOf(index)))
        values.set(
          name,
          held.sensitive ? maskOutput(Redacted.make(templateText(reveal(held)))) : held.value,
        )
    return Object.fromEntries(values)
  }

  const logFields = (
    slot: Slot,
    fields: ReadonlyArray<FieldView>,
    emit: (event: EngineEvent) => void,
  ) => {
    recordAt(slot.index).fieldsLogged = fields
    emit({ _tag: "FieldsChanged", block: slot.id, fields })
  }

  const linkedFieldChanges = (): ReadonlyArray<EngineEvent> =>
    slots.flatMap((slot): ReadonlyArray<EngineEvent> => {
      const form = formNowAt(slot.index)
      const sources = formSourcesOf(slot.index)
      if (form === undefined || !readsOthers(form, sources)) return []
      const fields = fieldViews(form, sources)
      const blockRecord = recordAt(slot.index)
      const before = blockRecord.fieldsLogged
      if (before !== undefined && sameFields(before, fields)) return []
      blockRecord.fieldsLogged = fields
      return [{ _tag: "FieldsChanged", block: slot.id, fields }]
    })

  const movedPlaces = new Set<number>()
  const movePlace = (at: number) => {
    currentPass?.outputs.clear()
    movedPlaces.add(at)
    moves += 1
    for (const { fieldRenders } of records.values()) giveTimeAgain(fieldRenders)
  }

  const valuesSentTo = new Set<number>()

  const movedBy = (event: EngineEvent) => {
    if (event._tag !== "OutputsPublished" && event._tag !== "OutputsWithdrawn") return
    const at = blockIndices.get(event.block)
    if (at !== undefined) movePlace(at)
  }

  const readsAny = (index: number, places: Iterable<number>): boolean => {
    const read = readPlacesOf(index)
    return Array.from(places).some((place) => read.has(place))
  }

  const readPlacesOf = (index: number): ReadonlySet<number> => {
    const known = records.get(index)?.readPlaces
    if (known !== undefined) return known
    const read = new Set([index])
    const follow = [index]
    for (let at = follow.pop(); at !== undefined; at = follow.pop()) {
      const node = document.blocks[at]
      if (node === undefined || (at !== index && node.class !== "form")) continue
      const next = [
        ...inputsReadBy(node, blockIndices).map((from) => from.index),
        ...(slotAt.get(at)?.readsOutputs ?? []).map((from) => from.index),
      ]
      for (const place of next)
        if (!read.has(place)) {
          read.add(place)
          follow.push(place)
        }
    }
    recordAt(index).readPlaces = read
    return read
  }

  const scriptsOf = (slot: Slot): NextRunScripts | undefined => {
    const blockRecord = recordAt(slot.index)
    if (blockRecord.nextRunScripts === undefined) {
      const [first, ...rest] = Option.isSome(slot.runnable)
        ? nextRunScriptsOf(slot.runnable.value.node, texts.get(slot.index) ?? NO_FILES)
        : []
      blockRecord.nextRunScripts = { scripts: first === undefined ? undefined : [first, ...rest] }
    }
    return blockRecord.nextRunScripts.scripts
  }

  const declaredOutputsOf = (target: Slot) =>
    Option.isSome(target.runnable)
      ? target.runnable.value.outputs
      : (credentialSlotAt.get(target.index)?.outputs ?? {})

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
    const target = slotAt.get(blockIndices.get(block) ?? -1)
    if (target === undefined) return { _tag: "Missing", sensitive: false }
    const given = outputsPublished(target)
    const held = given?.get(key)
    const sensitive = held?.sensitive === true || declaresSensitive(target, key)
    if (
      given === undefined ||
      (held === undefined && outputsInPass(target)?.get(key) === "rendering")
    )
      return { _tag: "Waiting", sensitive }
    const read = decidedRead(held === undefined ? undefined : reveal(held), "done", decides)
    switch (read._tag) {
      case "Value":
        return { _tag: "Value", value: read.value, sensitive }
      case "Empty":
        return { _tag: "Value", value: "", sensitive }
      case "Waiting":
        return { _tag: "Waiting", sensitive }
      case "Missing":
        return { _tag: "Missing", sensitive }
    }
  }

  const enteredOf = (slot: Slot, block: BlockId, key: string): Held<string> | undefined => {
    if (slot.envOutputs.get(block)?.has(key) !== true) return undefined
    const entered = typeof world === "object" ? world.entered : records.get(slot.index)?.entered
    return entered?.get(block)?.get(key)
  }

  const referenceReaderOf = (
    slot: Slot,
    formAt: (index: number) => Form | undefined = readFormAt,
  ): ReadReference => {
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
          : {
              _tag: "Entered",
              value: reveal(entered),
              sensitive: entered.sensitive || output.sensitive || output._tag === "Waiting",
            }
      }
      for (const reader of readersOf()) {
        const got = reader(reference.path, decides)
        if (got !== undefined) return got
      }
      return { _tag: "Missing", sensitive: false }
    }
  }

  const parentField = (slot: Slot, written = ""): Field | undefined => {
    const reference = oneValueOf(written)
    if (reference?._tag !== "Input") return undefined
    const [name] = reference.path
    return [...slot.reads, slot]
      .reverse()
      .flatMap(({ index }) => formNowAt(index) ?? [])
      .find(({ field }) => field.name === name)?.field
  }

  const parentRead = (
    slot: Slot,
    written: string,
  ): Held<string> | { readonly waitsFor: string } => {
    const reference = oneValueOf(written)
    if (reference === undefined) return { waitsFor: written }
    const formAt = (index: number) => (index === slot.index ? formNowAt(index) : readFormAt(index))
    const read = lookupFrom(referenceReaderOf(slot, formAt))(reference, false)
    const text = typeof read === "string" ? "" : templateText(read.value)
    return typeof read === "string" || trimLikeRust(text) === ""
      ? { waitsFor: namedAs(reference) }
      : hold(read.sensitive, text)
  }

  const anySensitive = (slot: Slot, read: ReturnType<typeof referenceReaderOf>): boolean =>
    [...slot.reads, slot].some(({ index }) =>
      (readFormAt(index) ?? []).some(
        ({ field }) => read({ _tag: "Input", path: [field.name] }, false).sensitive,
      ),
    ) ||
    slots.some((target) =>
      [
        ...Object.keys(declaredOutputsOf(target)),
        ...Object.keys(target.formOutputs),
        ...(outputsPublished(target)?.keys() ?? []),
      ].some((key) => read({ _tag: "Output", block: target.id, key }, false).sensitive),
    ) ||
    [...slot.envOutputs].some(([block, keys]) =>
      [...keys].some((key) => read({ _tag: "Output", block, key }, false).sensitive),
    )

  const sensitiveNameRefusal = (
    slot: Slot,
    block: TaskOf<AnyBlock>,
    props: unknown,
    reads: TaskReads,
  ): TaskFailed | undefined => {
    const read = referenceReaderOf(slot)
    const refused = refusedName(
      block.writtenNames?.(props, reads.files) ?? Result.succeed([]),
      (named) =>
        read(named._tag === "Input" ? { _tag: "Input", path: [named.name] } : named, false)
          .sensitive,
      () => anySensitive(slot, read),
    )
    return refused === undefined
      ? undefined
      : new TaskFailed({ message: withoutSensitiveValues(refused.message, reads) })
  }

  const nextRunDraftOf = (node: BlockNode): NextRunDraft | undefined => {
    const slot = slotAt.get(node.index)
    const scripts = slot === undefined ? undefined : scriptsOf(slot)
    if (slot === undefined || scripts === undefined) return undefined
    return draftNextRun(
      document.hash.combined,
      scripts,
      node.shared.env ?? {},
      referenceReaderOf(slot),
    )
  }

  const nextRunOf = (node: BlockNode): NextRun | undefined => {
    const draft = nextRunDraftOf(node)
    const blockRecord = recordAt(node.index)
    if (draft === undefined) {
      blockRecord.nextRun = undefined
      return undefined
    }
    const next = versioned(blockRecord.nextRun, draft, readsAny(node.index, movedPlaces))
    blockRecord.nextRun = next
    return { version: next.version, ...draft.view }
  }

  const keptVersion = (slot: Slot): NextFilesVersion | undefined => {
    const held = records.get(slot.index)?.nextFiles
    return held?.kept !== undefined &&
      held.shown._tag === "Rendered" &&
      held.shown.version === held.kept.version
      ? held.kept.version
      : undefined
  }

  const updatesRender = (slot: Slot): boolean =>
    rendersOutput(slot.node) && wroteAt(slot.index) !== undefined

  const keepsOf = (index: number, output: string): Keeps => {
    const written = wroteAt(index)?.written
    if (writtenIn(written, output) !== undefined) return keepsIn(written, output)
    return records.get(index)?.keptElsewhere.get(output) ?? NOTHING_KEPT
  }

  const keepingOf = (index: number, render: KeptRender): ReadonlySet<string> =>
    keptIn(render.read, keepsOf(index, render.output))

  const acceptsOf = (
    index: number,
    render: KeptRender,
    policy: EditedFiles,
    only?: ReadonlySet<string>,
  ): Accepts => {
    const keeps = keepsOf(index, render.output)
    const keeping = keptIn(render.read, keeps)
    return {
      kept: render,
      left:
        only === undefined ? leftBy(render.read, keeping, policy) : leftExcept(render.read, only),
      keeps,
      keeping,
      ...(only === undefined ? {} : { only }),
    }
  }

  const settleKeeps = (
    index: number,
    render: KeptRender,
    adding: ReadonlySet<string> = new Set(),
  ) => {
    const written = wroteAt(index)?.written
    const blockRecord = recordAt(index)
    const had = keepsOf(index, render.output)
    const now = keptBy(render.read, had, editedPolicy, adding)
    if (writtenIn(written, render.output) === undefined) {
      if (now.size === 0) blockRecord.keptElsewhere.delete(render.output)
      else blockRecord.keptElsewhere.set(render.output, now)
      return
    }
    if (sameKeeps(had, now)) return
    const next: Written = {
      output: render.output,
      files: ownedIn(written, render.output),
      kept: now,
      ...cutIn(written, render.output),
    }
    if (blockRecord.run !== undefined) blockRecord.run.written = next
    else if (blockRecord.wrote !== undefined)
      blockRecord.wrote = { ...blockRecord.wrote, written: next }
  }

  const settleReadsChanged = (index: number, render: KeptRender | undefined) => {
    const blockRecord = records.get(index)
    if (blockRecord === undefined) return
    if (render === undefined) {
      blockRecord.readsChanged = withoutPerson(blockRecord.readsChanged)
      return
    }
    const keeping = keepingOf(index, render)
    const marked = blockRecord.readsChanged
    const byPerson =
      blockRecord.run !== undefined && marked?.by.has("person") === true && marked.ranSince !== true
    if (!writesBeyond(render.read, keeping)) {
      if (byPerson && render.read.writes.length + render.read.removed.length > 0)
        blockRecord.wroteNothing = true
      blockRecord.readsChanged = withoutPerson(blockRecord.readsChanged)
      return
    }
    const left = leftBy(render.read, keeping, editedPolicy)
    if (writesBeyond(render.read, left)) return
    const slot = slotAt.get(index)
    if (autoAccepting && slot !== undefined && autoAcceptable(slot)) {
      blockRecord.held = heldLeft(render.read, left, keeping)
      if (byPerson) blockRecord.wroteNothing = true
    }
    blockRecord.readsChanged = withoutPerson(blockRecord.readsChanged)
  }

  const settleHeld = (index: number, render: KeptRender) => {
    const blockRecord = records.get(index)
    if (blockRecord !== undefined)
      blockRecord.held = heldBy(render.read, blockRecord.held, keepingOf(index, render))
  }

  const settleRead = (index: number, render: KeptRender, adding?: ReadonlySet<string>) => {
    settleKeeps(index, render, adding)
    settleHeld(index, render)
    settleReadsChanged(index, render)
  }

  const renewKept = (
    index: number,
    held: NextFilesHeld,
    renewed: KeptRender,
    adding?: ReadonlySet<string>,
  ): KeptRender => {
    settleRead(index, renewed, adding)
    held.kept = renewed
    held.shown = { _tag: "Rendered", version: renewed.version }
    return renewed
  }

  const keptAgain = (slot: Slot): Effect.Effect<KeptRender | undefined> =>
    Effect.gen(function* () {
      const kept = records.get(slot.index)?.nextFiles?.kept
      if (kept === undefined || keptVersion(slot) === undefined || trust._tag === "Untrusted")
        return undefined
      const again = yield* Effect.result(
        trust.runner.readNextFiles(kept.folder, kept.output, kept.owned, kept.cut === true),
      )
      if (Result.isSuccess(again) && again.success.disk === kept.read.disk)
        return records.get(slot.index)?.nextFiles?.kept === kept ? kept : undefined
      return yield* update((): KeptRender | undefined => {
        const held = records.get(slot.index)?.nextFiles
        if (held === undefined || held.kept !== kept) return undefined
        if (Result.isFailure(again)) {
          settleReadsChanged(slot.index, undefined)
          unkeep(slot.index)
          held.shown = { _tag: "Failed", message: renderFailure(again.failure) }
          return undefined
        }
        return renewKept(slot.index, held, {
          ...kept,
          version: newNextFilesVersion(),
          read: again.success,
        })
      })
    })

  const nextFilesFor = (
    slot: Slot,
    origin: Origin,
    version: NextFilesVersion | undefined,
  ): Effect.Effect<
    { readonly _tag: "Changed" } | { readonly _tag: "Same"; readonly kept: KeptRender } | undefined
  > =>
    Effect.gen(function* () {
      // No version to hold the run to, so it renders anew.
      if (version === undefined && (origin !== "agent" || !updatesRender(slot))) return undefined
      const kept = yield* keptAgain(slot)
      return kept === undefined || (version !== undefined && kept.version !== version)
        ? ({ _tag: "Changed" } as const)
        : ({ _tag: "Same", kept } as const)
    })

  const failedCheck = (slot: Slot): TaskFailed | undefined => {
    const shown = records.get(slot.index)?.nextFiles?.shown
    return shown?._tag === "Failed" && updatesRender(slot)
      ? new TaskFailed({ message: shown.message })
      : undefined
  }

  const overwritesEdit = (kept: KeptRender): boolean => kept.read.edited.length > 0

  const takeKept = (index: number, render: KeptRender): boolean => {
    const held = records.get(index)?.nextFiles
    if (held?.kept !== render) return false
    held.kept = undefined
    return true
  }

  const nextRunChanged = (slot: Slot, version: NextRunVersion | undefined): Refusal | undefined =>
    version === undefined || records.get(slot.index)?.nextRun?.version === version
      ? undefined
      : { _tag: "NextRunChanged" }

  const runRefusal = (
    slot: Slot,
    origin: Origin,
    nextRunVersion: NextRunVersion | undefined,
    second: boolean,
  ): Refusal | undefined => {
    if (second || runAt(slot.index)?.state._tag === "Running") return { _tag: "AlreadyRunning" }
    if (inOnePass(() => hiddenAt(slot.index))) return { _tag: "Hidden" }
    if (keptDone(slot, statusOf(slot))) return { _tag: "AlreadyDone" }
    return (
      notReady(slot) ??
      stillRendering(slot) ??
      unsubmittedFor(slot, origin) ??
      reviewFor(slot, origin) ??
      nextRunChanged(slot, nextRunVersion)
    )
  }

  const actRefusal = (
    slot: Slot,
    action: CredentialAction,
    origin: Origin,
  ): ActResult | undefined => {
    const untaken = credentials.refusal(slot.index, action, origin)
    if (untaken !== undefined) return untaken
    if (movesReadyTarget(action, credentials.stateOf(slot.index))) {
      const using = usersRunning(slot)
      if (Arr.isReadonlyArrayNonEmpty(using)) return { _tag: "InUse", by: using }
    }
    const unsubmitted =
      action._tag === "SignIn" || action._tag === "Confirm"
        ? unsubmittedFor(slot, origin)
        : undefined
    return unsubmitted === undefined ? undefined : { _tag: "Refused", reason: unsubmitted }
  }

  const shownChanges = (): ReadonlyArray<EngineEvent> => {
    const changes = document.blocks.flatMap((node): ReadonlyArray<EngineEvent> => {
      const shown = shownOf(node)
      const blockRecord = recordAt(node.index)
      const before = blockRecord.shownLogged
      if (shown === undefined || (before !== undefined && sameShown(before, shown))) return []
      blockRecord.shownLogged = shown
      const drawnBefore = shownTickedItems(before)
      const drawnNow = Array.from(shownTickedItems(shown).keys()).filter(
        (tick) => !drawnBefore.has(tick) && ticks.has(tick),
      )
      return [
        { _tag: "ShownChanged", shown },
        ...drawnNow.map((tick): EngineEvent => ({
          _tag: "TickChanged",
          tick,
          ticked: ticks.get(tick) === true,
        })),
      ]
    })
    movedPlaces.clear()
    return changes
  }

  const credentialPropsOf = (
    { node }: ConfiguredCredential,
    sources: FillSources,
  ): Result.Result<FilledProps<unknown>, PropError> => {
    const filled = fillProps(node.block.props, node.props, sources, [], "use")
    if (Result.isFailure(filled)) {
      const { prop, message } = filled.failure
      return Result.fail(new PropError({ prop, message: `is refused once filled: ${message}` }))
    }
    const read = ({ prop }: { readonly prop: string }) => !onlyShows(node.block, prop)
    const unread = filled.success.missing.filter(read)
    const missing = unread.find(({ waits }) => waits === undefined) ?? unread[0]
    if (missing !== undefined)
      return Result.fail(
        new PropError({
          prop: missing.prop,
          message:
            missing.waits === undefined
              ? `reads ${missing.written}, which has no value.`
              : waitsMessage(missing.waits),
        }),
      )
    const [templated] = filled.success.templated.filter(read)
    if (templated === undefined) return Result.succeed(filled.success)
    const where = filled.success.sensitive?.includes(templated.prop)
      ? ""
      : ` at character ${templateAt(templated.text)}`
    return Result.fail(
      new PropError({
        prop: templated.prop,
        message: `is refused once filled: it still holds {{ }}${where}, which nothing fills in.`,
      }),
    )
  }

  const credentialRequestOf = (slot: Slot): Result.Result<HeldRequest, PropError> => {
    const credential = credentialSlotAt.get(slot.index)
    if (credential === undefined) throw bugInRunbooksError(`${slot.id} is not a credential block`)
    const { node } = credential
    const read = new Set<string>()
    const sources = notedReads(fillSourcesOf(node, signInFormAt), read)
    return Result.map(credentialPropsOf(credential, sources), (filled) => {
      const requestFrom = (props: unknown) =>
        withEnvPrefix(node.block.request(props), options.envPrefixes.get(slot.id))
      const use = requestFrom(filled.value)
      if (filled.sensitive === undefined) return use
      const shown = maskedPropsOf(node, filled.value, filled.sensitive, sources)
      return (
        (shown === undefined ? undefined : holdDifferences(use, requestFrom(shown))) ??
        holdContaining(use, Array.from(read))
      )
    })
  }

  const credentialSecretsOf = (block: BlockId): ReadonlyArray<string> => {
    const target = slots.find((candidate) => candidate.id === block)
    const credential = target === undefined ? undefined : credentialSlotAt.get(target.index)
    if (credential === undefined) return []
    const { node } = credential
    const read = new Set<string>()
    const sources = notedReads(fillSourcesOf(node, signInFormAt), read)
    fillProps(node.block.props, node.props, sources, [], "use")
    for (const { id: role } of rolesOfCredential(credential, sources))
      if (role._tag === "Known" && Redacted.isRedacted(role.id)) read.add(Redacted.value(role.id))
    return Array.from(read)
  }

  const credentialInstructionOf = (slot: Slot): Instruction | undefined => {
    const credential = credentialSlotAt.get(slot.index)
    if (credential === undefined) return undefined
    const { block, props } = credential.node
    const filled = fillProps(block.props, props, fillSourcesOf(credential.node, signInFormAt))
    return block.instruction(Result.isSuccess(filled) ? filled.success.value : props)
  }

  const readsFor = (slot: Slot): TaskReads => {
    const reader = referenceReaderOf(slot)
    const { values: held, pending } = formValuesOf(slot.node)
    const values: TaskValues = new Map(
      Array.from(held, ([name, value]) => [name, Redacted.make(reveal(value))] as const),
    )
    const outputs: BlockOutputs = new Map(
      slot.readsOutputs.flatMap((read) => {
        const target = slotAt.get(read.index)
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
      files: texts.get(slot.index) ?? NO_FILES,
      fileBytes: fileBytes.get(slot.index) ?? NO_FILE_BYTES,
      runbookFolder,
    }
  }

  const readsKeyOf = (slot: Slot): string => {
    const reads = readsFor(slot)
    const roles = (slot.node.shared.envFrom ?? []).flatMap(({ id: block }) => {
      const signIn = credentialSlotAt.get(blockIndices.get(block) ?? -1)
      return signIn === undefined
        ? []
        : rolesOfCredential(signIn).map(({ role, id: roleId }) => [
            block,
            role.role,
            roleId._tag,
            roleId._tag === "Known" ? revealOutput(roleId.id) : null,
          ])
    })
    const sorted = {
      ...reads,
      values: inNameOrder(reads.values),
      outputs: inNameOrder(
        Array.from(reads.outputs, ([block, given]) => [block, inNameOrder(given)] as const),
      ),
    }
    return createHash("sha256")
      .update(JSON.stringify([readsKey(sorted), Array.from(reads.notDone ?? []).sort(), roles]))
      .digest("hex")
  }

  const usesKeyOf = (slot: Slot, runnable: Runnable): string => {
    const sources = [
      ...(slot.node.shared.envFrom ?? []).map(({ id: block }) => blockIndices.get(block) ?? -1),
      ...slot.waits
        .filter(({ blocker }) => blocker.capability === "git-credential")
        .map(({ target }) => target),
    ].map((index) => {
      if (credentialSlotAt.has(index)) {
        const state = credentials.stateOf(index)
        if (state?._tag !== "Ready") return null
        const { principal, kind, method, targets, noTarget } = state.identity
        const ids = Object.entries(targets).map(
          ([level, target]) => [level, target?.id ?? null] as const,
        )
        return [
          principal,
          kind,
          method,
          Array.from(inNameOrder(ids)),
          Array.from(noTarget ?? []).sort(),
        ]
      }
      const state = runAt(index)?.state
      return state?._tag === "Done"
        ? Array.from(inNameOrder(state.env), ([name, value]) => [name, Redacted.value(value)])
        : null
    })
    return createHash("sha256")
      .update(
        JSON.stringify([
          keepKeyOf(slot.node) ?? propsKeyOf(runnable.node),
          fileHashes.get(slot.id) ?? {},
          Option.getOrNull(repositoryFor(slot)),
          sources,
        ]),
      )
      .digest("hex")
  }

  const runPressOf = (slot: Slot, runnable: Runnable): RunPress => ({
    ...pressOf(slot),
    uses: usesKeyOf(slot, runnable),
    reads: stillRendering(slot) === undefined ? inOnePass(() => readsKeyOf(slot)) : undefined,
  })

  const pressOf = (slot: Slot): Press => ({
    documents: documentsTaken,
    forms: new Map(
      Array.from(records.keys()).flatMap((index) => {
        const now = formNowAt(index)
        return now === undefined
          ? []
          : [[index, { now, read: readFormAt(index), signIn: signInFormAt(index) }] as const]
      }),
    ),
    outputs: new Map(
      slots
        .filter((other) => other.node.class !== "form")
        .map((other) => [other.index, outputsPublished(other)]),
    ),
    gave: new Set(
      slots
        .filter((other) => other.node.class === "form" && outputsPublished(other) !== undefined)
        .map((other) => other.index),
    ),
    entered: records.get(slot.index)?.entered,
  })

  // Judged in the step that takes the run's values: nothing may yield between the two.
  const startRefusal = (
    slot: Slot,
    runnable: Runnable,
    press: RunPress | undefined,
    kept?: KeptRender,
  ): Refusal | undefined => {
    const late = stillRendering(slot)
    if (late !== undefined) return late
    if (kept !== undefined && records.get(slot.index)?.nextFiles?.kept !== kept)
      return { _tag: "NextFilesChanged" }
    const refused = { _tag: "ValueChanged" } as const
    if (press === undefined || press.uses !== usesKeyOf(slot, runnable)) return refused
    // A Reload can move the places that the press is kept by.
    const then =
      press.documents === documentsTaken ? readingAs(press, () => readsKeyOf(slot)) : press.reads
    return then === inOnePass(() => readsKeyOf(slot)) ? undefined : refused
  }

  const changedSincePress = (slot: Slot, press: SubmitPress): boolean => {
    if (press.documents !== documentsTaken) return true
    if (press.rendering.length === 0) return false
    const read = () => {
      const missing = new Set<string>()
      missingRenders = { form: slot.index, fields: press.rendering, keys: missing }
      try {
        const linked = linkedFieldsOf(press.entries, formSourcesOf(slot.index))
        const fields = press.rendering.map((name) => linked.get(name))
        return {
          values: JSON.stringify(fields.map(comparableLinked)),
          rendering: fields.some((field) => field?._tag === "Rendering"),
          renders: JSON.stringify(Array.from(missing).sort()),
        }
      } finally {
        missingRenders = undefined
      }
    }
    const then = readingAs(press, read)
    const now = readingAs("now", read, submittedForms(slot.id, press))
    return then.values !== now.values || (then.rendering && then.renders !== now.renders)
  }

  const statusOf = (slot: Slot): BlockStatus | undefined =>
    slot.node.class === "display" ? undefined : lifecycleStatusOf(slot)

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
    if (slot.node.class === "credential") return credentialStatusOf(slot)
    if (slot.node._tag === "Misconfigured") return { _tag: "Misconfigured" }
    if (submitStateOf(slot.index) === "submitted" || slot.node.nestedIn !== undefined)
      return notReady(slot) ?? { _tag: "Done", outcome: "success" }
    const run = runAt(slot.index)
    if (run !== undefined) {
      switch (run.state._tag) {
        case "Running":
          return { _tag: "Running" }
        case "Done": {
          const { outcome, exitCode } = run.state
          return { _tag: "Done", outcome, ...(exitCode === undefined ? {} : { exitCode }) }
        }
        case "Failed":
          return { _tag: "Failed", error: run.state.error }
      }
    }
    return notReady(slot) ?? { _tag: "Idle" }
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
    if (world === "trusted" && credentials.comesBack(slot.index))
      return { _tag: "Done", outcome: "success" }
    const state = credentials.shown(slot.index, credentials.stateOf(slot.index))
    if (state !== undefined) return credentialStatus(state)
    const request = credentialRequestOf(slot)
    if (Result.isSuccess(request)) return { _tag: "Idle" }
    return stillRendering(slot) ?? { _tag: "Failed", error: request.failure }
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
            value === "rendering" ? [] : [[key, value] as const],
          ),
        )
      }
      case "credential":
        return credentialSlotAt.has(slot.index) ? credentials.outputs(slot.index) : undefined
      case "display":
      case "task":
        return undefined
    }
  }

  const readsAsSubmitted = (slot: Slot): boolean =>
    instructionMode &&
    slot.node.class === "form" &&
    slot.node._tag === "Configured" &&
    notReady(slot) === undefined

  const derivedOutputChanges = (): ReadonlyArray<EngineEvent> => {
    const sentTo = Array.from(valuesSentTo)
    valuesSentTo.clear()
    const resent = (slot: Slot): boolean => {
      switch (slot.node.class) {
        case "form":
          return readsAny(slot.index, sentTo)
        case "display":
        case "credential":
        case "task":
          return false
      }
    }
    return slots.flatMap((slot): ReadonlyArray<EngineEvent> => {
      const blockRecord = recordAt(slot.index)
      const before = blockRecord.published
      const outputs =
        statusOf(slot)?._tag === "Done" || readsAsSubmitted(slot) ? derivedOutputs(slot) : undefined
      if (outputs === undefined) {
        if (before === undefined) return []
        blockRecord.published = undefined
        movePlace(slot.index)
        return [{ _tag: "OutputsWithdrawn", block: slot.id }]
      }
      if (before !== undefined && sameOutputs(before, outputs) && !resent(slot)) return []
      blockRecord.published = outputs
      movePlace(slot.index)
      return [{ _tag: "OutputsPublished", block: slot.id, outputs: outputsView(outputs) }]
    })
  }

  const statusChanges = (): ReadonlyArray<EngineEvent> =>
    slots.flatMap((slot): ReadonlyArray<EngineEvent> => {
      const status = statusOf(slot)
      if (status === undefined) return []
      const blockRecord = recordAt(slot.index)
      const before = blockRecord.status
      const actions = actionsOf(slot, status)
      const offered = `${actions.join()} ${runNeedsInput(slot, status)} ${checkingSignIns(slot.id)?.join() ?? ""}`
      const offeredBefore = blockRecord.actionsLogged
      blockRecord.actionsLogged = offered
      if (before === undefined || !sameStatus(before, status)) {
        blockRecord.status = status
        return [{ _tag: "BlockStatusChanged", block: slot.id, status }]
      }
      return offeredBefore === undefined || offeredBefore === offered
        ? []
        : [{ _tag: "BlockActionsChanged", block: slot.id, actions }]
    })

  const runningIds = (): ReadonlyArray<BlockId> =>
    inOnePass(() =>
      slots.filter((slot) => statusOf(slot)?._tag === "Running").map((slot) => slot.id),
    )

  const heldNow = (): ReloadHeld | undefined => {
    if (reloadHold === undefined) return undefined
    if (reloadHold._tag === "Refused") return reloadHold.why
    const [first, ...rest] = runningIds()
    return first === undefined ? heldShown : { _tag: "Running", blocks: [first, ...rest] }
  }

  const sameHeld = (a: ReloadHeld | undefined, b: ReloadHeld | undefined): boolean =>
    a?._tag === "Running" && b?._tag === "Running" ? a.blocks.join() === b.blocks.join() : a === b

  const finishBy = (slot: Slot, at: DateTime.Utc) => {
    if (
      finishedBy === undefined &&
      Option.exists(slot.runnable, ({ node }) => node.block.finishesSession === true)
    )
      finishedBy = { finished: { at, block: slot.id }, logged: false }
  }

  const markedDoneChanged = (slot: Slot): EngineEvent =>
    recordAt(slot.index).markedDone
      ? { _tag: "MarkedDoneChanged", block: slot.id, markedDone: true }
      : { _tag: "MarkedDoneChanged", block: slot.id }

  const finishedChanges = (): ReadonlyArray<EngineEvent> => {
    if (finishedBy === undefined || finishedBy.logged) return []
    finishedBy.logged = true
    return [{ _tag: "SessionFinished", block: finishedBy.finished.block }]
  }

  const heldChanges = (): ReadonlyArray<EngineEvent> => {
    const now = heldNow()
    if (sameHeld(now, heldShown)) return []
    heldShown = now
    return [
      now === undefined ? { _tag: "ReloadHeldChanged" } : { _tag: "ReloadHeldChanged", held: now },
    ]
  }

  const refusedAsMissing = () => lastReloadFoundNone && reloadHold?._tag === "Refused"

  const refusedUnread = () =>
    reloadHold?._tag === "Refused" && reloadHold.why._tag === "Unreadable" && !lastReloadFoundNone

  const isAsHeld = (seen: RunbookSeen) =>
    seen._tag === "Text" && !seen.cut && seen.hash === document.hash.runbook

  const see = (seen: RunbookSeen) => {
    if (seen._tag !== "There" || runbookSeen?._tag !== "Text") runbookSeen = seen
    if (options.reloadsOnSave || reloadHold?._tag !== "Refused") return
    if (refusedAsMissing() ? seen._tag !== "Gone" : isAsHeld(seen)) reloadHold = undefined
  }

  const runbookOnDiskNow = (): RunbookOnDisk | undefined => {
    if (runbookSeen?._tag === "Gone") return { _tag: "Gone", path: document.file }
    if (runbookSeen?._tag !== "Text" || options.reloadsOnSave) return undefined
    return isAsHeld(runbookSeen) ? undefined : { _tag: "Changed", hash: runbookSeen.hash }
  }

  const runbookOnDiskChanges = (): ReadonlyArray<EngineEvent> => {
    const now = runbookOnDiskNow()
    if (JSON.stringify(now) === JSON.stringify(runbookOnDiskShown)) return []
    runbookOnDiskShown = now
    return [{ _tag: "RunbookOnDiskChanged", ...(now === undefined ? {} : { runbookOnDisk: now }) }]
  }

  let reloading = false

  const startingOver = new Set<BlockId>()

  const isMoving = (block: BlockId): boolean => {
    const slot = slots.find((candidate) => candidate.id === block)
    return (
      slot !== undefined &&
      closeState !== "closed" &&
      (statusOf(slot)?._tag === "Running" ||
        requestOf(block) !== undefined ||
        checkingSignIns(block) !== undefined ||
        records.get(slot.index)?.nextFiles?.shown._tag === "Rendering" ||
        startingOver.has(block) ||
        (reloading && credentialSlotAt.has(slot.index)))
    )
  }

  const startWith = (index: number): HeldRequest | undefined => {
    const slot = slotAt.get(index)
    if (
      instructionMode ||
      closing() ||
      reloading ||
      slot === undefined ||
      startingOver.has(slot.id)
    )
      return undefined
    if (blockersOf(slot).length > 0) return undefined
    const request = credentialRequestOf(slot)
    return Result.isSuccess(request) ? request.success : undefined
  }

  const restarts = (
    emit: (event: EngineEvent) => void,
  ): ReadonlyArray<readonly [BlockId, Effect.Effect<void>]> =>
    slots.flatMap((slot) => {
      if (instructionMode || !credentialSlotAt.has(slot.index) || startingOver.has(slot.id))
        return []
      const started = credentials.requestOf(slot.index)
      if (started === undefined) return []
      const now = blockersOf(slot).length > 0 ? undefined : credentialRequestOf(slot)
      if (
        now !== undefined &&
        Result.isSuccess(now) &&
        Equal.equals(revealRequest(now.success), revealRequest(started))
      ) {
        if (!Equal.equals(maskRequest(now.success), maskRequest(started)))
          credentials.retake(slot.index, now.success, emit)
        return []
      }
      startingOver.add(slot.id)
      emit({ _tag: "CredentialStartedOver", block: slot.id })
      return [[slot.id, credentials.restart(slot.index)] as const]
    })

  const logEvents = (events: ReadonlyArray<EngineEvent>, at: DateTime.Utc) => {
    const first = log.end()
    log.push(events.map((event, i) => ({ session: id, sequence: first + i, at, event })))
  }

  /** Derives and saves nothing: it may change only what no status, view or save reads. */
  const updateRunning = (
    change: (emit: (event: EngineEvent) => void, at: DateTime.Utc) => void,
  ): Effect.Effect<void> =>
    Effect.clockWith((clock) =>
      Effect.sync(() => {
        const events: EngineEvent[] = []
        const at = DateTime.makeUnsafe(clock.currentTimeMillisUnsafe())
        change((event) => events.push(event), at)
        if (events.length === 0) return false
        logEvents(events, at)
        return true
      }),
    ).pipe(
      Effect.flatMap((logged) => (logged ? PubSub.publish(changed, undefined) : Effect.void)),
      Effect.asVoid,
    )

  const readsViewData = (node: BlockNode): boolean =>
    trust._tag === "Trusted" && node._tag === "Configured" && viewDataOf(node.block) !== undefined

  const propsKeyOf = (node: ConfiguredNode): string => {
    const known = propsKeys.get(node)
    if (known !== undefined) return known
    const encoded = Schema.encodeUnknownOption(Schema.toCodecJson(node.block.props))(node.props)
    const key = Option.isSome(encoded)
      ? JSON.stringify(encoded.value)
      : `unencoded ${(viewDataAsks += 1)}`
    propsKeys.set(node, key)
    return key
  }

  const viewDataAskOf = (
    node: BlockNode,
  ):
    | ViewDataView
    | { readonly _tag: "Ask"; readonly key: string; readonly input: ViewInput }
    | "rendering"
    | undefined => {
    if (node._tag === "Misconfigured" || !readsViewData(node)) return undefined
    const declared = viewDataOf(node.block)
    if (declared === undefined) return undefined
    const formFor = (index: number) => (index === node.index ? formNowAt(index) : readFormAt(index))
    const named = inputsReadBy(node, blockIndices)
    const reads =
      node.id === undefined ? named : lookupOrder(node, { index: node.index, id: node.id }, named)
    const templateReads = viewDataReads(node)
    const inputs = new Set(templateReads.inputs)
    const outputs = new Map<BlockId, ReadonlyMap<string, Held<string>>>()
    const unpublished = new Set<BlockId>()
    let rendering = false
    for (const read of templateReads.outputs) {
      const slot = slots.find((candidate) => candidate.id === read.block)
      const given = slot === undefined ? undefined : outputsAsRead(slot, readFormAt)
      if (given === undefined) {
        unpublished.add(read.block)
        continue
      }
      const got = given.get(read.key)
      rendering ||= got === "rendering"
      const held = got === "rendering" ? undefined : got
      outputs.set(
        read.block,
        new Map([
          ...(outputs.get(read.block) ?? []),
          ...(held === undefined ? [] : [[read.key, held] as const]),
        ]),
      )
    }
    const by: ReadonlyArray<Blocker> = [
      ...emptyInputsIn(reads, Array.from(inputs), formFor),
      ...Array.from(unpublished, (target): Blocker => ({
        _tag: "WaitingFor",
        block: target,
        capability: "run",
      })),
    ]
    const [first, ...rest] = by
    if (first !== undefined) return { _tag: "Waiting", by: [first, ...rest] }
    if (rendering) return "rendering"
    const values = new Map<string, Held<FieldValue>>()
    for (const index of valueSourcesOf(node)) {
      const form = formFor(index)
      if (form === undefined) continue
      const sources = formSourcesOf(index)
      if (renderingFieldsOf(form, sources).length > 0) return "rendering"
      for (const [key, held] of heldValuesOf(form, sources)) values.set(key, held)
    }
    const slot = slotAt.get(node.index)
    const input = viewInputOf(values, outputs, {
      roots,
      repository: slot === undefined ? Option.none() : repositoryFor(slot),
    })
    return { _tag: "Ask", key: viewReadKey(propsKeyOf(node), input), input }
  }

  const viewDataToRead = (): ReadonlyArray<number> => {
    const asking = document.blocks.flatMap((node) => {
      const now = viewDataAskOf(node)
      const blockRecord = recordAt(node.index)
      if (now === "rendering") {
        const shown = blockRecord.viewData?.shown
        blockRecord.viewData = {
          shown: shown === undefined || shown._tag === "Waiting" ? { _tag: "Reading" } : shown,
          asked: blockRecord.viewData?.asked,
        }
        return []
      }
      if (now === undefined || now._tag !== "Ask") {
        blockRecord.viewData = now === undefined ? undefined : { shown: now, asked: undefined }
        return []
      }
      if (now.key === blockRecord.viewData?.asked?.key) return []
      const before = blockRecord.viewData?.shown
      viewDataAsks += 1
      blockRecord.viewData = {
        shown: before === undefined || before._tag === "Waiting" ? { _tag: "Reading" } : before,
        asked: { key: now.key, token: viewDataAsks, input: now.input, ended: false },
      }
      return [node.index]
    })
    const unasked = closing()
      ? []
      : Array.from(viewReads, ([index]) => index).filter(
          (index) => records.get(index)?.viewData?.asked === undefined,
        )
    return [...asking, ...unasked]
  }

  const readViewDataFor = (index: number): Effect.Effect<void> =>
    Effect.suspend(() => {
      const asked = records.get(index)?.viewData?.asked
      const node = document.blocks[index]
      const declared = node === undefined ? undefined : viewDataOf(node.block)
      if (
        asked === undefined ||
        asked.ended ||
        trust._tag === "Untrusted" ||
        node?._tag !== "Configured" ||
        declared === undefined
      )
        return Effect.void
      const runner = trust.runner
      return Effect.gen(function* () {
        const last = records.get(index)?.viewDataStarted
        const wait =
          last === undefined
            ? 0
            : last + LIMITS.viewDataEveryMillis - (yield* Clock.currentTimeMillis)
        if (wait > 0) yield* Effect.sleep(wait)
        const startedAt = yield* Clock.currentTimeMillis
        const starting = records.get(index)
        if (starting !== undefined) starting.viewDataStarted = startedAt
        const { view, failure } = yield* boundedRead(
          runner.readViewData(node.block, node.props, asked.input),
          declared.schema,
        )
        const shownFailure = failure === undefined ? undefined : shownReadFailure(failure)
        const failed = yield* update((): ReadFailureToLog | undefined => {
          const blockRecord = records.get(index)
          if (blockRecord === undefined || blockRecord.viewData?.asked?.token !== asked.token)
            return
          let others = 0
          for (const [at, other] of records)
            if (at !== index) others += charsOfViewData(other.viewData?.shown)
          const kept: ViewDataView =
            others + charsOfViewData(view) > LIMITS.maxSessionViewDataChars
              ? { _tag: "SessionFull" }
              : view
          blockRecord.viewData = { shown: kept, asked: { ...asked, ended: true } }
          if (shownFailure === undefined) return
          const logged = blockRecord.viewDataFailuresLogged ?? { messages: [], rest: false }
          if (logged.rest || logged.messages.includes(shownFailure)) return
          if (logged.messages.length === MAX_READ_FAILURES_LOGGED) {
            blockRecord.viewDataFailuresLogged = { ...logged, rest: true }
            return { _tag: "Rest" }
          }
          blockRecord.viewDataFailuresLogged = {
            messages: [...logged.messages, shownFailure],
            rest: false,
          }
          return { _tag: "Message", message: shownFailure }
        })
        if (failed !== undefined) {
          const block = `${node.tag} ${node.id === undefined ? `at block index ${index}` : `"${node.id}"`}`
          yield* Effect.logWarning(
            failed._tag === "Message"
              ? `${block} failed to read its view data: ${failed.message}`
              : `${block} failed to read its view data in a fifth way: its other failures aren't logged.`,
          )
        }
      })
    })

  const declaresRender = (node: BlockNode): boolean =>
    Option.exists(
      slotAt.get(node.index)?.runnable ?? Option.none(),
      ({ node: task }) => task.block.renderOutput !== undefined,
    )

  const rendersOutput = (node: BlockNode): boolean =>
    trust._tag === "Trusted" && declaresRender(node)

  const nextFilesRequestOf = (node: BlockNode): NextFilesRequest | "rendering" | undefined => {
    const slot = slotAt.get(node.index)
    if (slot === undefined || !rendersOutput(node)) return undefined
    const task = Option.getOrUndefined(slot.runnable)?.node
    const run = runAt(node.index)
    const wrote = wroteAt(node.index)
    if (task === undefined || wrote === undefined || run?.state._tag === "Running") return undefined
    if (notReady(slot) !== undefined || hiddenAt(node.index)) return undefined
    if (stillRendering(slot) !== undefined) return "rendering"
    const reads = readsFor(slot)
    const at: RunRoots = { roots, repository: repositoryFor(slot) }
    const named = task.block.paths?.(task.props, reads.values) ?? {}
    const key = renderKey({
      block: `${node.tag}#${node.id ?? node.index}`,
      props: task.props,
      reads,
      paths: named,
      repository: Option.getOrUndefined(at.repository),
      run: wrote.run,
    })
    return { key, block: task.block, props: task.props, reads, at, named, written: wrote.written }
  }

  const unkeep = (index: number) => {
    const held = records.get(index)?.nextFiles
    if (held?.kept === undefined) return
    unkept.push(held.kept.scope)
    held.kept = undefined
  }

  const noteReadsChanged = (by: Origin | undefined) =>
    inOnePass(() => {
      for (const node of document.blocks) {
        const blockRecord = records.get(node.index)
        if (blockRecord === undefined) continue
        const slot = slotAt.get(node.index)
        // Trusted or not: a record dropped while untrusted would forget an agent's change.
        if (
          (blockRecord.run === undefined && blockRecord.wrote === undefined) ||
          slot === undefined ||
          !declaresRender(node)
        ) {
          blockRecord.readsChanged = undefined
          continue
        }
        const reads = readsFor(slot)
        const seen = readsKey(reads)
        const had = blockRecord.readsChanged
        const walked = walkReads(slot)
        const sources = readsOf(slot, walked).map((read, i) => {
          const before = had?.sources[i]
          return read === undefined && before instanceof Map ? before : read
        })
        const ref = Option.getOrUndefined(repositoryFor(slot))
        const repository = ref === undefined ? had?.repository : JSON.stringify(ref)
        const signIns = new Map(had?.signIns)
        let signedIn = false
        for (const [index, names] of walked.names) {
          const signIn = slotAt.get(index)?.id
          const now = credentialSlotAt.has(index) ? credentials.outputs(index) : undefined
          if (signIn === undefined || now === undefined) continue
          const before = signIns.get(signIn)
          const moved = Array.from(names).filter(
            (name) => !sameOutput(before?.get(name), now.get(name)),
          )
          // Nothing tells who moved a sign-in, so after an agent's step its change waits.
          if (agentAsked && (before === undefined || moved.length > 0)) signedIn = true
          // Only values that were read are known, so a name's first read counts as moved.
          const known = new Map(before)
          for (const name of moved) {
            const given = now.get(name)
            if (given === undefined) known.delete(name)
            else known.set(name, given)
          }
          signIns.set(signIn, known)
        }
        if (had === undefined) {
          blockRecord.readsChanged = { seen, sources, repository, signIns, by: new Set() }
          continue
        }
        const credited =
          had.seen !== seen ||
          (by === "agent" &&
            (had.repository !== repository ||
              had.sources.length !== sources.length ||
              sources.some((read, i) => sourceChanged(had.sources[i], read))))
        blockRecord.readsChanged = {
          ...(had.seen === seen ? had : {}),
          seen,
          sources,
          repository,
          signIns,
          by: new Set<Origin>([
            ...had.by,
            ...(signedIn ? (["agent"] as const) : []),
            // An untrusted session shows nobody what trusting it would write.
            ...(credited && (by === "agent" || (by === "person" && trust._tag === "Trusted"))
              ? [by]
              : []),
          ]),
        }
      }
    })

  const nextFilesToRender = (): ReadonlyArray<number> =>
    inOnePass(() => {
      const asking = document.blocks.flatMap((node) => {
        const blockRecord = recordAt(node.index)
        const now = nextFilesRequestOf(node)
        if (now === undefined || now === "rendering") {
          unkeep(node.index)
          blockRecord.nextFiles =
            now === undefined || instructionMode
              ? undefined
              : { asked: undefined, shown: { _tag: "Rendering" }, kept: undefined }
          return []
        }
        if (now.key === blockRecord.nextFiles?.asked?.key && !readsAny(node.index, movedPlaces))
          return []
        unkeep(node.index)
        if (instructionMode) {
          blockRecord.nextFiles = undefined
          return []
        }
        blockRecord.nextFiles = { asked: now, shown: { _tag: "Rendering" }, kept: undefined }
        return [node.index]
      })
      const idle = closing()
        ? []
        : Array.from(nextRenders, ([index]) => index).filter(
            (index) => records.get(index)?.nextFiles?.asked === undefined,
          )
      return [...asking, ...idle]
    })

  const renderNextFilesFor = (index: number): Effect.Effect<void> =>
    Effect.suspend(() => {
      const asked = records.get(index)?.nextFiles?.asked
      if (asked === undefined || trust._tag === "Untrusted") return Effect.void
      const { runner } = trust
      return Effect.gen(function* () {
        const last = records.get(index)?.nextFilesStarted
        const wait =
          last === undefined
            ? 0
            : last + LIMITS.viewDataEveryMillis - (yield* Clock.currentTimeMillis)
        if (wait > 0) yield* Effect.sleep(wait)
        const starting = records.get(index)
        if (starting !== undefined) starting.nextFilesStarted = yield* Clock.currentTimeMillis
        const held = yield* Scope.fork(scope)
        let taken = false
        yield* Effect.gen(function* () {
          const read = yield* Effect.result(
            Effect.gen(function* () {
              const slot = slotAt.get(index)
              const refused =
                slot === undefined
                  ? undefined
                  : sensitiveNameRefusal(slot, asked.block, asked.props, asked.reads)
              if (refused !== undefined) return yield* refused
              const folder = yield* Scope.provide(runner.makeRenderFolder(rendersFolder), held)
              const paths = yield* runner.resolve(
                asked.at,
                asked.named,
                asked.block.repository?.path,
              )
              const output = yield* outputOf(paths)
              yield* runner.renderOutput(asked.block, asked.props, asked.reads, folder)
              const owned = ownedIn(asked.written, output)
              const files = yield* runner.readNextFiles(
                folder,
                output,
                owned,
                wasCut(asked.written, output),
              )
              return { folder, output, owned, ...cutIn(asked.written, output), read: files }
            }),
          )
          yield* update(() => {
            const now = records.get(index)?.nextFiles
            if (now?.asked !== asked) return
            if (Result.isFailure(read)) {
              settleReadsChanged(index, undefined)
              now.shown = { _tag: "Failed", message: renderFailure(read.failure) }
              return
            }
            const version = newNextFilesVersion()
            const render: KeptRender = { key: asked.key, version, scope: held, ...read.success }
            turnSeed(index, asked.written, {
              output: read.success.output,
              files: read.success.owned,
              kept: NOTHING_KEPT,
              ...cutIn(asked.written, read.success.output),
            })
            settleRead(index, render)
            now.kept = render
            now.shown = { _tag: "Rendered", version }
            taken = true
          })
        }).pipe(Effect.onExit(() => (taken ? Effect.void : Scope.close(held, Exit.void))))
        const shown = records.get(index)?.nextFiles?.shown
        if (taken && shown?._tag === "Rendered")
          yield* Effect.forkIn(autoAccept(index, shown.version), scope)
      })
    })

  const readyForPerson = (slot: Slot): boolean =>
    trust._tag === "Trusted" && !keptDone(slot, statusOf(slot))

  const autoAcceptable = (slot: Slot): boolean => {
    const since = records.get(slot.index)?.readsChanged
    return (
      runAt(slot.index)?.state._tag === "Done" &&
      since !== undefined &&
      since.by.has("person") &&
      !since.by.has("agent") &&
      Option.exists(slot.runnable, ({ node }) => node.block.question === undefined) &&
      readyForPerson(slot)
    )
  }

  const autoAccepts = (slot: Slot, version: NextFilesVersion): boolean => {
    const shown = records.get(slot.index)?.nextFiles?.shown
    return shown?._tag === "Rendered" && shown.version === version && autoAcceptable(slot)
  }

  const acceptRun = (slot: Slot, accepts: Accepts): Effect.Effect<void> => {
    if (Option.isNone(slot.runnable)) return Effect.void
    const runnable = slot.runnable.value
    return Effect.suspend(() => {
      if (!takeKept(slot.index, accepts.kept)) return Effect.void
      const read = runReadsOf(slot, runnable)
      return start(slot, runnable, undefined, undefined, accepts, "person", read).pipe(
        Effect.onExit((exit) =>
          Exit.isSuccess(exit) ? Effect.void : Scope.close(accepts.kept.scope, Exit.void),
        ),
        Effect.asVoid,
      )
    })
  }

  const autoAccept = (index: number, version: NextFilesVersion): Effect.Effect<void> =>
    lock.withPermit(
      Effect.gen(function* () {
        const slot = slotAt.get(index)
        if (closing() || slot === undefined || !autoAccepts(slot, version)) return
        if (!(yield* options.autoAccept)) return
        const again = yield* keptAgain(slot)
        if (again === undefined || !autoAccepts(slot, again.version)) return
        const policy = yield* options.editedFiles
        const accepts = acceptsOf(index, again, policy)
        if (!writesBeyond(again.read, accepts.left)) return
        yield* acceptRun(slot, accepts)
      }),
    )

  const autoAcceptShown = Effect.suspend(() =>
    Effect.forEach(
      slots.flatMap((slot) => {
        const shown = records.get(slot.index)?.nextFiles?.shown
        return shown?._tag === "Rendered" ? [{ index: slot.index, version: shown.version }] : []
      }),
      ({ index, version }) => autoAccept(index, version),
      { discard: true },
    ),
  )

  const editedFilesChanged = (from: EditedFiles): Effect.Effect<void> =>
    Effect.forEach(
      slots,
      (slot) =>
        lock.withPermit(
          Effect.gen(function* () {
            if (closing()) return
            const again = yield* keptAgain(slot)
            const renewed =
              again === undefined
                ? undefined
                : yield* update((): KeptRender | undefined => {
                    const held = records.get(slot.index)?.nextFiles
                    return held?.kept === again
                      ? renewKept(slot.index, held, { ...again, version: newNextFilesVersion() })
                      : undefined
                  })
            const policy = yield* options.editedFiles
            const holding = new Set(from === "ask" ? records.get(slot.index)?.held.keys() : [])
            if (
              renewed !== undefined &&
              policy === "template" &&
              holding.size > 0 &&
              records.get(slot.index)?.readsChanged?.by.has("agent") !== true &&
              runAt(slot.index)?.state._tag === "Done" &&
              !(yield* options.instructionMode) &&
              readyForPerson(slot)
            )
              yield* acceptRun(slot, acceptsOf(slot.index, renewed, policy, holding))
            const blockRecord = records.get(slot.index)
            if (policy !== "ask" && blockRecord !== undefined) blockRecord.held = NOTHING_KEPT
          }),
        ),
      { discard: true },
    )

  const loggedShown = (): ReadonlyArray<ShownView> =>
    Array.from(records.values())
      .flatMap(({ shownLogged }) => (shownLogged === undefined ? [] : [shownLogged]))
      .sort((a, b) => a.index - b.index)

  const drawnTicks = (): ReadonlyMap<TickKey, boolean> =>
    new Map([...loggedShown().flatMap((shown) => [...shownTickedItems(shown)]), ...authoredTicks])

  const authoredTickOf = (tick: TickKey): boolean | undefined => drawnTicks().get(tick)

  const viewTicks = (): Pick<SessionView, "ticks"> => {
    const drawn = drawnTicks()
    const kept = Array.from(ticks).filter(([tick]) => drawn.has(tick))
    return kept.length === 0 ? {} : { ticks: Object.fromEntries(kept) }
  }

  const update = <A>(
    change: (emit: (event: EngineEvent) => void, at: DateTime.Utc) => A,
    by?: Origin,
  ): Effect.Effect<A> => Effect.map(updateLogged(change, by), ({ result }) => result)

  const updateLogged = <A>(
    change: (emit: (event: EngineEvent) => void, at: DateTime.Utc) => A,
    by?: Origin,
  ): Effect.Effect<{ readonly result: A; readonly sequence?: number }> =>
    Effect.clockWith((clock) =>
      Effect.zipWith(options.instructionMode, policyAndAccepting, (on, [policy, accepting]) => {
        instructionMode = on
        editedPolicy = policy
        autoAccepting = accepting
        const events: EngineEvent[] = []
        const emit = (event: EngineEvent) => {
          movedBy(event)
          events.push(event)
        }
        const at = DateTime.makeUnsafe(clock.currentTimeMillisUnsafe())
        const result = change(emit, at)
        events.push(...inOnePass(() => derivedOutputChanges()))
        const restarted = restarts(emit)
        const started = credentials.enter(startWith, emit)
        const asked = credentials.syncRows(emit, !instructionMode)
        const reread = viewDataToRead()
        noteReadsChanged(by)
        const rerenderFiles = nextFilesToRender()
        events.push(
          ...inOnePass(() => [
            ...approvalChanges(),
            ...askingChanges(),
            ...derivedOutputChanges(),
            ...shownChanges(),
            ...renewedApprovals(),
            ...linkedFieldChanges(),
            ...statusChanges(),
            ...finishedChanges(),
            ...heldChanges(),
            ...runbookOnDiskChanges(),
          ]),
        )
        const dropped = unkept
        unkept = []
        if (closeState === "closed")
          return {
            result,
            logged: false,
            started,
            asked: [],
            restarted,
            reread: [],
            rerenderFiles: [],
            dropped,
            last: lastLogged(),
          }
        logEvents(events, at)
        return {
          result,
          logged: events.length > 0,
          started,
          asked,
          restarted,
          reread,
          rerenderFiles,
          dropped,
          last: lastLogged(),
        }
      }),
    ).pipe(
      Effect.tap(({ logged }) => (logged ? PubSub.publish(changed, undefined) : Effect.void)),
      Effect.tap(() => persist),
      Effect.tap(({ restarted }) =>
        Effect.forEach(
          restarted,
          ([block, close]) =>
            Effect.forkIn(
              close.pipe(
                Effect.andThen(
                  update(() => {
                    startingOver.delete(block)
                  }),
                ),
                Effect.andThen(PubSub.publish(changed, undefined)),
              ),
              scope,
            ),
          { discard: true },
        ),
      ),
      Effect.tap(({ started }) =>
        started.length === 0 || trust._tag === "Untrusted"
          ? Effect.void
          : credentials.begin(started, trust.runner.openProvider),
      ),
      Effect.tap(() =>
        trust._tag === "Trusted" && !instructionMode ? checkResumed(trust.runner) : Effect.void,
      ),
      Effect.tap(({ asked }) => credentials.check(asked)),
      Effect.tap(({ reread }) =>
        Effect.sync(() => {
          for (const index of reread) startViewRead(index, readViewDataFor(index))
        }),
      ),
      Effect.tap(({ rerenderFiles }) =>
        Effect.sync(() => {
          for (const index of rerenderFiles) startNextRender(index, renderNextFilesFor(index))
        }),
      ),
      Effect.tap(({ dropped }) =>
        Effect.forEach(dropped, (held) => Scope.close(held, Exit.void), { discard: true }),
      ),
      Effect.map(({ result, last }) => ({ result, ...last })),
    )

  const sourceRunOf = (block: BlockId): SourceRun => {
    const slot = slots.find((candidate) => candidate.id === block)
    const status = slot === undefined ? undefined : statusOf(slot)
    if (slot !== undefined && status?._tag === "Done")
      return { _tag: "Done", outputs: outputsPublished(slot) ?? new Map() }
    const kept = slot === undefined ? undefined : keptAt(slot.index)
    if (kept !== undefined) return { _tag: "Done", outputs: kept }
    return status?._tag === "Failed" ? { _tag: "Failed" } : { _tag: "Pending" }
  }

  const store = makeCredentialStore(credentialSlots.map((slot) => slot.id))
  const credentials = makeCredentials(credentialSlots, {
    update,
    unlocked: (work) =>
      Effect.acquireUseRelease(
        lock.release(1),
        () => work,
        () => lock.take(1),
      ),
    usersOf: (block) => {
      const slot = slots.find((candidate) => candidate.id === block)
      return slot === undefined ? [] : usersRunning(slot)
    },
    closing,
    sourceRun: sourceRunOf,
    sourceEnded: (block) =>
      Effect.scoped(
        Effect.gen(function* () {
          const wake = yield* PubSub.subscribe(changed)
          for (;;) {
            const run = sourceRunOf(block)
            if (run._tag !== "Pending") return run
            yield* PubSub.take(wake)
          }
        }),
      ),
    scope,
    stateFolder: options.stateFolder,
    environmentNow: () => baseEnvironment,
    secrets: options.secrets,
    store,
    network: options.network,
    rereadTrust: options.rereadTrust,
    resuming: resume?.credentials ?? new Map(),
    secretsRead: credentialSecretsOf,
    roles: (block) => {
      const target = slots.find((candidate) => candidate.id === block)
      const credential = target === undefined ? undefined : credentialSlotAt.get(target.index)
      return credential === undefined ? [] : rolesOfCredential(credential)
    },
  })

  const suggestions = makeSuggestions(scope)

  const isCurrent = (run: Run) => runAt(run.slot.index) === run

  const holderOf = (run: Run): Slot | undefined => {
    for (const [index, held] of records) if (held.run === run) return slotAt.get(index)
    return undefined
  }

  const postNotice = (slot: Slot, notice: Notice, emit: (event: EngineEvent) => void) => {
    const blockRecord = recordAt(slot.index)
    blockRecord.notices = noticesWith(blockRecord.notices ?? [], notice)
    emit({ _tag: "NoticesChanged", block: slot.id })
  }

  const clearNotices = (slot: Slot, emit: (event: EngineEvent) => void) => {
    const blockRecord = recordAt(slot.index)
    if (blockRecord.notices === undefined) return
    blockRecord.notices = undefined
    emit({ _tag: "NoticesChanged", block: slot.id })
  }

  const sayPathNotRead = (run: Run, why: PathNotRead) =>
    update((emit, at) => {
      if (run.state._tag !== "Running") return
      run.log.push([logLine(at, "stderr", `${why.message} The run used the PATH from before.`)])
      const holder = holderOf(run)
      if (holder !== undefined) postNotice(holder, pathNotReadNotice(why), emit)
    })

  const checkRun = (run: Run, runner: Runner, env: RunEnv) =>
    Effect.gen(function* () {
      const { slot, state } = run
      if (state._tag !== "Done" || Option.isNone(slot.runnable)) return
      const { block, props } = slot.runnable.value.node
      const answer = yield* Effect.exit(
        runner.checkResumed(block, props, {
          env,
          repository: Option.map(state.repository, (ref) => ({
            ...ref,
            branch: Option.orElse(state.checkedOut, () => ref.branch),
          })),
          ...(run.findings === undefined ? {} : { findings: run.findings }),
          ...Option.match(repositoryFor(run.slot), {
            onNone: () => ({}),
            onSome: (namedRepository) => ({ namedRepository }),
          }),
        }),
      )
      if (Exit.isFailure(answer) || Option.isNone(answer.value)) return
      const found = answer.value.value
      yield* update((emit) => {
        const holder = holderOf(run)
        if (holder === undefined) return
        switch (found._tag) {
          case "Gone":
            emit({ _tag: "OutputsWithdrawn", block: holder.id })
            recordAt(holder.index).run = undefined
            break
          case "Changed":
            break
          default:
            Function.absurd(found)
        }
        postNotice(holder, found.notice, emit)
      })
    })

  const checkResumed = (runner: Runner): Effect.Effect<void> =>
    Effect.suspend(() => {
      const runsToCheck = new Set(
        Array.from(records.values()).flatMap(({ run }) => (run?.awaitsCheck === true ? [run] : [])),
      )
      if (runsToCheck.size === 0) return Effect.void
      for (const run of runsToCheck) run.awaitsCheck = false
      return Effect.flatMap(runBase, (base) => {
        const env: RunEnv = Object.fromEntries(base)
        return Effect.forEach(
          runsToCheck,
          (run) => Effect.forkIn(checkRun(run, runner, env), scope),
          {
            discard: true,
          },
        )
      })
    })

  const walkReads = (slot: Slot) => {
    const isForm = (index: number) => document.blocks[index]?.class === "form"
    const places = new Set([
      ...valueSourcesOf(slot.node),
      ...slot.readsOutputs.map((from) => from.index).filter(isForm),
    ])
    const sources = new Set<number>()
    /** The output names read of each block, by this one and by the forms it reads through. */
    const names = new Map<number, Set<string>>()
    const named = (index: number, keys: ReadonlySet<string>) =>
      names.set(index, new Set([...(names.get(index) ?? []), ...keys]))
    for (const place of places) {
      for (const { index, keys } of slotAt.get(place)?.readsOutputs ?? []) named(index, keys)
      const node = document.blocks[place]
      if (node !== undefined)
        for (const from of inputsReadBy(node, blockIndices)) places.add(from.index)
      const form = readFormAt(place)
      if (form === undefined) continue
      for (const [block, keys] of readByForm(form)) {
        const index = blockIndices.get(block)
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
        credentialSlotAt.has(index) ? credentials.stateOf(index) : outputsOfRun(runAt(index)),
      ),
    ]
  }

  const upstreamOf = (slot: Slot): ReadonlyArray<Upstream> => {
    const indices = new Set<number>()
    for (const { id: block } of slot.node.shared.envFrom ?? []) {
      const from = slots.find((candidate) => candidate.id === block)
      if (from !== undefined) indices.add(from.index)
    }
    for (const { index } of slot.readsOutputs) indices.add(index)
    for (const { target, blocker } of slot.waits)
      if (blocker.capability === "git-credential") indices.add(target)
    return Array.from(indices, (index) => ({
      credential: credentialSlotAt.has(index) ? credentials.stateOf(index) : undefined,
      roleIds: credentialSlotAt.has(index) ? Object.fromEntries(credentials.roleEnv(index)) : {},
      form: readFormAt(index),
    }))
  }

  const approvalWaits = (approval: ApprovalId): boolean =>
    Array.from(waitingRuns).some(
      (wait) => wait.approval === approval && !isStopped(wait) && !wait.second,
    )

  const holds = ({ approval, slot, asked }: Pending): boolean => {
    switch (asked._tag) {
      case "run":
        return approvalWaits(approval.approval)
          ? runAt(slot.index) === asked.run && copyFor(slot) === asked.copy
          : runHolds(slot, asked, sameForm)
      case "act":
        return (
          credentials.stateOf(slot.index) === asked.state &&
          (!movesReadyTarget(asked.action, asked.state) || usersRunning(slot).length === 0)
        )
      case "stop": {
        const { covers } = asked
        if (
          covers !== undefined &&
          !(waitingRuns.has(covers) && isLive(covers)) &&
          !(asked.action === "reset" && holdsPersons(slot))
        )
          return false
        const now = stopAsked(slot, asked.action)
        return (
          !hiddenAt(slot.index) &&
          now.run === asked.run &&
          now.state === asked.state &&
          now.submit === asked.submit &&
          now.markedDone === asked.markedDone
        )
      }
    }
  }

  const copyFor = (slot: Slot): number | undefined =>
    scriptBlocks.has(slot.index) ? copyVersion : undefined

  const stopAsked = (slot: Slot, action: StopAsked["action"]): StopAsked => {
    const { run, form, markedDone } = recordAt(slot.index)
    const covers = run?.state._tag === "Running" ? undefined : personsWait(slot.id)
    return {
      _tag: "stop",
      action,
      covers,
      run,
      state: run?.state._tag,
      submit: form?.submit,
      markedDone,
    }
  }

  const keepsPersons = (run: Run | undefined): boolean =>
    (run?.state._tag === "Running" || run?.state._tag === "Failed") &&
    Option.isSome(run.state.kept) &&
    run.keptBy !== "agent"

  /** What a reset would drop that a person started, submitted or marked. */
  const holdsPersons = (slot: Slot): boolean => {
    const { run, form, markedDone } = recordAt(slot.index)
    return (
      markedDone ||
      (run !== undefined && run.origin !== "agent") ||
      personsWait(slot.id) !== undefined ||
      keepsPersons(run) ||
      (form?.submit.state === "submitted" && form.submit.by !== "agent")
    )
  }

  const personAsked = (slot: Slot, subject?: string): boolean => {
    const asking = askingOf(slot.id)
    return (
      asking?.metByPerson === true && (subject === undefined || asking.question.subject === subject)
    )
  }

  const askToStop = (slot: Slot, action: StopAsked["action"]) =>
    options.opener === "person" && hiddenAt(slot.index)
      ? Effect.succeed({ _tag: "Refused", reason: { _tag: "Hidden" } } as const)
      : ask(slot, action, stopAsked(slot, action))

  const runHolds = (slot: Slot, asked: RunAsked, formsHold: SameForm): boolean => {
    const reads = readsOf(slot)
    return (
      runAt(slot.index) === asked.run &&
      copyFor(slot) === asked.copy &&
      reads.every((read, i) => {
        const then = asked.reads[i]
        return (
          read === then || (Array.isArray(read) && Array.isArray(then) && formsHold(read, then))
        )
      }) &&
      upstreamOf(slot).every((now, i) => {
        const then = asked.upstream[i]
        return (
          now.credential === then?.credential &&
          formsHold(now.form, then?.form) &&
          sameRecord(now.roleIds, then?.roleIds ?? {})
        )
      }) &&
      notReady(slot) === undefined &&
      !hiddenAt(slot.index)
    )
  }

  const runAsked = (
    slot: Slot,
    runnable: Runnable,
    answer: Answer | undefined,
    nextFilesVersion: NextFilesVersion | undefined,
  ): RunAsked => ({
    _tag: "run",
    runnable,
    run: runAt(slot.index),
    reads: readsOf(slot),
    upstream: upstreamOf(slot),
    answer,
    nextFilesVersion,
    copy: copyFor(slot),
  })

  const unasked = (held: Asking): EngineEvent => {
    settle(held)
    return { _tag: "QuestionChanged", block: held.slot.id }
  }

  const askingChanges = (): ReadonlyArray<EngineEvent> => {
    const dropped = withdrawnByReload.flatMap(askingIn)
    withdrawnByReload = withdrawnByReload.filter((request) => {
      switch (request._tag) {
        case "Approval":
          return true
        case "Asking":
          return false
      }
    })
    return [
      ...dropped.map(unasked),
      ...askingsAsked().flatMap((held) =>
        runHolds(held.slot, held.asked, sameFormEntered) ? [] : [unasked(held)],
      ),
    ]
  }

  const withdrawAsking = (slot: Slot): Effect.Effect<boolean> =>
    update((emit) => {
      const held = askingOf(slot.id)
      if (held !== undefined) emit(unasked(held))
      return held !== undefined
    })

  const withdrawAsked = (slot: Slot, subject: string, asPerson: boolean): Effect.Effect<boolean> =>
    update((emit) => {
      const held = askingOf(slot.id)
      if (held?.question.subject === subject) {
        emit(unasked(held))
        return true
      }
      const request = requestOf(slot.id)
      if (!asPerson || request?._tag !== "Approval") return false
      if (request.pending.replaced?.asking.question.subject !== subject) return false
      const pending = { ...request.pending, replaced: undefined }
      recordAt(slot.index).request = { ...request, pending }
      return true
    })

  const questionMet = (slot: Slot, runnable: Runnable, runner: Runner) =>
    Effect.gen(function* () {
      const { block, props } = runnable.node
      const choices = block.question?.choices
      if (choices === undefined) return Option.none<Met>()
      const values = readsFor(slot).values
      const resolved = yield* Effect.option(
        runner.resolve(
          { roots, repository: repositoryFor(slot) },
          block.paths?.(props, values) ?? {},
          block.repository?.path,
        ),
      )
      if (Option.isNone(resolved)) return Option.none<Met>()
      const asked = yield* Effect.exit(
        runner.ask(block, props, { values, paths: resolved.value, roots }),
      )
      if (Exit.isFailure(asked)) return "unchecked" as const
      if (Option.isNone(asked.value)) return Option.none<Met>()
      const offered = yield* choicesOf(asked.value.value, choices)
      return Option.some<Met>({ question: shownQuestion(asked.value.value), choices: offered })
    }).pipe(
      Effect.timeoutOption(QUESTION_TIMEOUT),
      Effect.map(Option.getOrElse(() => "unchecked" as const)),
    )

  const askQuestion = (slot: Slot, { question, choices }: Met, origin: Origin, asked: RunAsked) =>
    update((emit): RunResult => {
      const blockRecord = recordAt(slot.index)
      const request = blockRecord.request
      let held: Extract<PersonRequest, { readonly _tag: "Asking" }> | undefined
      switch (request?._tag) {
        case "Approval":
          emit(dismissed(request.pending))
          held = request.pending.replaced
          break
        case "Asking":
          held = request
          break
        case undefined:
          break
        default:
          Function.absurd(request)
      }
      const shown: QuestionView = {
        subject: question.subject,
        ...(question.subjectLabel === undefined ? {} : { subjectLabel: question.subjectLabel }),
        heading: question.heading,
        message: question.message,
        choices: Arr.map(choices, choiceView),
        origin,
      }
      blockRecord.request = {
        _tag: "Asking",
        order: held?.order ?? nextRequestOrder++,
        asking: {
          question: shown,
          metByPerson: origin === "person" || held?.asking.metByPerson === true,
          slot,
          asked,
        },
      }
      // A request that took the question's place told clients it was gone.
      if (request?._tag !== "Asking" || !sameQuestion(request.asking.question, shown))
        emit({ _tag: "QuestionChanged", block: slot.id, question: shown })
      return { _tag: "Asked", subject: question.subject }
    })

  const dismissed = (held: Pending): EngineEvent => {
    settle(held)
    return { _tag: "ApprovalResolved", approval: held.approval.approval, approved: false }
  }

  /** Ends a request that ran nothing: the question it stood in for is the person's to answer. */
  const withdrawn = (held: Pending): ReadonlyArray<EngineEvent> => {
    const resolved = dismissed(held)
    const { replaced } = held
    if (
      replaced === undefined ||
      !runHolds(replaced.asking.slot, replaced.asking.asked, sameFormEntered)
    )
      return [resolved]
    const question: QuestionView = { ...replaced.asking.question, origin: "person" }
    recordAt(held.slot.index).request = { ...replaced, asking: { ...replaced.asking, question } }
    return [resolved, { _tag: "QuestionChanged", block: held.slot.id, question }]
  }

  const approvalChanges = (): ReadonlyArray<EngineEvent> => {
    const dropped = withdrawnByReload.flatMap(approvalIn)
    withdrawnByReload = withdrawnByReload.filter((request) => {
      switch (request._tag) {
        case "Approval":
          return false
        case "Asking":
          return true
      }
    })
    return [
      ...dropped.map(dismissed),
      ...approvalsAsked().flatMap((held) => (holds(held) ? [] : withdrawn(held))),
    ]
  }

  const renewedApprovals = (): ReadonlyArray<EngineEvent> =>
    approvalsAsked().flatMap((held) =>
      held.approval.action !== "run" ||
      approvalWaits(held.approval.approval) ||
      ((held.approval.nextRunVersion === undefined ||
        records.get(held.slot.index)?.nextRun?.version === held.approval.nextRunVersion) &&
        (held.approval.nextFilesVersion === undefined ||
          keptVersion(held.slot) === held.approval.nextFilesVersion))
        ? []
        : withdrawn(held),
    )

  const withdraw = (slot: Slot, keepsQuestion: boolean): Effect.Effect<boolean> =>
    update((emit) => {
      const held = approvalOf(slot.id)
      if (held !== undefined) (keepsQuestion ? withdrawn(held) : [dismissed(held)]).forEach(emit)
      return held !== undefined
    })

  const denyAll = (emit: (event: EngineEvent) => void) => {
    for (const held of approvalsAsked()) withdrawn(held).forEach(emit)
    for (const held of askingsAsked()) {
      if (!held.metByPerson) emit(unasked(held))
      else if (held.question.origin === "agent") {
        const question: QuestionView = { ...held.question, origin: "person" }
        const blockRecord = recordAt(held.slot.index)
        if (blockRecord.request?._tag === "Asking")
          blockRecord.request = { ...blockRecord.request, asking: { ...held, question } }
        emit({ _tag: "QuestionChanged", block: held.slot.id, question })
      }
    }
  }

  const ask = (slot: Slot, action: Approval["action"], asked: Pending["asked"]) => {
    if (options.opener === "agent") return Effect.succeed(OPENED_BY_AGENT)
    return Effect.map(
      update((emit) => {
        const blockRecord = recordAt(slot.index)
        const request = blockRecord.request
        let replaced: Pending["replaced"]
        switch (request?._tag) {
          case "Approval": {
            const held = request.pending
            if (sameAsked(held.asked, asked)) return held.approval.approval
            replaced = held.replaced
            emit(dismissed(held))
            break
          }
          case "Asking":
            if (request.asking.metByPerson) replaced = request
            emit(unasked(request.asking))
            break
          case undefined:
            break
          default:
            Function.absurd(request)
        }
        const nextRunVersion =
          asked._tag === "run" ? records.get(slot.index)?.nextRun?.version : undefined
        const nextFilesVersion = asked._tag === "run" ? asked.nextFilesVersion : undefined
        const choice =
          asked._tag === "run" && asked.answer !== undefined
            ? asked.runnable.node.block.question?.choices.find(
                ({ key }) => key === asked.answer?.choice,
              )
            : undefined
        const approval: Approval = {
          approval: decodeApprovalId(crypto.randomUUID()),
          block: slot.id,
          action,
          ...(nextRunVersion === undefined ? {} : { nextRunVersion }),
          ...(choice?.does === undefined
            ? {}
            : { answer: { choice: choice.key, does: choice.does } }),
          ...(asked._tag === "act"
            ? targetOf(asked.action, credentials.shown(slot.index, asked.state))
            : {}),
          ...(nextFilesVersion === undefined ? {} : { nextFilesVersion }),
        }
        blockRecord.request = {
          _tag: "Approval",
          order: nextRequestOrder++,
          pending: { approval, slot, replaced, asked },
        }
        emit({ _tag: "ApprovalRequested", approval })
        return approval.approval
      }),
      (approval) => ({ _tag: "AwaitingApproval", approval }) as const,
    )
  }

  const asksApproval = (origin: Origin, command: string): Effect.Effect<boolean, Forbidden> => {
    switch (origin) {
      case "person":
        return Effect.succeed(false)
      case "agent":
        return Effect.flatMap(options.agents, (agents) =>
          agents.access
            ? Effect.succeed(agents.confirm)
            : Effect.fail(new Forbidden({ command, origin, reason: "agentAccessOff" })),
        )
    }
  }

  const takenNow = (request: InstructionModeRequest): Effect.Effect<void, InstructionModeOn> =>
    takenInInstructionMode(request)
      ? Effect.void
      : Effect.flatMap(options.instructionMode, (on) =>
          on ? Effect.fail(new InstructionModeOn({ command: request._tag })) : Effect.void,
        )

  const outputsPublished = (slot: Slot): ReadonlyMap<string, Held<string>> | undefined =>
    world === "now" ? outputsLogged(slot) : outputsInWorld(slot)

  const outputsLogged = (slot: Slot): ReadonlyMap<string, Held<string>> | undefined =>
    outputsOfRun(runAt(slot.index)) ?? records.get(slot.index)?.published

  const outputsInWorld = (slot: Slot): ReadonlyMap<string, Held<string>> | undefined =>
    inOnePass(({ published }) => {
      if (!published.has(slot.index)) {
        published.set(slot.index, undefined)
        published.set(
          slot.index,
          typeof world === "object" ? derivedAsAsked(slot, world) : derivedOnceTrusted(slot),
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
    const credential = credentialSlotAt.get(slot.index)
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

  /** Logs the run's lines not yet sent. */
  const flush = (run: Run, emit: (event: EngineEvent) => void) => {
    const start = Math.max(run.flushed, run.log.start())
    const lines = run.log.slice(start)
    run.flushed = run.log.end()
    if (!isCurrent(run)) return
    for (const [at, batch] of batches(lines, lineChars, LIMITS.maxLogBatchChars))
      emit({ _tag: "LogLines", block: run.slot.id, run: run.id, offset: start + at, lines: batch })
  }

  const holdOutput = (
    state: Running,
    runnable: Runnable,
    key: string,
    value: string,
    marked: boolean,
    lines: LogLine[],
    at: DateTime.Utc,
  ) => {
    const decl = Object.hasOwn(runnable.outputs, key) ? runnable.outputs[key] : undefined
    if (decl === undefined)
      lines.push(
        logLine(at, "stderr", `Output "${said(key)}" was dropped: the block does not declare it.`),
      )
    else state.outputs.set(key, hold(decl.sensitive || marked, value))
  }

  const recordWrote = (run: Run, runnable: Runnable, wrote: RunWrote) =>
    update((_, at) => {
      const state = run.state
      if (state._tag !== "Running") return
      const lines: LogLine[] = []
      for (const [key, { value, marked }] of wrote.outputs)
        holdOutput(state, runnable, key, Redacted.value(value), marked, lines, at)
      for (const [name, value] of wrote.env) state.env.set(name, value)
      run.log.push(lines)
    })

  const leaveRepositoryOn = (run: Run, branch: string) =>
    update(() => {
      const owner = repositoryRunOf(run.slot)
      if (run.state._tag !== "Running" || owner?.state._tag !== "Done") return
      if (Option.isSome(owner.state.repository))
        owner.state = { ...owner.state, checkedOut: Option.some(branch) }
    })

  const record = (
    run: Run,
    runnable: Runnable,
    batch: ReadonlyArray<TaskEvent<string, unknown>>,
  ) => {
    const left = Arr.findLast(batch, (event) =>
      event._tag === "CheckedOut" ? Option.some(event.branch) : Option.none(),
    )
    return Effect.andThen(
      recordRunning(run, runnable, batch),
      runnable.node.block.repository === undefined && Option.isSome(left)
        ? leaveRepositoryOn(run, left.value)
        : Effect.void,
    )
  }

  const recordRunning = (
    run: Run,
    runnable: Runnable,
    batch: ReadonlyArray<TaskEvent<string, unknown>>,
  ) =>
    updateRunning((emit, at) => {
      const state = run.state
      if (state._tag !== "Running") return
      const lines: LogLine[] = []
      const files: FileChange[] = []
      for (const event of batch) {
        switch (event._tag) {
          case "Log":
            lines.push(logLine(at, event.stream, event.line, event.cut))
            break
          case "Output":
            holdOutput(state, runnable, event.key, event.value, false, lines, at)
            break
          case "File":
            files.push({ path: event.path, change: event.change })
            break
          case "Warning":
            state.warned = true
            lines.push(logLine(at, "stderr", event.message))
            break
          case "ExitWarning":
            state.warned = true
            state.exitCode = event.exitCode
            break
          case "Findings": {
            const kept = keptFindings(runnable.node.block, event.findings)
            run.findings = Result.getOrUndefined(kept)
            if (Result.isFailure(kept)) lines.push(logLine(at, "stderr", kept.failure))
            break
          }
          case "CheckedOut":
            if (runnable.node.block.repository !== undefined)
              state.branch = Option.some(event.branch)
            break
        }
      }
      run.log.push(lines)
      touched(run, files, emit)
    })

  const touched = (
    run: Run,
    changes: ReadonlyArray<FileChange>,
    emit: (event: EngineEvent) => void,
  ) => {
    const listed = changes.filter(({ path: file, change }) => {
      if (!run.files.has(file) && run.files.size >= LIMITS.maxRunFiles) {
        run.filesTruncated = true
        return false
      }
      run.files.set(file, change)
      return true
    })
    if (listed.length > 0 && isCurrent(run))
      emit({ _tag: "FilesChanged", block: run.slot.id, files: listed })
  }

  const recordCopied = (run: Run, { changes, truncated, links }: Copied) =>
    update((emit, at) => {
      if (run.state._tag !== "Running") return
      if (truncated) run.filesTruncated = true
      run.log.push(
        links.map((link) =>
          logLine(
            at,
            "stderr",
            `Runbooks did not copy ${saidPath(link)} from $GENERATED_FILES: it is a symbolic link.`,
          ),
        ),
      )
      touched(run, changes, emit)
    })

  const finish = (run: Run, exit: Exit.Exit<void, TaskError>) =>
    update((emit, at) => {
      const state = run.state
      if (state._tag !== "Running") return
      flush(run, emit)
      if (Exit.isSuccess(exit)) {
        const outcome = state.warned ? "warning" : "success"
        if (finishesSessionWith(outcome)) finishBy(run.slot, at)
        run.state = {
          _tag: "Done",
          outcome,
          ...(state.exitCode === undefined ? {} : { exitCode: state.exitCode }),
          outputs: state.outputs,
          env: state.env,
          repository: Option.map(state.repository, (folder) => ({
            block: run.slot.id,
            path: folder,
            remoteUrl: Option.none(),
            branch: state.branch,
            ...unlistedIf(run.slot),
          })),
          checkedOut: Option.none(),
        }
        run.fromEarlierRun = false
        if (isCurrent(run))
          emit({
            _tag: "OutputsPublished",
            block: run.slot.id,
            outputs: outputsView(state.outputs),
          })
      } else {
        const error = taskErrorOf(exit.cause)
        const kept = error._tag === "TaskCancelled" ? state.kept : Option.none()
        run.state = { _tag: "Failed", error, kept }
        run.fromEarlierRun &&= Option.isSome(kept)
        if (Option.isSome(kept) && isCurrent(run))
          emit({ _tag: "OutputsPublished", block: run.slot.id, outputs: outputsView(kept.value) })
      }
    }, run.origin)

  const envSourcesFor = (
    slot: Slot,
    roleIds: ReadonlyMap<BlockId, ReadonlyMap<string, string>>,
  ): Effect.Effect<ReadonlyArray<EnvSource>> =>
    Effect.forEach(slot.node.shared.envFrom ?? [], ({ id: block }) => {
      const target = slots.find((candidate) => candidate.id === block)
      const credential = target === undefined ? undefined : credentialSlotAt.get(target.index)
      const roles = roleIds.get(block)
      if (target !== undefined && credential !== undefined && roles !== undefined)
        return Effect.succeed(
          credentialSource(block, credential.block, credentials.handle(target.index), roles),
        )
      const state = target === undefined ? undefined : runAt(target.index)?.state
      return state?._tag === "Done"
        ? Effect.succeed(taskSource(block, state.env))
        : bugInRunbooks(`the envFrom source ${block} was not done when a run started`)
    })

  const gitCredentialFor = (
    slot: Slot,
  ): Effect.Effect<Option.Option<GitCredentialRef>, TaskFailed> => {
    const wait = slot.waits.find(({ blocker }) => blocker.capability === "git-credential")
    const credential = wait === undefined ? undefined : credentialSlotAt.get(wait.target)
    const map = credential?.block.gitCredential
    if (wait === undefined || credential === undefined || map === undefined)
      return Effect.succeed(Option.none())
    const block = credential.id
    return credentials.handle(wait.target).env.pipe(
      Effect.mapError((error) => credentialFailed(block, error, "its git credential")),
      Effect.map(({ values }) => {
        const given = values.filter(({ to }) => to.includes("env"))
        return Option.map(map(new Map(given.map(({ name, value }) => [name, value]))), (ref) => ({
          block,
          ...ref,
        }))
      }),
    )
  }

  const conflictWarning = (slot: Slot, { name, earlier, later, removed }: EnvConflict) =>
    new ConfigWarning({
      code: "envConflict",
      message: removed
        ? `${name} from ${earlier} is left out, as ${later}, later in envFrom, sets its own login and gives no ${name}.`
        : `${name} is set by both ${earlier} and ${later} in envFrom. The run gets ${later}'s, the later one.`,
      location: {
        file: document.file,
        span: slot.node.span,
        block: saidBlock({
          tag: slot.node.tag,
          ...(slot.node.idAsWritten === undefined ? {} : { id: slot.node.idAsWritten }),
        }),
        prop: "envFrom",
      },
    })

  const runEnv = (
    run: Run,
    runnable: Runnable,
    sources: ReadonlyArray<EnvSource>,
    reads: TaskReads,
    sensitive: ReadonlySet<string>,
  ) =>
    runnable.node.block.effects.includes("process")
      ? Effect.gen(function* () {
          const notRead = yield* runnable.node.block.freshPath === true
            ? freshPath
            : Effect.succeedNone
          if (Option.isSome(notRead)) yield* sayPathNotRead(run, notRead.value)
          const own = yield* ownEnv(run.slot.node.shared.env ?? {}, reads)
          const base = yield* runBase
          const { env, givenBy, conflicts } = yield* buildRunEnv({ base, sources, own, sensitive })
          if (conflicts.length > 0)
            yield* update((emit) => {
              for (const conflict of conflicts)
                emit({ _tag: "Warning", warning: conflictWarning(run.slot, conflict) })
            })
          return { env, envSources: givenBy }
        })
      : Effect.succeed<RunEnvBuilt>({ env: {}, envSources: new Map() })

  const task = (
    run: Run,
    runnable: Runnable,
    runScope: Scope.Closeable,
    at: RunRoots,
    reads: TaskReads,
    sensitive: ReadonlySet<string>,
    sources: ReadonlyArray<EnvSource>,
    runner: Runner,
    answer: string | undefined,
    fails: TaskFailed | undefined,
    rendering: {
      readonly written: Written | undefined
      readonly accepts: Accepts | undefined
    },
    earlierFindings: Schema.Json | undefined,
  ) => {
    const flushEvery = Effect.forever(
      Effect.andThen(
        Effect.sleep(LOG_FLUSH_INTERVAL),
        updateRunning((emit) => flush(run, emit)),
      ),
    )
    const { block, props } = runnable.node
    return Effect.scopedWith((held) =>
      Effect.gen(function* () {
        if (fails !== undefined) return yield* fails
        yield* Effect.forkChild(flushEvery)
        const built = yield* runEnv(run, runnable, sources, reads, sensitive)
        const repositoryBlock = run.slot.waits.find(
          ({ blocker }) => blocker.capability === "repository",
        )?.blocker.block
        if (repositoryBlock !== undefined && Option.isNone(at.repository))
          return yield* new TaskFailed({
            message: `The block ${repositoryBlock}, which this block names as its repository, made no repository, so nothing of this block's ran.`,
          })
        const gitCredential = yield* gitCredentialFor(run.slot)
        const named = block.paths?.(props, reads.values) ?? {}
        const paths = yield* runner.resolve(at, named, block.repository?.path)
        if (block.repository !== undefined && run.state._tag === "Running")
          run.state.repository = Option.fromUndefinedOr(paths[block.repository.path])
        const files = block.effects.includes("process")
          ? yield* Scope.provide(runner.makeRunFiles, held)
          : undefined
        const writing =
          block.renderOutput === undefined
            ? undefined
            : yield* renderedFor(block, props, reads, paths, rendering, held, runner, run)
        const input = taskInput(
          at,
          reads,
          files === undefined
            ? built
            : { ...built, env: withReserved(built.env, { ...files, ...repoFiles(at) }) },
          paths,
          gitCredential,
          answer,
          writing?.rendered,
          earlierFindings,
        )
        const ran = yield* Effect.exit(
          Stream.runForEachArray(runner.start(block, props, input, held), (batch) =>
            record(run, runnable, batch),
          ).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (writing === undefined) return
                const before = run.written
                run.written = writing.written
                const elsewhere = recordAt(run.slot.index).keptElsewhere
                elsewhere.delete(writing.written.output)
                if (
                  before !== undefined &&
                  "output" in before &&
                  before.output !== writing.written.output &&
                  before.kept.size > 0
                )
                  elsewhere.set(before.output, before.kept)
              }),
            ),
          ),
        )
        if (files !== undefined && planIsRead(ran)) {
          const plan = yield* runner.readPlan(files)
          run.plan = Option.match(plan, {
            onNone: () => undefined,
            onSome: (summary) => ({ summary: fitPlan(summary, LIMITS.maxPlanChars) }),
          })
        }
        yield* ran
        if (files !== undefined) {
          const wrote = yield* runner.readRunFiles(files)
          const copied = yield* runner
            .copyGenerated(files.GENERATED_FILES, at.roots.generated)
            .pipe(
              Effect.catchTag("CopyFailed", ({ failure, copied: some }) =>
                Effect.andThen(recordCopied(run, some), Effect.fail(failure)),
              ),
            )
          yield* recordWrote(run, runnable, wrote)
          yield* recordCopied(run, copied)
        }
      }),
    ).pipe(
      Effect.onExit((exit) => Effect.andThen(finish(run, exit), Scope.close(runScope, Exit.void))),
    )
  }

  const renderedFor = (
    block: TaskOf<AnyBlock>,
    props: unknown,
    reads: TaskReads,
    paths: Readonly<Record<string, string>>,
    rendering: {
      readonly written: Written | undefined
      readonly accepts: Accepts | undefined
    },
    held: Scope.Scope,
    runner: Runner,
    run: Run,
  ): Effect.Effect<{ readonly rendered: RenderedOutput; readonly written: Owning }, TaskError> =>
    Effect.gen(function* () {
      const { accepts } = rendering
      if (accepts !== undefined) {
        const { kept } = accepts
        const { left } = accepts
        const writes = (at: string) => !left.has(at)
        return {
          rendered: {
            folder: kept.folder,
            files: kept.read.writes.filter(writes),
            removed: kept.read.removed.filter(writes),
          },
          written: {
            output: kept.output,
            files: ownedAfter(kept.owned, kept.read, left),
            kept: keptAfter(accepts.keeps, left),
            ...(left.size > 0 && kept.cut === true ? { cut: true as const } : {}),
          },
        }
      }
      const output = yield* outputOf(paths)
      const owned = ownedIn(rendering.written, output)
      const cut = cutIn(rendering.written, output)
      turnSeed(run.slot.index, rendering.written, {
        output,
        files: owned,
        kept: NOTHING_KEPT,
        ...cut,
      })
      const folder = yield* Scope.provide(runner.makeRenderFolder(rendersFolder), held)
      yield* runner.renderOutput(block, props, reads, folder)
      const read = yield* runner.readNextFiles(
        folder,
        output,
        owned,
        wasCut(rendering.written, output),
      )
      return {
        rendered: {
          folder,
          files: [...new Set([...read.rendered.keys(), ...read.writes])],
          removed: read.removed,
        },
        written: { output, files: ownedAfter(owned, read, new Set()), kept: NOTHING_KEPT },
      }
    })

  const notClosing = Effect.suspend(() =>
    closing() ? Effect.fail(new UnknownSession({ session: id })) : Effect.void,
  )

  const taskSlot = (block: BlockId) =>
    Effect.flatMap(byId(block), (slot) =>
      slot.node.class === "task"
        ? Effect.succeed(slot)
        : Effect.fail(new WrongClass({ block, class: slot.node.class, expected: ["task"] })),
    )

  const formOrTaskSlot = (block: BlockId) =>
    Effect.flatMap(byId(block), (slot) => {
      switch (slot.node.class) {
        case "form":
        case "task":
          return Effect.succeed(slot)
        case "display":
        case "credential":
          return Effect.fail(
            new WrongClass({ block, class: slot.node.class, expected: ["form", "task"] }),
          )
      }
    })

  const noForm = (slot: Slot): string =>
    slot.node._tag === "Misconfigured"
      ? `The block's configuration has errors, so it holds no values: ${slot.node.errors.map((e) => e.message).join(" ")}`
      : "The block has no form."

  const changeForm = (
    slot: Slot,
    held: BlockForm,
    form: Form,
    emit: (event: EngineEvent) => void,
  ) => {
    const before = held.now
    held.now = form
    const sources = formSourcesOf(slot.index)
    const fields = fieldViews(form, sources)
    const shown = recordAt(slot.index).fieldsLogged ?? fieldViews(before, sources)
    if (!sameFields(shown, fields)) logFields(slot, fields, emit)
  }

  const heldAfterAccept = (held: Keeps, { kept, left, keeping, only }: Accepts): Keeps =>
    only === undefined
      ? heldLeft(kept.read, left, keeping)
      : new Map([...held].filter(([at]) => !only.has(at)))

  const runReadsOf = (slot: Slot, runnable: Runnable) => {
    const at: RunRoots = { roots, repository: repositoryFor(slot) }
    const reads = readsFor(slot)
    return {
      at,
      reads,
      // A throw from the block is raised in `start`, where the taken render is let go.
      refused: Result.try(() =>
        sensitiveNameRefusal(slot, runnable.node.block, runnable.node.props, reads),
      ),
      sensitive: sensitiveNames(slot.node.shared.env ?? {}, referenceReaderOf(slot)),
      roleIds: new Map(
        (slot.node.shared.envFrom ?? []).flatMap(({ id: block }) => {
          const index = blockIndices.get(block)
          return index !== undefined && credentialSlotAt.has(index)
            ? [[block, credentials.roleEnv(index)] as const]
            : []
        }),
      ),
    }
  }

  const moveStop = (slot: Slot, started: WaitingRun | undefined): void => {
    const blockRecord = recordAt(slot.index)
    const { request } = blockRecord
    if (request?._tag !== "Approval") return
    const { asked } = request.pending
    if (asked._tag === "stop" && asked.covers !== undefined && asked.covers === started)
      blockRecord.request = {
        ...request,
        pending: { ...request.pending, asked: stopAsked(slot, asked.action) },
      }
  }

  const start = (
    slot: Slot,
    runnable: Runnable,
    answer: string | undefined,
    fails: TaskFailed | undefined,
    accepts: Accepts | undefined,
    origin: Origin,
    read: ReturnType<typeof runReadsOf>,
    wait?: WaitingRun,
  ) =>
    Effect.gen(function* () {
      if (trust._tag === "Untrusted")
        return yield* bugInRunbooks("a block was ready in an untrusted session")
      const { runner } = trust
      const previous = runAt(slot.index)
      const wrote = wroteAt(slot.index)
      const { at, reads, sensitive, roleIds } = read
      const refused = fails ?? Result.getOrThrow(read.refused)
      const sources = yield* envSourcesFor(slot, roleIds)
      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const runScope = yield* Scope.fork(scope)
          if (accepts !== undefined)
            yield* Scope.addFinalizer(runScope, Scope.close(accepts.kept.scope, Exit.void))
          const run: Run = {
            id: decodeRunId(crypto.randomUUID()),
            slot,
            log: makeWindow(RUN_LOG),
            flushed: 0,
            files: new Map(),
            filesTruncated: false,
            findings: undefined,
            plan: undefined,
            awaitsCheck: false,
            written: wrote?.written,
            origin,
            keptBy: outputsByOf(previous),
            fromEarlierRun: previous?.fromEarlierRun === true,
            state: {
              _tag: "Running",
              scope: runScope,
              outputs: new Map(),
              env: new Map(),
              warned: false,
              exitCode: undefined,
              repository: Option.none(),
              branch: Option.none(),
              kept: Option.fromUndefinedOr(outputsOfRun(previous)),
            },
          }
          yield* update((emit) => {
            if (outputsOfRun(previous) !== undefined)
              emit({ _tag: "OutputsWithdrawn", block: slot.id })
            const blockRecord = recordAt(slot.index)
            blockRecord.run = run
            blockRecord.wrote = undefined
            blockRecord.wroteNothing = false
            if (accepts !== undefined) blockRecord.held = heldAfterAccept(blockRecord.held, accepts)
            if (
              accepts === undefined ||
              [...accepts.left].every((path) => accepts.keeping.has(path))
            )
              blockRecord.readsChanged = undefined
            else if (blockRecord.readsChanged !== undefined)
              blockRecord.readsChanged = { ...blockRecord.readsChanged, ranSince: true }
            clearNotices(slot, emit)
            for (const other of waitingRuns)
              if (other !== wait && other.block === slot.id && other.startsItself)
                other.second = true
            moveStop(slot, wait)
          })
          yield* Effect.forkIn(
            task(
              run,
              runnable,
              runScope,
              at,
              reads,
              sensitive,
              sources,
              runner,
              answer,
              refused,
              { written: wrote?.written, accepts },
              previous?.findings,
            ),
            runScope,
            {
              startImmediately: true,
            },
          )
          return { _tag: "Started", run: run.id } as const
        }),
      )
    })

  const earlierSubmits = (wait: WaitingRun): ReadonlyArray<WaitingRun> => {
    const waiting = Array.from(waitingRuns)
    return waiting
      .slice(0, waiting.indexOf(wait))
      .filter((other) => other.block === wait.block && other.submit !== undefined && isLive(other))
  }

  const submit = (
    slot: Slot,
    origin: Origin,
    nextRunVersion: NextRunVersion | undefined,
    wait: WaitingRun,
  ) =>
    Effect.gen(function* () {
      if (wait.second) return { _tag: "Submitted" } as const
      if (slot.node._tag === "Misconfigured")
        return { _tag: "Refused", reason: { _tag: "Misconfigured" } } as const
      if (wait.values !== undefined && changedSincePress(slot, wait.values))
        return { _tag: "Refused", reason: { _tag: "ValueChanged" } } as const
      const reason = asPressed(
        wait,
        () =>
          notReady(slot) ??
          unsubmittedFor(slot, origin) ??
          reviewFor(slot, origin) ??
          nextRunChanged(slot, nextRunVersion),
      )
      if (reason !== undefined) return { _tag: "Refused", reason } as const
      yield* update(() => {
        const { form } = recordAt(slot.index)
        if (form === undefined) return
        const held = form.submit
        const overtaken = earlierSubmits(wait)
        // An agent's submit over a person's leaves the form theirs.
        const by =
          origin === "agent" && held.state === "submitted" && held.by !== "agent"
            ? held.by
            : (overtaken.find((other) => other.origin === "person")?.origin ?? origin)
        form.submit = { state: "submitted", last: wait.values?.entries ?? form.now, by }
        for (const other of overtaken) {
          other.second = true
          if (other.submit !== undefined) other.submit.wentThrough = true
          moveStop(slot, other)
        }
        if (wait.submit !== undefined) wait.submit.wentThrough = true
        moveStop(slot, wait)
      }, origin)
      return { _tag: "Submitted" } as const
    })

  const confirmedBy = (slot: Slot, form: Form, origin: Origin): Form => {
    switch (origin) {
      case "agent":
        return confirm(form, formSourcesOf(slot.index))
      case "person":
        return form
    }
  }

  const stop = (slot: Slot, outputs: "keep" | "drop") => {
    const run = runAt(slot.index)
    if (run?.state._tag !== "Running") return Effect.succeed(false)
    if (outputs === "drop") run.state.kept = Option.none()
    return Effect.as(Scope.close(run.state.scope, Exit.void), true)
  }

  const reset = (slot: Slot) =>
    Effect.andThen(
      stop(slot, "drop"),
      update((emit) => {
        const blockRecord = recordAt(slot.index)
        const { form, run } = blockRecord
        if (form !== undefined && form.submit.state !== "never")
          form.submit = { state: "reset", last: form.submit.last }
        clearNotices(slot, emit)
        if (blockRecord.markedDone) {
          blockRecord.markedDone = false
          emit(markedDoneChanged(slot))
        }
        blockRecord.viewData = undefined
        blockRecord.held = NOTHING_KEPT
        blockRecord.wroteNothing = false
        if (run === undefined) return
        if (outputsOfRun(run) !== undefined) emit({ _tag: "OutputsWithdrawn", block: slot.id })
        if (Option.exists(slot.runnable, ({ node }) => node.block.renderOutput !== undefined))
          blockRecord.wrote = wroteOf(run)
        blockRecord.run = undefined
      }),
    )

  const actionsOf = (slot: Slot, status: BlockStatus | undefined): ReadonlyArray<BlockAction> => {
    const values: ReadonlyArray<BlockAction> =
      formNowAt(slot.index) !== undefined ? ["setValues", "confirmValues"] : []
    switch (slot.node.class) {
      case "display":
        return []
      case "credential":
        return credentialSlotAt.has(slot.index) && credentials.taken(slot.index).length > 0
          ? ["credential"]
          : []
      case "form":
        return slot.node.nestedIn === undefined
          ? [...runActionsOf(slot, status), ...values]
          : values
      case "task": {
        const running = status?._tag === "Running"
        const checking = !running && checkingSignIns(slot.id) !== undefined
        return [
          ...runActionsOf(slot, status).filter(
            (action) => action !== "run" || (!checking && !hiddenAt(slot.index)),
          ),
          ...(running || (!checking && requestOf(slot.id) === undefined)
            ? []
            : (["cancel"] as const)),
          ...values,
        ]
      }
    }
  }

  const runNeedsInput = (slot: Slot, status: BlockStatus | undefined): boolean => {
    if (notReady(slot)?._tag !== "NeedsInput") return false
    switch (slot.node.class) {
      case "display":
      case "credential":
        return false
      case "form":
        return slot.node.nestedIn === undefined
      case "task":
        return (
          status?._tag === "NeedsInput" ||
          ((status?._tag === "Done" || status?._tag === "Failed") && !keptDone(slot, status))
        )
    }
  }

  const keptDone = (slot: Slot, status: BlockStatus | undefined): boolean =>
    status?._tag === "Done" &&
    status.outcome === "success" &&
    Option.exists(slot.runnable, ({ staysDone }) => staysDone)

  const runActionsOf = (
    slot: Slot,
    status: BlockStatus | undefined,
  ): ReadonlyArray<BlockAction> => {
    switch (status?._tag) {
      case "Idle":
        return ["run"]
      case "Running":
        return ["cancel", "reset"]
      case "Done":
      case "Failed":
        return notReady(slot) === undefined && !keptDone(slot, status)
          ? ["run", "reset"]
          : ["reset"]
      case "Blocked":
      case "NeedsInput":
      case "Misconfigured":
      case undefined:
        return []
    }
  }

  const summaryOf = (slot: Slot): BlockSummary => {
    const title = records.get(slot.index)?.shownLogged?.title ?? slot.node.shared.title
    const head = { block: slot.id, tag: slot.node.tag, ...(title === undefined ? {} : { title }) }
    const heldByFields = (status: BlockStatus) =>
      runNeedsInput(slot, status) ? { runNeedsInput: true as const } : {}
    const tail = (status: BlockStatus | undefined) => ({
      actions: actionsOf(slot, status),
      ...(mayHide(slot.node) && hiddenAt(slot.index) ? { hidden: true as const } : {}),
      ...(records.get(slot.index)?.markedDone === true ? { markedDone: true as const } : {}),
    })
    if (slot.node.class === "display") return { ...head, class: "display", ...tail(undefined) }
    const status = lifecycleStatusOf(slot)
    const approval = approvalOf(slot.id)?.approval
    switch (slot.node.class) {
      case "form":
        return {
          ...head,
          class: "form",
          status,
          ...(approval?.action === "reset" ? { approval } : {}),
          ...heldByFields(status),
          ...tail(status),
        }
      case "task": {
        const asking = askingOf(slot.id)
        return {
          ...head,
          class: "task",
          status,
          ...(approval !== undefined && isTaskApproval(approval) ? { approval } : {}),
          ...(asking === undefined ? {} : { question: asking.question }),
          ...heldByFields(status),
          ...tail(status),
        }
      }
      case "credential":
        return {
          ...head,
          class: "credential",
          status,
          ...(approval === undefined || isTaskApproval(approval) ? {} : { approval }),
          ...tail(status),
        }
    }
  }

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
      const target = slots.find((candidate) => candidate.id === block)
      if (target === undefined) return []
      const credential = credentialSlotAt.get(target.index)?.block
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

  const pathsOf = (slot: Slot): ReadonlyArray<RunbookPath> => slot.node.files

  const refreshOnDisk = (emit: (event: EngineEvent) => void, read?: ReadonlySet<RunbookPath>) => {
    const seen = new Set<BlockId>()
    for (const slot of slots) {
      if (seen.has(slot.id)) continue
      seen.add(slot.id)
      const paths = pathsOf(slot)
      if (read !== undefined && !paths.some((named) => read.has(named))) continue
      const blockRecord = recordAt(slot.index)
      const was = blockRecord.onDisk
      const now = filesOnDiskOf(paths, heldFiles, disk)
      blockRecord.onDisk = now
      if (JSON.stringify(now) !== JSON.stringify(was))
        emit({ _tag: "FilesOnDiskChanged", block: slot.id })
    }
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
      credentialSlotAt.has(slot.index) && credentials.waitingFor(slot.index) === undefined
        ? credentials.shown(slot.index, credentials.stateOf(slot.index))
        : undefined
    const taken = credentialSlotAt.has(slot.index) ? credentials.taken(slot.index) : []
    const noun = credentialSlotAt.get(slot.index)?.block.reach?.noun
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
          ...(Arr.isReadonlyArrayNonEmpty(taken) ? { credentialActions: taken } : {}),
        }
      case "task":
        return {
          ...summary,
          ...every,
          ...(conditionMetAt(slot.index) || summary.hidden === true
            ? {}
            : { heldInView: true as const }),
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

  const storeSizes = (): Readonly<Record<string, number>> => {
    const held: Record<string, number> = { records: records.size }
    for (const field of RECORD_FIELDS) held[`records.${field}`] = 0
    for (const blockRecord of records.values())
      for (const [field, value] of Object.entries(blockRecord))
        if (value !== undefined && !(value instanceof Map && value.size === 0))
          held[`records.${field}`] = (held[`records.${field}`] ?? 0) + 1
    return {
      ...held,
      ...credentials.storeSizes(),
      savedBlocks: saved.blocks.size,
      startingOver: startingOver.size,
      disk: disk.size,
      removedSaved: removedSaved.size,
    }
  }

  const takeFolder = (read: RunbookFolderRead | undefined): boolean => {
    const differs = !sameCopy(folderRead, read)
    folderRead = read
    runbookFolder = runbookFolderOf(read, roots.runbook)
    if (differs) copyVersion += 1
    return differs
  }

  const takeDocument = (
    next: ParsedRunbook,
    by: ReloadBy | "person",
  ): Effect.Effect<ReloadResult> =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        // A file missing before and outside the folder now hashes the same, and reads differently.
        if (
          next.document.hash.combined === document.hash.combined &&
          sameFiles(next.files, heldFiles)
        ) {
          const copyChanged = takeFolder(next.runbookFolder)
          const warned = !sameWarnings(next.document.warnings, document.warnings)
          if (copyChanged || warned)
            yield* update((emit) => {
              if (!warned) return
              document = { ...document, warnings: next.document.warnings }
              documentView = { ...documentView, warnings: next.document.warnings }
              emit({ _tag: "DocumentChanged", hash: document.hash.combined })
            })
          return { _tag: "Unchanged" } as const
        }
        const [first, ...rest] = runningIds()
        if (first !== undefined) return { _tag: "Running", blocks: [first, ...rest] } as const
        takeFolder(next.runbookFolder)
        const sizesBefore = storeSizes()
        const hashChanged = next.document.hash.combined !== document.hash.combined

        const read = yield* readBlocks(next.document, next.texts, next.patterns)
        const nextSlots = slotsOf(read.document)
        const nextCredentialSlots = credentialSlotsOf(nextSlots)
        const nextFileHashes = fileHashesOf(read.document)
        const before = new Map([...slots].reverse().map((slot) => [slot.id, slot]))
        const still = new Set(nextSlots.map((slot) => slot.id))
        const removed = slots.filter((slot) => !still.has(slot.id)).map((slot) => slot.id)
        const kept = new Set(
          nextSlots.flatMap((slot) => {
            const was = before.get(slot.id)
            const key = keepKeyOf(slot.node)
            const nowBefore = was === undefined ? undefined : records.get(was.index)?.form?.now
            return was !== undefined &&
              key !== undefined &&
              key === keepKeyOf(was.node) &&
              sameUneditedPrefills(nowBefore ?? [], read.forms.get(slot.index) ?? []) &&
              sameRecord(fileHashes.get(slot.id) ?? {}, nextFileHashes.get(slot.id) ?? {})
              ? [slot.id]
              : []
          }),
        )
        const isKept = (block: BlockId) => kept.has(block)

        reloading = true
        const stopping = yield* update((emit) => {
          for (const slot of slots) {
            if (isKept(slot.id)) continue
            const ran = outputsOfRun(runAt(slot.index)) !== undefined
            if (ran || (!still.has(slot.id) && records.get(slot.index)?.published !== undefined))
              emit({ _tag: "OutputsWithdrawn", block: slot.id })
          }
          const formsChanged: Slot[] = []
          const nextSlotAt = new Map(nextSlots.map((slot) => [slot.index, slot]))
          const beforeOf = (slot: Slot | undefined): Before => {
            const was = slot === undefined ? undefined : before.get(slot.id)
            const had = was === undefined ? undefined : records.get(was.index)
            if (slot === undefined || was === undefined || had === undefined) return NEW
            return {
              _tag: isKept(slot.id) ? "Kept" : "StartsOver",
              record: had,
              stays: was.index === slot.index,
            }
          }
          const unnamed = new Map(
            document.blocks.flatMap((node) => {
              const had = records.get(node.index)
              const asked = had?.viewData?.asked
              return node.id === undefined && had?.viewData !== undefined && asked !== undefined
                ? [
                    [
                      node.index,
                      { shown: had.viewData.shown, asked, started: had.viewDataStarted },
                    ] as const,
                  ]
                : []
            }),
          )
          const nextRecords = read.document.blocks.map((node) => {
            const slot = nextSlotAt.get(node.index)
            const was = beforeOf(slot)
            const made = reloadedRecord(was, read.forms.get(node.index))
            const held = was._tag === "New" ? undefined : was.record.form?.now
            if (slot !== undefined && made.form !== undefined && made.form.now !== held)
              formsChanged.push(slot)
            return [node.index, made] as const
          })
          withdrawnByReload = requestsAsked()
          documentsTaken += 1
          // While a person's Reload waits, the watcher's read can hold the save it was asked for.
          const takenFor = by === "watcher" && rereadsAsked > 0 ? "reread" : by
          for (const index of records.keys()) unkeep(index)
          records.clear()
          for (const [index, made] of nextRecords) records.set(index, made)
          saved = { trust: false, blocks: new Map() }
          for (const block of removed) removedSaved.add(block)
          if (trust._tag === "Trusted")
            trust =
              takenFor === "reread" && hashChanged
                ? remembered?.combined === next.document.hash.combined
                  ? { ...trust, chosen: true }
                  : { _tag: "Untrusted" }
                : { ...trust, chosen: trust.chosen && takenFor !== "watcher" }
          const stopped = credentials.reload(nextCredentialSlots, kept)
          store.useBlocks(nextCredentialSlots.map((slot) => slot.id))
          document = read.document
          texts = next.texts
          fileBytes = next.fileBytes
          scriptBlocks = next.scriptBlocks
          documentView = documentViewOf(read.document, read.props, next.texts)
          authoredTicks = authoredTicksOf(documentView)
          slots = nextSlots
          blockIndices = blockIndicesOf(read.document)
          reachingPrefill = blocksReachingPrefill(read.document, read.forms)
          enclosing = enclosingConditions(read.document)
          slotAt = nextSlotAt
          credentialSlotAt = new Map(nextCredentialSlots.map((slot) => [slot.index, slot]))
          fileHashes = nextFileHashes
          source = next.source
          heldFiles = next.files
          for (const named of disk.keys()) if (!heldFiles.has(named)) disk.delete(named)
          const hash = document.hash.combined
          emit({ _tag: "DocumentChanged", hash })
          emit({ _tag: "TrustChanged", trust: trustState() })
          for (const slot of formsChanged) {
            const form = formNowAt(slot.index)
            if (form !== undefined)
              logFields(slot, fieldViews(form, formSourcesOf(slot.index)), emit)
          }
          refreshOnDisk(emit)
          for (const node of document.blocks) {
            const was = node.id === undefined ? unnamed.get(node.index) : undefined
            const now = was === undefined ? undefined : viewDataAskOf(node)
            if (was === undefined || typeof now !== "object") continue
            if (now._tag !== "Ask" || now.key !== was.asked.key) continue
            const blockRecord = recordAt(node.index)
            blockRecord.viewData = { shown: was.shown, asked: was.asked }
            if (was.started !== undefined) blockRecord.viewDataStarted = was.started
          }
          return stopped
        })
        yield* stopping
        reloading = false
        yield* update(() => undefined)
        yield* PubSub.publish(changed, undefined)
        tally.reloaded({
          blocks: document.blocks.length,
          before: sizesBefore,
          stores: storeSizes(),
        })
        return { _tag: "Reloaded" } as const
      }),
    )

  const parseHeld = (
    text: string,
    files: ReadonlyMap<RunbookPath, FileFact>,
    folder: RunbookFolderRead | undefined,
  ): Effect.Effect<ParsedRunbook> => {
    const started = startParse(text, registry, { file: document.file, appVersion })
    const next = started.finish(files, started.readsFolder ? folder : undefined)
    return next._tag === "Parsed"
      ? Effect.succeed(next)
      : bugInRunbooks(
          `the runbook parsed, but not with the files the session holds or a block showed on disk (${next.errors[0].message})`,
        )
  }

  const readThenTake = <A, B, E>(
    readDisk: Effect.Effect<A>,
    take: (read: A) => Effect.Effect<B, E>,
  ): Effect.Effect<B, E | UnknownSession> =>
    diskReads.withPermit(
      Effect.flatMap(Effect.andThen(notClosing, readDisk), (read) =>
        lock.withPermit(
          Effect.andThen(
            notClosing,
            Effect.suspend(() => take(read)),
          ),
        ),
      ),
    )

  const folderIfCopied = (folder: Effect.Effect<RunbookFolderRead>) =>
    Effect.suspend((): Effect.Effect<RunbookFolderRead | undefined> =>
      folderRead === undefined ? Effect.succeed(undefined) : folder,
    )

  const attempt = (
    read: RunbookRead["parsed"],
    filesNow: ReloadFilesFrom,
    byNow: ReloadBy,
  ): Effect.Effect<RunbookReload> =>
    Effect.gen(function* () {
      const files = reloadHold?.files === "read" ? "read" : filesNow
      const by = reloadHold?.by === "reread" ? "reread" : byNow
      reloadHold = read._tag === "Parsed" ? undefined : { _tag: "Refused", why: read, files, by }
      if (read._tag !== "Parsed") {
        yield* update(() => undefined)
        return read
      }
      const next =
        files === "read"
          ? read
          : yield* parseHeld(
              read.source,
              new Map(
                Array.from(read.files, ([named, fact]) => [named, heldFiles.get(named) ?? fact]),
              ),
              folderRead ?? read.runbookFolder,
            )
      const taken = yield* takeDocument(next, by)
      if (taken._tag === "Running") reloadHold = { _tag: "Waiting", read, files, by }
      yield* update((emit) => refreshOnDisk(emit))
      return taken
    })

  const letThrough = Effect.suspend(() =>
    reloadHold?._tag !== "Waiting" || runningIds().length > 0
      ? Effect.void
      : lock.withPermit(
          Effect.suspend(() =>
            closing() || reloadHold?._tag !== "Waiting"
              ? Effect.void
              : Effect.asVoid(attempt(reloadHold.read, reloadHold.files, reloadHold.by)),
          ),
        ),
  )

  const askedByPerson = <E>(
    reread: Effect.Effect<RunbookReload, E>,
  ): Effect.Effect<RunbookReload, E> =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        rereadsAsked += 1
        return documentsTaken
      }),
      (takenWhenAsked) =>
        Effect.map(reread, (answer) =>
          answer._tag === "Unchanged" && documentsTaken > takenWhenAsked
            ? ({ _tag: "Reloaded" } as const)
            : answer,
        ),
      () => Effect.sync(() => (rereadsAsked -= 1)),
    )

  const session: Session = {
    id,
    name: () => sessionName,
    rename: (next) =>
      lock.withPermit(
        Effect.andThen(
          notClosing,
          update((emit) => {
            sessionName = next
            emit({ _tag: "SessionRenamed", name: next })
          }),
        ),
      ),
    summary: () => {
      const { title } = document.frontMatter
      return {
        session: id,
        name: sessionName,
        path: document.file,
        ...(title === undefined ? {} : { title }),
        blocks: slots.length,
      }
    },

    overview: () => overviewNow(),

    view: () => ({
      session: id,
      name: sessionName,
      path: document.file,
      ...(document.frontMatter.title === undefined ? {} : { title: document.frontMatter.title }),
      ...lastLogged(),
      trust: trustState(),
      blocks: inOnePass(() => slots.map(summaryOf)),
      shown: loggedShown(),
      warnings: document.warnings,
      ...(resume === undefined ? {} : { resumed: resume.resumed }),
      ...(previousFinished === undefined ? {} : { previousFinished }),
      ...(heldShown === undefined ? {} : { reloadHeld: heldShown }),
      ...(options.reloadsOnSave ? { reloadsOnSave: true as const } : {}),
      ...(runbookOnDiskShown === undefined ? {} : { runbookOnDisk: runbookOnDiskShown }),
      ...(unwatched === undefined ? {} : { unwatched }),
      ...(notSaved === undefined ? {} : { notSaved }),
      ...(finishedBy === undefined ? {} : { finished: finishedBy.finished }),
      ...viewTicks(),
    }),

    documentView: () => documentView,

    trust: (hash, runner) =>
      update((emit): TrustResult => {
        const current = document.hash.combined
        if (hash !== current) return { _tag: "HashChanged", current }
        if (trust._tag === "Trusted") {
          trust = { ...trust, chosen: true }
        } else {
          changeTrust(emit, () => {
            trust = { _tag: "Trusted", runner, chosen: true }
          })
        }
        return { _tag: "Trusted" }
      }),

    documentHash: () => document.hash,

    rememberedTrust: (hashes) =>
      update((emit) =>
        changeTrust(emit, () => {
          remembered = Option.getOrUndefined(hashes)
        }),
      ),

    forgetTrust: Effect.andThen(
      update((emit) =>
        changeTrust(emit, () => {
          remembered = undefined
          if (trust._tag === "Trusted") trust = { ...trust, chosen: false }
        }),
      ),
      // After any save of the trust under way: none starts again until the person trusts it.
      saving.withPermit(
        Effect.suspend(() => {
          saved.trust = false
          return saver.untrust.pipe(Effect.catch((error) => Effect.logWarning(problemOf(error))))
        }),
      ),
    ),

    events: (after) =>
      Stream.unwrap(
        Effect.map(PubSub.subscribe(changed), (wake) =>
          after !== undefined && after >= log.end()
            ? Stream.fail(new UnknownSequence({ session: id, after, next: log.end() }))
            : Stream.paginate(after === undefined ? 0 : after + 1, (next: number) => {
                const from = Math.max(next, log.start())
                const page = log.slice(from, from + LIMITS.maxEventPage)
                const last = page.at(-1)
                if (last === undefined)
                  return logEnded()
                    ? Effect.succeed([[], Option.none()] as const)
                    : Effect.as(PubSub.take(wake), [[], Option.some(next)] as const)
                const more =
                  last.event._tag === "SessionClosed"
                    ? Option.none()
                    : Option.some(last.sequence + 1)
                return Effect.succeed([page, more] as const)
              }),
        ),
      ),

    readEvents: (after, limit, timeoutMillis) =>
      Effect.scoped(
        Effect.gen(function* () {
          if (after !== undefined && after >= log.end())
            return yield* new UnknownSequence({ session: id, after, next: log.end() })
          // Subscribed before the first read, so an event logged after it wakes the wait.
          const wake = yield* PubSub.subscribe(changed)
          const read = () => {
            const from = Math.max(after === undefined ? 0 : after + 1, log.start())
            const page = log.slice(from, from + limit)
            return batches(page, envelopeChars, LIMITS.maxEventPageChars)[0]?.[1] ?? []
          }
          let events = read()
          if (events.length === 0 && timeoutMillis > 0 && !logEnded()) {
            const logged = Effect.gen(function* () {
              while (events.length === 0) {
                yield* PubSub.take(wake)
                events = read()
              }
            })
            yield* Effect.timeoutOption(logged, timeoutMillis)
          }
          const next = events.at(-1)?.sequence ?? after
          return { events, ...(next === undefined ? {} : { next }) }
        }),
      ),

    getBlock: (block, logOffset, logLimit) =>
      Effect.map(byId(block), (slot) => viewOf(slot, logOffset, logLimit)),

    // No lock: it reads slot, `texts` and `documentView` in one sync step, as a reload sets them.
    getScriptFiles: (block) =>
      Effect.suspend(() => {
        const slot = slots.find((candidate) => candidate.id === block)
        if (slot === undefined) return Effect.fail(new UnknownBlock({ session: id, block }))
        const scripted = Option.getOrUndefined(slot.runnable)?.node
        return Effect.succeed({
          document: documentView.hash,
          files:
            scripted === undefined
              ? []
              : heldScriptFiles(scripted, texts.get(slot.index) ?? NO_FILES).map(
                  (held): ScriptFile => ({
                    ...held,
                    language: scriptLanguageOf(scripted, held.text),
                  }),
                ),
        })
      }),

    // Takes no lock, so a list never waits behind a command that holds it.
    suggest: (block, { field: named, query, refresh }) =>
      Effect.gen(function* () {
        yield* takenNow({ _tag: "Suggest" })
        const slot = yield* byId(block)
        const refuse = (reason: SuggestRefusal, message: string) =>
          new SuggestRefused({ block, reason, message })
        const form = formNowAt(slot.index) ?? []
        const field = form.find((entry) => entry.field.name === named)?.field
        const suggest = field === undefined ? undefined : suggestOf(field)
        const signIn =
          suggest === undefined
            ? undefined
            : signInFor(document.blocks, slot.node.shared, suggest.provider)
        if (suggest === undefined || signIn === undefined)
          return yield* refuse("noSuggest", `${block} suggests nothing for "${said(named)}".`)
        if (trust._tag === "Untrusted")
          return yield* refuse(
            "notTrusted",
            `${block} suggests values only once you trust this runbook.`,
          )
        const { id: from } = signIn
        const suggests = suggestsOfSignIn(signIn)
        const list =
          suggests !== undefined && Object.hasOwn(suggests.lists, suggest.list)
            ? suggests.lists[suggest.list]
            : undefined
        if (
          (suggests !== undefined &&
            (list === undefined ||
              noListOf(suggest, suggests, parentField(slot, suggest.parent)) !== undefined)) ||
          isReadOnly(form, formSourcesOf(slot.index), named)
        )
          return { _tag: "NotOffered" }
        const login = () => {
          const at = blockIndices.get(from)
          return at === undefined ? undefined : credentials.login(at)
        }
        if (list === undefined || login() === undefined) return { _tag: "SignIn", block: from }
        const parent = () => {
          if (suggest.parent === undefined) return undefined
          // A Reload while a list is read can move the block, or take it away.
          const now = slots.find((each) => each.id === slot.id)
          return now === undefined ? { waitsFor: suggest.parent } : parentRead(now, suggest.parent)
        }
        const answer = yield* Effect.timeoutOption(
          suggestions(login, {
            block: from,
            name: suggest.list,
            list,
            lists: suggests?.lists ?? {},
            parent,
            value: suggest.value,
            query,
            refresh: refresh === true,
          }),
          LIMITS.suggestWaitMillis,
        )
        if (Option.isNone(answer))
          return yield* refuse(
            "tookTooLong",
            `${from} took over ${LIMITS.suggestWaitMillis / 1000} seconds to list the values. Try again: the list may be there by then.`,
          )
        if (answer.value === "busy")
          return yield* refuse(
            "busy",
            `The sign-ins are reading ${LIMITS.maxSuggestReadsInFlight} lists already: wait for one.`,
          )
        return answer.value
      }),

    // Takes no lock, so a lookup never waits behind a command that holds it.
    lookup: (block, request) =>
      Effect.gen(function* () {
        yield* takenNow({ _tag: "Lookup" })
        const slot = yield* byId(block)
        const refuse = (reason: LookupRefusal, message: string) =>
          new LookupRefused({ block, reason, message })
        const declared = slot.node.class === "task" ? lookupOf(slot.node.block) : undefined
        if (declared === undefined)
          return yield* refuse("noLookup", `${block} has nothing to look up.`)
        const runnable = Option.getOrUndefined(slot.runnable)
        if (runnable === undefined)
          return yield* refuse(
            "notConfigured",
            `${block} has configuration errors, so it looks nothing up. Fix them in the runbook.`,
          )
        if (trust._tag === "Untrusted")
          return yield* refuse(
            "notTrusted",
            `${block} looks things up only once you trust this runbook.`,
          )
        const { runner } = trust
        const answer = Effect.gen(function* () {
          const gitCredential = yield* gitCredentialFor(slot).pipe(
            Effect.mapError((failed) =>
              refuse(
                "notSignedIn",
                `${failed.credential?.block ?? "The sign-in"} can't give its git credential now. Sign in there, then try again.`,
              ),
            ),
          )
          return yield* runner
            .lookup(
              runnable.node.block,
              runnable.node.props,
              { gitCredential, repository: repositoryFor(slot) },
              request,
            )
            .pipe(
              Effect.catchTag("LookupBadRequest", (bad) =>
                Effect.fail(refuse("badRequest", `${block} takes no such request: ${bad.message}`)),
              ),
              Effect.timeoutOption(LIMITS.lookupTimeLimitMillis),
              Effect.catchDefect((defect) =>
                Effect.logWarning(
                  `${block} failed to answer a lookup: ${shownReadFailure(
                    redactSecrets(
                      defect instanceof Error ? defect.message : String(defect),
                      Option.match(gitCredential, {
                        onNone: () => [],
                        onSome: ({ token }) => [Redacted.value(token)],
                      }),
                    ),
                  )}`,
                ).pipe(
                  Effect.andThen(
                    Effect.fail(
                      new LookupFailed({
                        message: `${block} could not answer: it failed unexpectedly. The session's log says why.`,
                      }),
                    ),
                  ),
                ),
              ),
            )
        })
        const outcome = yield* lookups.withPermitsIfAvailable(1)(answer)
        if (Option.isNone(outcome))
          return yield* refuse(
            "busy",
            `${block} is answering ${LIMITS.maxLookupsInFlight} lookups already: wait for one.`,
          )
        if (Option.isNone(outcome.value))
          return yield* refuse(
            "tookTooLong",
            `${block} took over ${LIMITS.lookupTimeLimitMillis / 1000} seconds to answer, so it was stopped.`,
          )
        const reply = outcome.value.value
        if (JSON.stringify(reply).length > LIMITS.maxLookupReplyChars)
          return yield* refuse(
            "tooLarge",
            `${block}'s answer is over ${LIMITS.maxLookupReplyChars} characters, which the window is not sent.`,
          )
        return reply
      }),

    fromDisk: {
      lastRead: () => lastRead,

      reload: (readDisk, files, by = "watcher") => {
        const reloaded = readThenTake(readDisk, ({ text, parsed, missing }) => {
          lastRead = text
          lastReloadFoundNone = missing === true
          if (runbookSeen !== undefined && missing !== true)
            see(
              text === undefined
                ? { _tag: "There" }
                : { _tag: "Text", hash: runbookHash(text), cut: false },
            )
          if (parsed._tag === "Parsed")
            for (const [named, fact] of parsed.files)
              if (heldFiles.has(named)) disk.set(named, fact)
          return attempt(parsed, files, by)
        })
        return by === "reread" ? askedByPerson(reloaded) : reloaded
      },

      filesChanged: (readDisk) =>
        readThenTake(readDisk, (facts) =>
          update((emit) => {
            const read = new Set<RunbookPath>()
            for (const [named, fact] of facts) {
              if (!heldFiles.has(named)) continue
              disk.set(named, fact)
              read.add(named)
            }
            refreshOnDisk(emit, read)
          }),
        ),

      reloadFolder: (folder) =>
        readThenTake(folderIfCopied(folder), (read) =>
          read === undefined || folderRead === undefined
            ? Effect.void
            : Effect.gen(function* () {
                const waiting = reloadHold
                if (waiting?._tag === "Waiting")
                  reloadHold = {
                    ...waiting,
                    read: yield* parseHeld(waiting.read.source, waiting.read.files, read),
                  }
                yield* takeDocument(yield* parseHeld(source, new Map(heldFiles), read), "watcher")
              }),
        ),

      runbookSeen: (look) =>
        readThenTake(look, (seen) => (seen === undefined ? Effect.void : update(() => see(seen)))),

      isGone: () => runbookSeen?._tag === "Gone",

      refusedAsMissing,

      refusedUnread,

      unwatched: (message, of) =>
        lock.withPermit(
          Effect.andThen(
            notClosing,
            update((emit) => {
              if (of === "runbook") runbookSeen = undefined
              unwatched = { message }
              emit({ _tag: "Unwatched", message })
            }),
          ),
        ),
    },

    saveReview: (reviewed) =>
      Effect.suspend(() => {
        review = reviewed
        return persist
      }),

    reloadFiles: (block, hash, folder) =>
      readThenTake(folderIfCopied(folder), (read) =>
        Effect.gen(function* () {
          const slot = yield* byId(block)
          if (recordAt(slot.index).onDisk?.hash !== hash) return { _tag: "NotShown" } as const
          const files = new Map(heldFiles)
          for (const named of pathsOf(slot)) {
            const fact = disk.get(named)
            if (fact !== undefined) files.set(named, fact)
          }
          const taken = yield* takeDocument(
            yield* parseHeld(source, files, read ?? folderRead),
            "person",
          )
          return taken._tag === "Unchanged" ? ({ _tag: "NotShown" } as const) : taken
        }),
      ),

    getNextFiles: (block) =>
      Effect.gen(function* () {
        const policy = yield* options.editedFiles
        const autoAcceptOn = yield* options.autoAccept
        const instruction = yield* options.instructionMode
        const slot = slots.find((candidate) => candidate.id === block)
        if (slot === undefined) return yield* new UnknownBlock({ session: id, block })
        const blockRecord = records.get(slot.index)
        const { kept, shown } = blockRecord?.nextFiles ?? {}
        if (kept === undefined || shown?._tag !== "Rendered" || shown.version !== kept.version)
          return yield* new NoNextFiles({ block })
        const { edited, files, total } = kept.read
        const keeping = keepingOf(slot.index, kept)
        const holding = new Set(
          policy === "ask" && blockRecord !== undefined
            ? heldBy(kept.read, blockRecord.held, keeping).keys()
            : [],
        )
        const since = blockRecord?.readsChanged
        const waits = (() => {
          if (total - keeping.size - holding.size === 0) return undefined
          if (instruction) return "instructionMode" as const
          if (since?.by.has("agent") === true) return "agentChange" as const
          if (runAt(slot.index) === undefined) return "blockReset" as const
          if (!autoAcceptOn) return "autoAcceptOff" as const
          if (runAt(slot.index)?.state._tag === "Failed") return "lastRunFailed" as const
          if (since?.by.has("person") !== true) return "noPersonChange" as const
          return autoAcceptable(slot) ? undefined : ("autoAcceptOff" as const)
        })()
        return {
          version: kept.version,
          folder: kept.output,
          files: files.map((file) =>
            keeping.has(file.path)
              ? { ...file, state: "kept" as const }
              : holding.has(file.path)
                ? { ...file, state: "held" as const }
                : file,
          ),
          total,
          ...(edited.length === 0 ? {} : { edited: edited.length }),
          ...(holding.size === 0 ? {} : { held: holding.size }),
          ...(keeping.size === 0 ? {} : { kept: keeping.size }),
          ...(waits === undefined ? {} : { waits }),
          ...(blockRecord?.wroteNothing === true ? { wroteNothing: true as const } : {}),
        }
      }),

    runBlock: (block, origin, nextRunVersion, answer, nextFilesVersion, accepting, order = {}) =>
      Effect.gen(function* () {
        const forbidsChoice = (slot: Slot) =>
          origin === "agent" && answer !== undefined && personOnly(slot, answer.choice)
            ? Effect.fail(
                new Forbidden({ command: "RunBlock", origin, reason: "personOnlyChoice" }),
              )
            : Effect.void
        const decide = (wait: WaitingRun) =>
          Effect.gen(function* () {
            yield* notClosing
            const ended = yield* stoppedRun(wait)
            if (ended !== undefined) return ended
            // Read again: the settings may have changed during the wait.
            yield* takenNow({ _tag: "RunBlock" })
            const asks = yield* asksApproval(origin, "RunBlock")
            const slot = yield* formOrTaskSlot(block)
            yield* forbidsChoice(slot)
            const lost = wait.submit !== undefined && wait.second ? undefined : lostRefusal(wait)
            if (lost !== undefined) return { _tag: "Refused", reason: lost } as const
            if (slot.node.class === "form")
              return answer === undefined
                ? yield* submit(slot, origin, nextRunVersion, wait)
                : ({ _tag: "Refused", reason: { _tag: "NotOffered", offered: [] } } as const)
            if (Option.isNone(slot.runnable))
              return { _tag: "Refused", reason: { _tag: "Misconfigured" } } as const
            const runnable = slot.runnable.value
            const offered = offeredBy(runnable)
            if (answer !== undefined && !offered.includes(answer.choice))
              return { _tag: "Refused", reason: { _tag: "NotOffered", offered } } as const
            if (answer !== undefined && "ahead" in answer && repliesOnly(slot, answer.choice))
              return { _tag: "Refused", reason: { _tag: "ReplyOnly" } } as const
            const reason = runRefusal(slot, origin, nextRunVersion, wait.second)
            if (reason !== undefined) return { _tag: "Refused", reason } as const
            const files = yield* nextFilesFor(slot, origin, nextFilesVersion)
            if (files?._tag === "Changed")
              return { _tag: "Refused", reason: { _tag: "NextFilesChanged" } } as const
            if (files !== undefined && accepting !== undefined) {
              const { writes, removed } = files.kept.read
              const writing = [...writes, ...removed]
              if ([...accepting].some((at) => !writing.includes(at)))
                return {
                  _tag: "Refused",
                  reason: { _tag: "NotOffered", offered: writing },
                } as const
            }
            if (origin === "agent" && !asks && files !== undefined && overwritesEdit(files.kept))
              return { _tag: "Refused", reason: { _tag: "OutputChanged" } } as const
            const asked = runAsked(slot, runnable, answer, files?.kept.version)
            if (trust._tag === "Trusted") {
              const verdict = questionVerdict(
                yield* questionMet(slot, runnable, trust.runner),
                answer,
                takenBy(askingOf(slot.id)),
              )
              switch (verdict._tag) {
                case "TooLong": {
                  if (asks)
                    return yield* ask(slot, "run", {
                      ...asked,
                      answer: undefined,
                      fails: verdict.fails,
                    })
                  const untaken = startRefusal(slot, runnable, wait.asked)
                  if (untaken !== undefined) return { _tag: "Refused", reason: untaken } as const
                  return yield* start(
                    slot,
                    runnable,
                    undefined,
                    verdict.fails,
                    undefined,
                    origin,
                    runReadsOf(slot, runnable),
                    wait,
                  )
                }
                case "Ask":
                  return yield* askQuestion(slot, verdict.met, origin, asked)
                case "NotOffered":
                  return {
                    _tag: "Refused",
                    reason: { _tag: "NotOffered", offered: verdict.offered },
                  } as const
                case "Unchecked":
                  return { _tag: "Refused", reason: { _tag: "QuestionUnchecked" } } as const
                case "Gone":
                  // The person's own answer is what tells them that theirs is gone.
                  if (!(asks && personAsked(slot))) yield* withdrawAsking(slot)
                  return { _tag: "Refused", reason: { _tag: "QuestionGone" } } as const
                case "Clear":
                  break
                default:
                  Function.absurd(verdict)
              }
            }
            if (asks) return yield* ask(slot, "run", asked)
            const policy = yield* options.editedFiles
            const late = startRefusal(slot, runnable, wait.asked, files?.kept)
            if (late !== undefined) return { _tag: "Refused", reason: late } as const
            if (files !== undefined) takeKept(slot.index, files.kept)
            return yield* start(
              slot,
              runnable,
              answer?.choice,
              files === undefined ? failedCheck(slot) : undefined,
              files === undefined
                ? undefined
                : acceptsOf(slot.index, files.kept, policy, accepting),
              origin,
              runReadsOf(slot, runnable),
              wait,
            ).pipe(
              Effect.onExit((exit) =>
                files === undefined || Exit.isSuccess(exit)
                  ? Effect.void
                  : Scope.close(files.kept.scope, Exit.void),
              ),
            )
          }).pipe(Effect.ensuring(release(wait)))
        // In the lock, as requests take it in the order they arrive: a stop sent after this run
        // finds its wait, and one sent before it never does.
        const entered = yield* lock.withPermit(
          Effect.gen(function* () {
            yield* takenNow({ _tag: "RunBlock" })
            const asks = yield* asksApproval(origin, "RunBlock")
            const named = yield* byId(block)
            yield* forbidsChoice(named)
            if (asks && options.opener === "agent" && Option.isSome(named.runnable))
              return { answered: OPENED_BY_AGENT }
            const wait = yield* waitingRun(named, origin, !asks, order)
            const waiting = yield* beginWait(wait)
            return waiting === undefined ? { answered: yield* decide(wait) } : { wait, waiting }
          }),
        )
        if (entered.waiting === undefined) return entered.answered
        yield* entered.waiting
        return yield* lock.withPermit(decide(entered.wait))
      }).pipe(Effect.scoped),

    acceptNextFiles: (block, nextFilesVersion, files, follows) =>
      session.runBlock(block, "person", undefined, undefined, nextFilesVersion, new Set(files), {
        follows,
      }),

    keepNextFiles: (block, nextFilesVersion, files) =>
      lock.withPermit(
        Effect.gen(function* () {
          yield* notClosing
          const slot = yield* taskSlot(block)
          const kept = yield* keptAgain(slot)
          if (kept === undefined || kept.version !== nextFilesVersion)
            return { _tag: "Refused", reason: { _tag: "NextFilesChanged" } } as const
          const { edited } = kept.read
          if (files.some((at) => !edited.includes(at)))
            return { _tag: "Refused", reason: { _tag: "NotOffered", offered: edited } } as const
          return yield* update((): KeepResult => {
            const held = records.get(slot.index)?.nextFiles
            if (held?.kept !== kept)
              return { _tag: "Refused", reason: { _tag: "NextFilesChanged" } }
            renewKept(slot.index, held, { ...kept, version: newNextFilesVersion() }, new Set(files))
            return { _tag: "Kept" }
          })
        }),
      ),

    acceptingChanged: (was) =>
      Effect.gen(function* () {
        if (closing()) return
        if ((yield* options.editedFiles) !== was.editedFiles)
          yield* editedFilesChanged(was.editedFiles)
        if (!was.autoAccept && (yield* options.autoAccept)) yield* autoAcceptShown
      }),

    setValues: (block, values, origin, parts = {}) =>
      lock
        .withPermit(
          Effect.gen(function* () {
            yield* notClosing
            const slot = yield* formOrTaskSlot(block)
            const { result, ...logged } = yield* updateLogged((emit): SetValuesResult => {
              const held = recordAt(slot.index).form
              if (held === undefined) {
                const reason = noForm(slot)
                const rejected = Object.fromEntries(
                  [...Object.keys(values), ...Object.keys(parts)].map((key) => [key, reason]),
                )
                return { errors: {}, rejected, unreviewed: [] }
              }
              const sources = formSourcesOf(slot.index)
              const named = new Set([...Object.keys(values), ...Object.keys(parts)])
              if (namesSecret(held.now, sources, named)) valuesSent += 1
              const entered = enter(held.now, values, origin, sources, parts)
              movePlace(slot.index)
              valuesSentTo.add(slot.index)
              changeForm(slot, held, entered.form, emit)
              // Against a form whose saved values are unread, any accepted value may differ.
              if (
                saver.locked() &&
                !resume?.values.has(slot.id) &&
                resume?.resumed.problems.some(
                  (problem) => problem._tag === "Unreadable" && problem.blocks.includes(slot.id),
                ) === true &&
                [...named].some((name) => !Object.hasOwn(entered.rejected, name))
              )
                held.confirmations = (held.confirmations ?? 0) + 1
              return {
                errors: Object.fromEntries(fieldErrors(entered.form, sources)),
                rejected: entered.rejected,
                unreviewed: unreviewedOf(entered.form, sources),
              }
            }, origin)
            const form = formNowAt(slot.index)
            const set = [...Object.keys(values), ...Object.keys(parts)].filter(
              (name) => !Object.hasOwn(result.rejected, name),
            )
            const awaited =
              form === undefined ? new Set<string>() : fieldsReading(form, new Set(set))
            return { slot, awaited, result: { ...result, ...logged } }
          }),
        )
        .pipe(
          Effect.tap(({ slot, awaited }) => rendersEnd(() => rendersAmong(slot.index, awaited))),
          Effect.map(({ slot, result }) => {
            const form = formNowAt(slot.index)
            if (form === undefined) return result
            const sources = formSourcesOf(slot.index)
            const rendering = renderingFieldsOf(form, sources)
            return {
              ...result,
              errors: Object.fromEntries(fieldErrors(form, sources)),
              unreviewed: unreviewedOf(form, sources),
              ...(rendering.length === 0 ? {} : { rendering }),
            }
          }),
        ),

    enterOutputs: (block, outputs) =>
      lock.withPermit(
        Effect.gen(function* () {
          yield* notClosing
          const slot = yield* taskSlot(block)
          return yield* update((): EnterOutputsResult => {
            const blockRecord = recordAt(slot.index)
            const next = new Map(
              Array.from(blockRecord.entered ?? [], ([from, keys]) => [from, new Map(keys)]),
            )
            const rejected: Array<EnterOutputsResult["rejected"][number]> = []
            for (const { block: from, key, value } of outputs) {
              const keys = next.get(from) ?? new Map<string, Held<string>>()
              if (value === null) keys.delete(key)
              else if (slot.envOutputs.get(from)?.has(key) === true)
                keys.set(key, hold(outputRead(from, key).sensitive, value))
              else rejected.push({ block: from, key, reason: "notRead" })
              if (keys.size === 0) next.delete(from)
              else next.set(from, keys)
            }
            if (JSON.stringify(savedEnteredOf(next)).length > LIMITS.maxValuesChars)
              return {
                rejected: outputs.map(({ block: from, key }) => ({
                  block: from,
                  key,
                  reason: "tooLarge" as const,
                })),
              }
            const entered = next.size === 0 ? undefined : next
            if (!sameOutputsEntered(blockRecord.entered, entered)) blockRecord.entered = entered
            movePlace(slot.index)
            return { rejected }
          }, "person")
        }),
      ),

    markDone: (block, done) =>
      lock.withPermit(
        Effect.gen(function* () {
          yield* notClosing
          const slot = yield* byId(block)
          yield* update((emit, at) => {
            const blockRecord = recordAt(slot.index)
            if (blockRecord.markedDone === done) return
            blockRecord.markedDone = done
            emit(markedDoneChanged(slot))
            if (done) finishBy(slot, at)
          })
        }),
      ),

    tick: (tick, ticked) =>
      lock.withPermit(
        Effect.gen(function* () {
          yield* notClosing
          yield* update((emit) => {
            const authored = authoredTickOf(tick)
            if (authored === undefined) return
            if ((ticks.get(tick) ?? authored) === ticked)
              return emit({ _tag: "TickChanged", tick, ticked })
            const next = new Map(ticks)
            if (ticked === authored) next.delete(tick)
            else next.set(tick, ticked)
            ticks = next
            emit({ _tag: "TickChanged", tick, ticked })
          })
        }),
      ),

    confirmValues: (block, origin) =>
      lock.withPermit(
        Effect.gen(function* () {
          yield* notClosing
          const slot = yield* formOrTaskSlot(block)
          return yield* update((emit) => {
            const held = recordAt(slot.index).form
            if (held === undefined) return []
            const confirmed = confirmedBy(slot, held.now, origin)
            if (confirmed.some((entry, i) => entry.reviewed !== held.now[i]!.reviewed))
              held.confirmations = (held.confirmations ?? 0) + 1
            changeForm(slot, held, confirmed, emit)
            return fieldViews(confirmed, formSourcesOf(slot.index))
          })
        }),
      ),

    cancelBlock: (block, origin, subject) =>
      lock.withPermit(
        Effect.gen(function* () {
          yield* notClosing
          yield* takenNow({ _tag: "CancelBlock" })
          const asks = yield* asksApproval(origin, "CancelBlock")
          const slot = yield* taskSlot(block)
          if (asks && personAsked(slot, subject)) return QUESTION_OPEN
          if (subject !== undefined)
            return (yield* withdrawAsked(slot, subject, !asks)) ? "cancelled" : "notAsked"
          const waited = yield* stopWaiting(slot, "cancel", asks ? "agent" : undefined)
          const run = runAt(slot.index)
          if (
            asks &&
            ((run?.state._tag === "Running" && run.origin !== "agent") ||
              personsWait(slot.id) !== undefined)
          )
            return yield* askToStop(slot, "cancel")
          const withdrew = (yield* withdraw(slot, asks)) || (yield* withdrawAsking(slot))
          return (yield* stop(slot, "keep")) || withdrew || waited ? "cancelled" : "notRunning"
        }),
      ),

    resetBlock: (block, origin) =>
      lock.withPermit(
        Effect.gen(function* () {
          yield* notClosing
          yield* takenNow({ _tag: "ResetBlock" })
          const asks = yield* asksApproval(origin, "ResetBlock")
          const slot = yield* formOrTaskSlot(block)
          if (asks && (personAsked(slot) || approvalOf(slot.id)?.replaced !== undefined))
            return QUESTION_OPEN
          yield* stopWaiting(slot, "reset", asks ? "agent" : undefined)
          if (asks && holdsPersons(slot)) return yield* askToStop(slot, "reset")
          yield* withdraw(slot, asks)
          yield* withdrawAsking(slot)
          yield* reset(slot)
          return "reset"
        }),
      ),

    waitForBlock: (block, timeoutMillis, logOffset, logLimit) =>
      Effect.gen(function* () {
        yield* byId(block)
        const settled = Effect.scoped(
          Effect.gen(function* () {
            const wake = yield* PubSub.subscribe(changed)
            while (isMoving(block)) yield* PubSub.take(wake)
          }),
        )
        const outcome = yield* Effect.timeoutOption(settled, timeoutMillis)
        return {
          block: viewOf(yield* byId(block), logOffset, logLimit),
          timedOut: Option.isNone(outcome),
        }
      }),

    actOnCredential: (block, action, origin) =>
      lock.withPermit(
        Effect.gen(function* () {
          yield* notClosing
          yield* takenNow({ _tag: "ActOnCredential" })
          const asks = yield* asksApproval(origin, "ActOnCredential")
          const slot = yield* byId(block)
          if (slot.node.class !== "credential")
            return yield* new WrongClass({
              block,
              class: slot.node.class,
              expected: ["credential"],
            })
          if (!credentialSlotAt.has(slot.index))
            return { _tag: "NotAllowed", state: "Misconfigured" } as const
          const state = credentials.stateOf(slot.index)
          const approved = asks ? approvedAction(action, state) : undefined
          if (approved !== undefined && options.opener === "agent") return OPENED_BY_AGENT
          if (trust._tag === "Untrusted") return { _tag: "NotAllowed", state: "Blocked" } as const
          const refused = actRefusal(slot, action, origin)
          if (refused !== undefined) return refused
          if (approved === undefined)
            return yield* credentials.act(slot.index, action, trust.runner.openProvider, origin)
          return yield* ask(slot, approved, { _tag: "act", action, state })
        }),
      ),

    resolveApproval: (approval, approve, follows) =>
      Effect.gen(function* () {
        const entered = yield* lock.withPermit(
          Effect.gen(function* () {
            yield* takenNow({ _tag: "ResolveApproval", approve })
            const held = approve
              ? approvalsAsked().find((candidate) => candidate.approval.approval === approval)
              : undefined
            if (held?.asked._tag !== "run") return undefined
            const wait = yield* waitingRun(held.slot, "agent", true, { follows }, approval)
            return { run: held.asked, wait, waiting: yield* beginWait(wait) }
          }),
        )
        if (entered?.waiting !== undefined) yield* entered.waiting
        const run = entered?.run
        const answer = lock.withPermit(
          Effect.gen(function* () {
            yield* notClosing
            if (entered?.wait.checking !== undefined) {
              const ended = yield* stoppedRun(entered.wait)
              if (ended?.reason._tag === "Stopped") return { ...ended, reason: ended.reason }
            }
            yield* takenNow({ _tag: "ResolveApproval", approve })
            const held = approvalsAsked().find(
              (candidate) => candidate.approval.approval === approval,
            )
            if (held === undefined) return yield* new UnknownApproval({ approval })
            const { slot, asked } = held
            const files =
              approve && asked._tag === "run" && asked.nextFilesVersion !== undefined
                ? yield* nextFilesFor(slot, "person", asked.nextFilesVersion)
                : undefined
            const questionStale =
              approve && asked._tag === "run" && trust._tag === "Trusted"
                ? !questionHolds(
                    asked,
                    questionVerdict(
                      yield* questionMet(slot, asked.runnable, trust.runner),
                      asked.answer,
                      asked.answer === undefined || "ahead" in asked.answer
                        ? undefined
                        : { subject: asked.answer.subject, choices: [asked.answer.choice] },
                    ),
                  )
                : false
            const policy = yield* options.editedFiles
            // Answered and started in one go: an approval cancelled between would start nothing.
            return yield* Effect.uninterruptible(
              Effect.gen(function* () {
                const approved = yield* update((emit) => {
                  if (approvalOf(slot.id) !== held) return undefined
                  if (!approve || (asked._tag === "run" && asked.copy !== copyFor(slot))) {
                    withdrawn(held).forEach(emit)
                    return undefined
                  }
                  if (asked._tag === "run") {
                    const reason: Refusal | undefined =
                      (entered === undefined ? undefined : lostRefusal(entered.wait)) ??
                      runRefusal(
                        slot,
                        "person",
                        held.approval.action === "run" ? held.approval.nextRunVersion : undefined,
                        entered?.wait.second === true,
                      ) ??
                      startRefusal(slot, asked.runnable, entered?.wait.asked) ??
                      (files?._tag === "Changed"
                        ? { _tag: "NextFilesChanged" }
                        : questionStale
                          ? { _tag: "QuestionGone" }
                          : // Last: it takes the render, which only a run that starts may do.
                            files?._tag === "Same" && !takeKept(slot.index, files.kept)
                            ? { _tag: "NextFilesChanged" }
                            : undefined)
                    if (reason !== undefined) {
                      withdrawn(held).forEach(emit)
                      return { _tag: "Refused", reason } as const
                    }
                  }
                  if (entered !== undefined) entered.wait.approved = true
                  settle(held)
                  emit({ _tag: "ApprovalResolved", approval, approved: true })
                  if (asked._tag !== "run") return asked
                  // Read in this step: saving the answer waits, and a render can start meanwhile.
                  const kept = files?._tag === "Same" ? files.kept : undefined
                  return {
                    ...asked,
                    kept,
                    accepts: kept === undefined ? undefined : acceptsOf(slot.index, kept, policy),
                    read: runReadsOf(slot, asked.runnable),
                  }
                })
                if (approved === undefined) return
                switch (approved._tag) {
                  case "Refused":
                    return approved
                  case "run": {
                    const { kept } = approved
                    yield* start(
                      slot,
                      approved.runnable,
                      approved.answer?.choice,
                      approved.fails,
                      approved.accepts,
                      // Only an agent's run waits for approval (`asksApproval`): approved, it is still the agent's.
                      "agent",
                      approved.read,
                      entered?.wait,
                    ).pipe(
                      Effect.onExit((exit) =>
                        kept === undefined || Exit.isSuccess(exit)
                          ? Effect.void
                          : Scope.close(kept.scope, Exit.void),
                      ),
                    )
                    return
                  }
                  case "act":
                    if (trust._tag === "Untrusted")
                      return yield* bugInRunbooks("an approval held in an untrusted session")
                    yield* credentials.act(
                      slot.index,
                      approved.action,
                      trust.runner.openProvider,
                      "agent",
                    )
                    return
                  case "stop":
                    yield* stopWaiting(slot, approved.action)
                    yield* approved.action === "cancel" ? stop(slot, "keep") : reset(slot)
                    return
                }
              }),
            )
          }).pipe(Effect.ensuring(entered === undefined ? Effect.void : release(entered.wait))),
        )
        return yield* run?.copy === undefined ? answer : diskReads.withPermit(answer)
      }).pipe(Effect.scoped),

    denyApprovals: lock.withPermit(update(denyAll)),

    instructionModeChanged: lock.withPermit(
      Effect.suspend(() => (closing() ? Effect.void : update(() => {}))),
    ),

    outputs: () =>
      Object.fromEntries(
        slots.flatMap((slot) => {
          const outputs = outputsPublished(slot)
          return outputs === undefined ? [] : [[slot.id, outputsView(outputs)]]
        }),
      ),

    repositories: () =>
      slots.flatMap((slot) => {
        const state = runAt(slot.index)?.state
        return state?._tag === "Done" ? Option.toArray(state.repository) : []
      }),

    askedBy: (origin) => {
      if (origin === "agent") agentAsked = true
    },

    closing,
    markUsed: (at, save) =>
      saver.markUsed(at, save).pipe(
        Effect.as(save),
        Effect.catch((error) => Effect.as(logStoreError(error), false)),
      ),
    close: lock.withPermit(
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (closing()) return
          yield* update(denyAll)
          closeState = "closing"
          yield* Effect.forEach(slots, (slot) => stop(slot, "keep"), {
            concurrency: "unbounded",
            discard: true,
          })
          yield* Scope.close(scope, Exit.void)
          yield* update((emit) => emit({ _tag: "SessionClosed" }))
          forgetCompiledLists()
          closeState = "closed"
          yield* PubSub.publish(changed, undefined)
          yield* saver.close(log.end()).pipe(Effect.catch(logStoreError))
        }),
      ),
    ),
  }

  yield* update((emit) => {
    for (const slot of slots) {
      const form = formNowAt(slot.index)
      if (form !== undefined) logFields(slot, fieldViews(form, formSourcesOf(slot.index)), emit)
      const run = runAt(slot.index)
      if (run === undefined) continue
      flush(run, emit)
      if (run.state._tag === "Done")
        emit({ _tag: "OutputsPublished", block: slot.id, outputs: outputsView(run.state.outputs) })
    }
  })
  // Subscribed before the loop runs, so no change made before its first take is missed.
  const wake = yield* Scope.provide(scope)(PubSub.subscribe(changed))
  yield* Effect.forkIn(Effect.forever(Effect.andThen(PubSub.take(wake), letThrough)), scope)
  if (options.watch !== undefined)
    yield* Effect.forkIn(
      options.watch(
        session,
        () => heldFiles,
        () => folderRead?._tag === "Read",
      ),
      scope,
    )
  return session
})

export const makeSession = Effect.fnUntraced(function* (
  options: Parameters<typeof openSession>[0],
) {
  const scope = yield* Scope.make()
  yield* Scope.addFinalizer(scope, Effect.sync(forgetCompiledLists))
  return yield* openSession(options, scope).pipe(
    Effect.onError(() => Scope.close(scope, Exit.void)),
  )
})
