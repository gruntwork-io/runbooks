/**
 * One open runbook: its document, every block's run, the trust state and the
 * event log. Everything a session holds lives in `makeSession`'s closure and
 * its scope; closing the session closes the scope, which interrupts its runs.
 *
 * A block's status is derived, never set: `statusOf` reads the block's node,
 * its latest run, its form, the trust state and the blocks it waits for.
 * After every change the session derives every status again and logs a
 * `BlockStatusChanged` for each one that moved, and a `BlockActionsChanged`
 * for each whose actions changed while its status did not.
 *
 * A form is done while it is submitted and nothing stops it: a change that
 * makes it invalid takes it out of `Done`, and fixing it brings it back, as
 * the app's Inputs keeps a submitted form submitted. Outputs exist exactly
 * while a block is done, so a form's are derived the same way, and so are a
 * credential block's, from what its provider gave (`./credentials.ts`).
 *
 * Concurrency: a command that changes a block's run or values (run, submit,
 * cancel, reset, set or confirm values, answer an approval, close) holds the
 * session's lock for its whole length. A run's own events and its end are
 * recorded without the lock, each in one synchronous step.
 *
 * Finishing: the first run of a task that finishes the session
 * (`TaskBlock.finishesSession`) to end Done with outcome `success`
 * finishes it, once, in the step its end is recorded in. The session stays
 * open; nothing after undoes it.
 *
 * Approvals: while the settings say so, an agent's run, and its credential
 * action that uses or forgets a login, waits for the person (`Approval`):
 * the session holds it, at most one for each block, against what it was
 * asked with. After every change the session withdraws each approval whose
 * block moved since, in the same step, so the person only ever approves
 * what the agent asked for, as it would start now. A session saves none.
 *
 * Saving: after every change the session saves each block's form, run,
 * submit and credential that changed, its trust, and that it finished,
 * through its `SessionSaver`, one save at a time. A resumed session starts from what `resumeOf` let it take
 * back, and its first save writes every block as it holds it, so what it
 * did not take back is not offered again.
 */
import nodePath from "node:path"
import type { Duration } from "effect"
import {
  Array as Arr,
  Cause,
  Clock,
  Context,
  DateTime,
  Effect,
  Equal,
  Exit,
  FiberMap,
  Function,
  Option,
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
  labelsOf,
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
  templateText,
} from "@runbooks/blocks-core/form"
import {
  type AnyBlock,
  cosmeticPropsOf,
  lookupOf,
  markdownPropsOf,
  type Registry,
  shownPropsOf,
  viewDataOf,
  viewPropsSchema,
} from "@runbooks/blocks-core/registry"
import { type Blocker, BlockStatus, type Outcome } from "@runbooks/blocks-core/status"
import {
  CredentialAction,
  holdsRun,
  statusOf as credentialStatus,
  targetText,
} from "../credential/lifecycle.ts"
import type { CredentialState } from "../credential/lifecycle.ts"
import type { CredentialEnv } from "../credential/provider.ts"
import { type ConfigError, ConfigWarning, MAX_ERRORS, type Span } from "../document/configError.ts"
import { type FoundError, FoundErrors } from "../document/foundErrors.ts"
import { bugInRunbooks, bugInRunbooksError } from "../errors/bug.ts"
import type { SessionDatabaseError } from "../errors/index.ts"
import {
  type BlockNode,
  type ConfiguredNode,
  type DocumentHash,
  type ParseResult,
  type RunbookDocument,
  withError,
  type WrittenInput,
} from "../document/document.ts"
import type { ContentHash } from "../document/contentHash.ts"
import type { TreeNode } from "../document/tree.ts"
import type { FileFact } from "../document/files.ts"
import {
  type FillSources,
  fill,
  fillJson,
  fillMarkdown,
  fillProps,
  holdsReference,
  jsonHoldsReference,
  type FilledMarkdown,
} from "../document/fill.ts"
import { cutText } from "../cut-text.ts"
import { noticesWith, type QuestionWords, shownQuestion, shownReadFailure } from "./blockWords.ts"
import { type PatternScope, withPatternScope } from "../domain/boilerplate/goRegex.ts"
import { said, saidBlock, saidPath } from "../domain/boilerplate/said.ts"
import { templateExpressionAt } from "../domain/boilerplate/templateString.ts"
import { blockMarkdownTree } from "../document/markdown.ts"
import { nearest } from "../document/nearest.ts"
import { blockName } from "../document/graph.ts"
import {
  namedFileLocation,
  onlyShows,
  pointSpan,
  SHOWN_SHARED_PROPS,
  startParse,
} from "../document/parse.ts"
import { outputsRead, templateReferences } from "../document/templateReferences.ts"
import { valueAt } from "../document/valueTemplate.ts"
import { maskOutput } from "../domain/exec/outputValues.ts"
import { fitPlan, PlanSummary } from "../domain/plan/summary.ts"
import { redactSecrets } from "../domain/vcs/redact.ts"
import { conditionHolds, enclosingConditions } from "../document/showCondition.ts"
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
  EventEnvelope,
  type EventPage,
  FieldView,
  type FilesOnDisk,
  Forbidden,
  type Instruction,
  type FileChange,
  type Finished,
  type LogLine,
  type LogPage,
  LIMITS,
  type NextFiles,
  type NextFilesState,
  type NextFilesVersion,
  LookupRefused,
  type LookupRefusal,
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
  type ReferenceSource,
  type Refusal,
  RunId,
  type ScriptFile,
  type ScriptFiles,
  type ReloadFilesResult,
  type ReloadHeld,
  type RunResult,
  type SessionId,
  type SessionSummary,
  type NotSaved,
  type SessionView,
  type SetValuesResult,
  type EnterOutputsResult,
  ShownView,
  type ViewDataView,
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
  fieldOutputsOf,
  linkedFieldsOf,
  isReadable,
  optionsWaitFor,
  fieldsReading,
  readsOthers,
  renderingFieldsOf,
  viewValuesOf,
  inputReader,
  inputsIn,
  makeForm,
  sectionsOf,
  outputsOf,
  restoreValues,
  resumeValues,
  savedValuesOf,
  unreviewedOf,
  valuesOf,
} from "./form.ts"
import {
  type CredentialSlot,
  makeCredentials,
  type OpenProvider,
  type ProviderNetwork,
  savedLoginOf,
  type SourceRun,
} from "./credentials.ts"
import { type RoleRead, roleIdOf } from "./roleIds.ts"
import { makeCredentialStore } from "./credentialStore.ts"
import {
  type BaseEnvironment,
  buildRunEnv,
  credentialFailed,
  credentialSource,
  type EnvConflict,
  type EnvSource,
  ownEnv,
  type PathNotRead,
  taskSource,
  withReserved,
} from "./env.ts"
import { filesOnDiskOf, sameFiles } from "./filesOnDisk.ts"
import { readersOfOutsideState } from "./outsideState.ts"
import { trustChangesOf } from "./rememberedTrust.ts"
import {
  draftNextRun,
  envOutputs,
  nextRunProblems,
  nextRunScript,
  type NextRunDraft,
  type NextRunScripts,
  type ReferenceRead,
  sensitiveNames,
  versioned,
  type Versioned,
} from "./nextRun.ts"
import { type Held, hold, redacted, reveal, visible } from "./held.ts"
import type { Linked, LinkLookup, ValueRender } from "./linked.ts"
import type { Copied, CopyFailed, RunFiles, RunWrote } from "./runFiles.ts"
import { boundedRead, viewInputOf, viewReadKey } from "./viewData.ts"
import type { NextFilesRead, Owned } from "../domain/files/nextFiles.ts"
import { newNextFilesVersion, ownedAfter, readsKey, renderFailure, renderKey } from "./nextFiles.ts"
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
  type SavedOutputs,
  type SavedReview,
  type SavedOwned,
  type SavedRun,
  type SessionSaver,
} from "./sessionStore.ts"
import { makeWindow, type Window, type WindowBounds } from "./window.ts"

/** Lines of a run's log the session keeps. Older lines are dropped; a log page says where it starts. */
export const MAX_RUN_LOG_LINES = 10_000

/**
 * The characters of a run's log the session keeps, its lines' text, as a
 * saved log counts them (MAX_SAVED_LOG_CHARS): past it, as past
 * MAX_RUN_LOG_LINES, older lines are dropped. MAX_RUN_LOG_LINES lines of
 * about 200 characters, a wide terminal's, fit; a run that writes longer
 * lines keeps fewer, down to 128 at LIMITS.maxLogLineLength, so a session
 * holds about 2 million characters per run, not 160 million.
 */
export const MAX_RUN_LOG_CHARS = 2_097_152

/** What a cut line ends with: how many characters of it were cut. */
const cutNote = (cut: number): string =>
  ` … [Runbooks cut the rest of this line: ${cut} characters]`

/** The characters of its own a cut line keeps, with room for the longest note. */
const CUT_LINE_KEEPS = LIMITS.maxLogLineLength - cutNote(Number.MAX_SAFE_INTEGER).length

/**
 * Where, in a filled prop's text, the first `{{ }}` it still holds starts:
 * its character, from 1. A PropError says this, and quotes nothing of the
 * text: a prop such as GoogleAuth's `oauthClientSecret` may hold a secret,
 * as written or from an answer no form marks sensitive. A value's
 * template quotes nothing of an action either (valueTemplate.ts).
 */
const templateAt = (text: string): number => Math.max(templateExpressionAt(text), 0) + 1

/**
 * The renders of values' templates a session keeps (`valueRenders`) at
 * least: more if its forms may hold more parts (`LIMITS.maxValues` for
 * each field), so what the forms read now is never put out, and a read
 * never asks for one again.
 */
const VALUE_RENDERS_KEPT = 1_024

/**
 * What a value's render (`SessionOptions.renderValue`) gave, and how long
 * it had the renderer, in milliseconds: whether it was stopped at its
 * time limit.
 */
export interface TimedRender {
  readonly render: ValueRender
  readonly millis: number
  readonly tookTooLong: boolean
}

/**
 * A line as a run's log holds it, taken `at`, in at most
 * `LIMITS.maxLogLineLength` characters: `text` as it is, or, when it is
 * longer or the run cut it already (`cut` characters left out), its start
 * and a note of how many characters were cut. A start never ends in half a
 * character.
 */
function logLine(at: DateTime.Utc, stream: LogLine["stream"], text: string, cut = 0): LogLine {
  if (cut === 0 && text.length <= LIMITS.maxLogLineLength) return { stream, text, at }
  const start = cutText(text, CUT_LINE_KEEPS)
  return { stream, text: start + cutNote(cut + text.length - start.length), at }
}
/** How often a run's new log lines go out, as one `LogLines` event. */
const LOG_FLUSH_INTERVAL: Duration.Input = "250 millis"

/**
 * How long RunBlock waits, under the session's lock, for a block to say
 * whether a run meets its question (`questionMet`). A block that answers
 * no sooner counts as asking nothing: the run starts with no answer, and
 * must look again itself (`TaskQuestion.ask`).
 */
const QUESTION_TIMEOUT: Duration.Input = "2 seconds"

/** The task blocks among `B`. */
type TaskOf<B> = Extract<B, { readonly class: "task" }>

/**
 * What a session runs its blocks with, every service it needs provided. The
 * engine hands it to a session only when the person trusts it: before that,
 * a session can do no I/O.
 */
export interface Runner {
  /** Starts a task block's run. What it holds in `scope` is released when the run ends. */
  readonly start: (
    block: TaskOf<AnyBlock>,
    props: unknown,
    input: TaskInput<string>,
    scope: Scope.Scope,
  ) => Stream.Stream<TaskEvent<string, unknown>, TaskError>
  /**
   * Asks a task's block whether what a done run that a resumed session
   * took back left is still there as it left it (`TaskBlock.checkResumed`):
   * None for a block that doesn't check. It dies as the block's check
   * does, or as the block throws as it is asked, which the session takes
   * as an answer that can't tell.
   */
  readonly checkResumed: (
    block: TaskOf<AnyBlock>,
    props: unknown,
    resumed: ResumedRun,
  ) => Effect.Effect<Option.Option<ResumedCheck>>
  /** Makes the working folder and resolves each path a run names inside its root (`resolvePaths`). */
  readonly resolve: (
    at: RunRoots,
    named: Readonly<Record<string, RootedPath>>,
    repository: string | undefined,
  ) => Effect.Effect<Record<string, string>, PathOutsideRoot | TaskFailed>
  /**
   * Asks a task's block whether a run with this input meets its question
   * now (`TaskQuestion.ask`), with the block's services, as `start` runs
   * it: None for a block that asks none. It dies as the block's check
   * does, or as the block throws as it is asked.
   */
  readonly ask: (
    block: TaskOf<AnyBlock>,
    props: unknown,
    input: QuestionInput<string>,
  ) => Effect.Effect<Option.Option<Question>>
  /** Makes the files a process task's script writes to, in a folder that goes when the scope closes. */
  readonly makeRunFiles: Effect.Effect<RunFiles, TaskFailed, Scope.Scope>
  /** Reads, within bounds, what the script wrote to them. */
  readonly readRunFiles: (files: RunFiles) => Effect.Effect<RunWrote, TaskFailed>
  /** Copies what the script left in `$GENERATED_FILES` (`from`) into the generated folder (`to`). */
  readonly copyGenerated: (from: string, to: string) => Effect.Effect<Copied, CopyFailed>
  /** Reads, within bounds, the plans the script left in `$RUNBOOK_PLAN_DIR`: none when it left none. */
  readonly readPlan: (files: RunFiles) => Effect.Effect<Option.Option<PlanSummary>>
  /** Opens a credential block's provider by its registry name, in the scope it is given. */
  readonly openProvider: OpenProvider
  /**
   * Reads a block's view data (`ViewData.read` in the block contract) with
   * the block's services, as `ask` asks a task's question. It never fails:
   * what goes wrong is the block's to say in its data. It dies as the
   * block's read does, or as the block throws as it is asked.
   */
  readonly readViewData: (
    block: AnyBlock,
    props: unknown,
    input: ViewInput,
  ) => Effect.Effect<unknown>
  /**
   * Renders what a task's run would write into its output folder
   * (`TaskBlock.renderOutput`) into `into`, with its block's services.
   * What the render holds is released when it ends.
   */
  readonly renderOutput: (
    block: TaskOf<AnyBlock>,
    props: unknown,
    reads: TaskReads,
    into: string,
  ) => Effect.Effect<void, TaskError>
  /**
   * Makes an empty folder of its own, owner-only, in `parent`, which it
   * makes too: a render goes there. The folder goes when the scope closes.
   */
  readonly makeRenderFolder: (parent: string) => Effect.Effect<string, TaskFailed, Scope.Scope>
  /**
   * Reads what a run that writes the render in `rendered` would change in
   * `output`, by what the block owns there (`readNextFiles`).
   */
  readonly readNextFiles: (
    rendered: string,
    output: string,
    owned: Owned,
  ) => Effect.Effect<NextFilesRead, TaskFailed>
  /**
   * Asks a task's lookup (`TaskBlock.lookup`) with the block's services, as
   * `ask` asks a question. It fails as the lookup does, and dies as its
   * block does, or as the block throws as it is asked.
   */
  readonly lookup: (
    block: AnyBlock,
    props: unknown,
    input: LookupInput,
    request: Schema.Json,
  ) => Effect.Effect<Schema.Json, LookupFailed | LookupBadRequest>
}

/**
 * Whether the person trusts the session. Only a trusted one can run a block.
 * A trusted one is `chosen` while a person trusted the document it holds
 * (`TrustSession`, or the trust a resumed session gets back, or the trust a
 * session gets when it opens on what the person trusted until it changed),
 * or chose it with `ReloadFiles` over one they had: only such a document's
 * hash is saved as trusted. A watcher's reload clears it, as the person has
 * not read the runbook it took, and so does forgetting the runbook's
 * trust; the session stays trusted.
 */
type Trust =
  | { readonly _tag: "Untrusted" }
  | { readonly _tag: "Trusted"; readonly runner: Runner; readonly chosen: boolean }

// ---------------------------------------------------------------------------
// Logs
// ---------------------------------------------------------------------------

/**
 * Splits `items`, in order, into runs whose `size` adds up to at most
 * `limit`, each with the place of its first item. An item over `limit` is
 * a run of its own.
 */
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

/** A log line's characters as JSON. */
const lineChars = (line: LogLine) => JSON.stringify(line).length

const encodeEnvelope = Schema.encodeSync(Schema.toCodecJson(EventEnvelope))
/** An event's characters as JSON, as a client receives it. */
const envelopeChars = (envelope: EventEnvelope) => JSON.stringify(encodeEnvelope(envelope)).length

/** What a run's log keeps (`MAX_RUN_LOG_LINES`, `MAX_RUN_LOG_CHARS`), each line its text. */
const RUN_LOG: WindowBounds<LogLine> = {
  items: MAX_RUN_LOG_LINES,
  chars: MAX_RUN_LOG_CHARS,
  charsOf: (line) => line.text.length,
}

/** What a session's event log keeps (`LIMITS.keptEvents`, `LIMITS.keptEventChars`), each event as JSON. */
const EVENT_LOG: WindowBounds<EventEnvelope> = {
  items: LIMITS.keptEvents,
  chars: LIMITS.keptEventChars,
  charsOf: envelopeChars,
}

// ---------------------------------------------------------------------------
// Blocks and runs
// ---------------------------------------------------------------------------

/** A block another one waits for, and the capability it waits on. */
interface Wait {
  readonly target: number
  readonly blocker: Extract<Blocker, { _tag: "WaitingFor" }>
  /**
   * It waits only to read the target's outputs, naming it in no prop such
   * as `dependsOn`: the outputs a cancelled rerun keeps (`Failed.kept`)
   * satisfy it.
   */
  readonly outputsOnly: boolean
}

/** A task with no configuration errors: what running it needs. */
interface Runnable {
  /** Its node: its task block, and its props. */
  readonly node: ConfiguredNode<"task">
  readonly outputs: OutputDecls<string>
  /** It runs alone (`TaskBlock.exclusive`). */
  readonly exclusive: boolean
  /** A run that passes leaves it nothing more to do (`TaskBlock.staysDone`). */
  readonly staysDone: boolean
  /** The Files panel lists the repository it makes (`TaskBlock.listsRepository`). */
  readonly listsRepository: boolean
  /** It runs commands: the `process` effect. */
  readonly runsCommands: boolean
}

/** The outputs of one block that another's templates read. */
interface OutputsRead {
  readonly index: number
  readonly id: BlockId
  readonly keys: ReadonlySet<string>
}

/** A block a client can address: every block with an id. */
interface Slot {
  readonly index: number
  readonly node: BlockNode
  readonly id: BlockId
  /** The blocks it waits for, from the document's edges, each once. */
  readonly waits: ReadonlyArray<Wait>
  /** The blocks whose values it reads (`inputsId`), in the order written, each once. */
  readonly reads: ReadonlyArray<{ readonly index: number; readonly id: BlockId }>
  /** The outputs its templates read: each block once, with the keys read. */
  readonly readsOutputs: ReadonlyArray<OutputsRead>
  /**
   * The outputs a task's `env` reads, by block, each of which a person may
   * enter a value in place of (`EnterOutputs`): none for any other block.
   */
  readonly envOutputs: ReadonlyMap<BlockId, ReadonlySet<string>>
  /**
   * Whether it is a script task that reads state outside the session
   * (`readersOfOutsideState`): its outputs from an earlier session's run are
   * marked (`BlockView.fromEarlierRun`).
   */
  readonly readsOutsideState: boolean
  readonly runnable: Option.Option<Runnable>
  /** A form's declared outputs, published while it is done. None for another block. */
  readonly formOutputs: FormOutputDecls
}

/**
 * What one read of forms' sources has read (`readSoFar`): each form's
 * fields as a linked default reads them (`linkedFieldsOf`), and each form
 * block's outputs, by its index.
 */
interface ReadSoFar {
  readonly values: Map<number, ReadonlyMap<string, Linked<Held<FieldValue>>> | undefined>
  readonly outputs: Map<number, ReadonlyMap<string, Held<string>> | undefined>
}

type RunState =
  | {
      readonly _tag: "Running"
      /** Closing it interrupts the run. */
      readonly scope: Scope.Closeable
      /** Held until the run ends well, then published. */
      readonly outputs: Map<string, Held<string>>
      readonly env: Map<string, Redacted.Redacted<string>>
      warned: boolean
      /** The exit code that made the run a warning (`ExitWarning`), once it said so. */
      exitCode: number | undefined
      /** The folder the task makes its repository in, once resolved. */
      repository: Option.Option<string>
      /** The branch the run last said that repository is on (`CheckedOut`). */
      branch: Option.Option<string>
      /**
       * The outputs the block published as this run started: its done run's,
       * or those a cancelled run kept. A cancel keeps them published
       * (`Failed.kept`); a reset's stop drops them first (`stop`), so nothing
       * comes back that the reset withdraws.
       */
      kept: Option.Option<ReadonlyMap<string, Held<string>>>
    }
  | {
      readonly _tag: "Done"
      readonly outcome: Outcome
      /** The exit code that made it a warning, which its status carries; absent: none. */
      readonly exitCode?: number
      readonly outputs: ReadonlyMap<string, Held<string>>
      /** What the run's script wrote to `$RUNBOOK_ENV`, for the blocks that name it in `envFrom`. */
      readonly env: ReadonlyMap<string, Redacted.Redacted<string>>
      /** The repository the task made, for a task that names it with `repository`. */
      readonly repository: Option.Option<RepositoryRef>
    }
  | {
      readonly _tag: "Failed"
      readonly error: TaskError
      /**
       * A run cancelled after a done one keeps that run's outputs published
       * (`Running.kept`), so the blocks that read them still can, though the
       * block is no longer done (blocks/core/status.ts). None for any other
       * failure, and for a cancel of a block that was not done.
       */
      readonly kept: Option.Option<ReadonlyMap<string, Held<string>>>
    }

type Running = Extract<RunState, { readonly _tag: "Running" }>

/** A block's latest run. A block with none is idle. */
interface Run {
  readonly id: RunId
  /**
   * Its block as it ran. Its place holds only while it runs: a reload waits
   * until no run runs, and moves a run it keeps to its block's new place
   * (`reloadedRecord`).
   */
  readonly slot: Slot
  readonly log: Window<LogLine>
  /** Lines before this place have gone out in a `LogLines` event. */
  flushed: number
  state: RunState
  /**
   * The files the run touched, by absolute path, each with its latest
   * change, in the order first touched: the first `LIMITS.maxRunFiles`.
   */
  readonly files: Map<string, FileChange["change"]>
  /** Whether the run touched more paths than `files` holds. */
  filesTruncated: boolean
  /**
   * What the run found (`TaskBlock.findings`), the latest it gave, encoded
   * as its view is sent it (`keptFindings`). Sent only once the run ended.
   */
  findings: Schema.Json | undefined
  /**
   * What the plans its script left in `$RUNBOOK_PLAN_DIR` will change, read
   * once the script exited, whatever its exit code, and cut to
   * `LIMITS.maxPlanChars`. Sent only once the run ended.
   */
  plan: PlanView | undefined
  /**
   * Whether it is a done run the session took back whose block checks it
   * (`TaskBlock.checkResumed`), until the session is trusted and checks it
   * (`checkResumed`).
   */
  awaitsCheck: boolean
  /**
   * For a run of a task that renders its output, what its block's runs left
   * in its output folder (`Written`): the block's before the run, as it
   * starts, and what the run wrote over that once it wrote it all, not once
   * it failed or was stopped part way. Absent before the block's first run
   * wrote any.
   */
  written: Written | undefined
  /**
   * Who asked for it: a person, auto-accept acting for one, or an agent,
   * whose run a person may have approved. None for a run an earlier
   * session ran. A change its outputs make to what a task that renders its
   * output reads is theirs (`ReadsChanged`).
   */
  readonly origin: Origin | undefined
  /**
   * Whether the outputs the run leaves published, its own when it is done or
   * those it kept when it was cancelled, are the ones an earlier session's
   * run made: the session took the run back, or a cancelled rerun of one
   * kept them. A run that ends well made its own.
   */
  fromEarlierRun: boolean
}

/**
 * What the latest run of a task that renders its output wrote, which its
 * next run goes by: the files it touched, and what its block's runs left
 * there (`Written`), which tells a person's edit from the block's own. A
 * run's own, until a reset takes the run away: the block then keeps it
 * (`BlockRecord.wrote`), as the files are still there.
 */
interface Wrote {
  /** The run it is of, which a render of the next files is keyed by. */
  readonly run: string
  readonly files: ReadonlyMap<string, FileChange["change"]>
  readonly filesTruncated: boolean
  readonly written: Written | undefined
}

/** What `run` wrote, as it stands: its files and `written` are the run's own, noted as it goes. */
const wroteOf = (run: Run): Wrote => ({
  run: run.id,
  files: run.files,
  filesTruncated: run.filesTruncated,
  written: run.written,
})

/**
 * What the runs of a task that renders its output left there: its output
 * folder, and each file they wrote there and have not removed since, with
 * the hash of what they wrote (`Owned`). A file a run left as it was keeps
 * what an earlier run wrote. A file in the output folder not as this has it
 * is one a person changed, or one the block never wrote: a next file
 * `edited`, which auto-accept holds.
 */
interface Written {
  readonly output: string
  readonly files: Owned
}

const NOTHING_OWNED: Owned = new Map()

/** What `written` owns in `output`: nothing for another folder, as a repository cloned again elsewhere. */
const ownedIn = (written: Written | undefined, output: string): Owned =>
  written?.output === output ? written.files : NOTHING_OWNED

/**
 * A task's next files, rendered and read, which the session keeps while it
 * shows them (`ShownView.nextFiles`): an Update that names their version
 * writes this render.
 */
interface KeptRender {
  /** What it was rendered from (`renderKey`). */
  readonly key: string
  readonly version: NextFilesVersion
  /** The folder it is in, which goes when `scope` closes. */
  readonly folder: string
  readonly scope: Scope.Closeable
  /** The task's output folder, absolute. */
  readonly output: string
  /** What the block's runs own there (`ownedIn`), which the read went by. */
  readonly owned: Owned
  readonly read: NextFilesRead
}

/**
 * The next files a run accepts, and what it leaves as they are: nothing,
 * for a run a person or an agent asked for, which writes over an edited
 * file once the person saw it; or each edited file (`NextFile.edited`), for
 * auto-accept, which holds them for the person.
 */
interface Accepts {
  readonly kept: KeptRender
  readonly holds: "nothing" | "edited"
}

/**
 * Who changed what a task that renders its output reads that a person or
 * an agent sets, its values and the outputs it reads (`readsKey`), since
 * its latest run started: what auto-accept goes by. A change no one asked
 * for, as opening, trusting or reloading the session makes, is no one's.
 */
interface ReadsChanged {
  /** What it read, as last seen (`readsKey`). */
  readonly seen: string
  readonly by: ReadonlySet<Origin>
}

/** What a render of a task's next files is of, as the session asked for it. */
interface NextFilesRequest {
  readonly key: string
  readonly block: TaskOf<AnyBlock>
  readonly props: unknown
  readonly reads: TaskReads
  readonly at: RunRoots
  readonly named: Readonly<Record<string, RootedPath>>
  /** What the task's runs left in its output folder (`Written`). */
  readonly written: Written | undefined
}

/**
 * A task's next files (`BlockRecord.nextFiles`): what it shows, what it
 * last asked to render, and the render it keeps while it shows one as
 * rendered. A render that ends for another request than `asked` is stale,
 * and dropped.
 */
interface NextFilesHeld {
  readonly asked: NextFilesRequest
  shown: NextFilesState
  kept: KeptRender | undefined
}

/**
 * What a synchronous pass over the session's blocks has worked out so far
 * (`inOnePass`). Nothing either reads changes within a pass.
 */
interface Pass {
  /**
   * The statuses decided. A block's status asks for the status of each
   * block it waits for, so without them a ladder of blocks that each wait
   * for the two before costs about 1.5 times more per block.
   */
  readonly statuses: Map<number, BlockStatus>
  /**
   * The runs running, in the runbook's order, once a block asked
   * (`exclusiveOf`). Each task's status asks, so without it a pass reads
   * every block's record once per task.
   */
  running: ReadonlyArray<Run> | undefined
}

/** The outputs a run leaves published: a done run's, or those a cancelled one kept. */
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

/**
 * Where a form block is in its Submits, as the session saves it
 * (`SubmitState`), with the form as its latest Submit took it once it had
 * one: what a credential block reads of it (`signInFormAt`), which a reset
 * leaves. From its first Submit on, its readers get each change live
 * (`readsLive`): a reset undoes the Submit, not that. A task's own form,
 * and a form nested in a task, have no Submit.
 */
type Submit =
  | { readonly state: "never" }
  | { readonly state: "submitted" | "reset"; readonly last: Form }

const NEVER_SUBMITTED: Submit = { state: "never" }

/** A block's form: a form block's, or a task's own. */
interface BlockForm {
  /** As it is now. */
  now: Form
  /** As it starts, from its defaults: what its readers get until its first Submit. */
  readonly start: Form
  submit: Submit
}

/**
 * One field's renders (`BlockRecord.fieldRenders`): the time the renders it
 * started since a step last moved a value or an output (`movePlace`), or a
 * reload kept its block (`reloadedRecord`), have had the renderer, at most
 * `LIMITS.previewTimeLimitMillis` between them, as one preview's render;
 * how many it runs or holds; and their turns, one at a time (`lock`), so
 * each starts with what the ones before it left.
 */
interface FieldRenders {
  spentMillis: number
  held: number
  readonly lock: Semaphore.Semaphore
}

/**
 * Gives each field in `fieldRenders` its time again. A field that runs or
 * holds a render keeps its turns, which the render's end counts down; one
 * that none runs or holds is forgotten, so the session holds the time of
 * no field read no more.
 */
const giveTimeAgain = (fieldRenders: Map<string, FieldRenders>): void => {
  for (const [field, queue] of fieldRenders)
    if (queue.held === 0) fieldRenders.delete(field)
    else queue.spentMillis = 0
}

/**
 * A read of a block's view data the block asked for: what it reads, as a
 * key (`viewReadKey`), and with what; the ask's own number, which no other
 * ask of the session has; and whether that read ended and shows. A read's
 * result is taken only while its block's ask has its number, so one that
 * ends after its block asked for another, or after a reset, is dropped.
 */
interface ViewDataAsk {
  readonly key: string
  readonly token: number
  readonly input: ViewInput
  readonly ended: boolean
}

/**
 * A block's view data (`ShownView.viewData`): what it shows now, and the
 * read it last asked for, if it asks for one (`ViewDataAsk`).
 */
interface BlockViewData {
  readonly shown: ViewDataView
  readonly asked: ViewDataAsk | undefined
}

/**
 * The most distinct failures of one block's view data reads the session
 * logs: a block whose read fails a new way each time would otherwise log a
 * line at each read, as long as the session is open.
 */
const MAX_READ_FAILURES_LOGGED = 4

/**
 * The failures of a block's view data reads logged, as logged
 * (`shownReadFailure`): each once, up to `MAX_READ_FAILURES_LOGGED`, and
 * whether one past them was logged as the rest not being. It is kept across
 * a reload, so a block that fails alike after it logs nothing more.
 */
interface LoggedReadFailures {
  readonly messages: ReadonlyArray<string>
  readonly rest: boolean
}

/** What a failed read of a block's view data logs: its message, or that the rest aren't logged. */
type ReadFailureToLog =
  | { readonly _tag: "Message"; readonly message: string }
  | { readonly _tag: "Rest" }

/**
 * What the session holds of one block of its document, at the block's
 * place (`records`). A reload makes every block's record anew
 * (`reloadedRecord`), which says what becomes of each thing a record holds.
 */
interface BlockRecord {
  /** Its latest run: none while it is idle. */
  run: Run | undefined
  /**
   * For a task that renders its output, what its latest run wrote, kept
   * once a reset takes the run away, until a run of it starts (`wroteAt`):
   * a reset undoes the block's run, not the files it wrote, which a person
   * may have changed since. Saved with the session.
   */
  wrote: Wrote | undefined
  /** Its form: none for a block without one. */
  form: BlockForm | undefined
  /**
   * The warnings under it (`BlockView.notices`), oldest first, at most
   * `LIMITS.maxNotices`: none while it has none (`postNotice`). Not saved.
   */
  notices: Notices | undefined
  /**
   * Each of its form's fields' renders, by the field's name
   * (`fieldRendersOf`). A field's renders wait for no other field's, nor
   * spend their time. A render spends the time of the moves it started
   * between, never the next ones', and one asked for by no read since the
   * last move is not started. So between two moves the session's renders
   * take the renderer for at most that time for each field that holds a
   * template, besides one already running for each: the runbook's author
   * writes the fields, and neither a person nor an agent adds one. A
   * reload that keeps the block gives each field its time again
   * (`giveTimeAgain`).
   */
  readonly fieldRenders: Map<string, FieldRenders>
  /** The outputs of a done form or credential block, as last published. */
  published: ReadonlyMap<string, Held<string>> | undefined
  /** Its status as last logged. */
  status: BlockStatus | undefined
  /**
   * Its actions, and whether only its fields hold its run (`runNeedsInput`), as of its
   * status logged last, or its `BlockActionsChanged` since.
   */
  actionsLogged: string | undefined
  /** Its form's fields as last logged. */
  fieldsLogged: ReadonlyArray<FieldView> | undefined
  /** Its `filesOnDisk`, while it has one. */
  onDisk: FilesOnDisk | undefined
  /** Its view data, while the session reads it (`BlockViewData`). */
  viewData: BlockViewData | undefined
  /** When its latest read of its view data started, in milliseconds: the next starts `LIMITS.viewDataEveryMillis` after. */
  viewDataStarted: number | undefined
  /** The failures of its view data's reads logged so far (`LoggedReadFailures`). */
  viewDataFailuresLogged: LoggedReadFailures | undefined
  /** Its next files, while it is a task that renders its output and a run of it ended (`ShownView.nextFiles`). */
  nextFiles: NextFilesHeld | undefined
  /** When its latest render of its next files started, in milliseconds: the next starts `LIMITS.viewDataEveryMillis` after. */
  nextFilesStarted: number | undefined
  /**
   * For a task that renders its output, while it has a run, who changed
   * what it reads since that run started (`ReadsChanged`). Not saved: a
   * session opened again knows of no change.
   */
  readsChanged: ReadsChanged | undefined
  /** What it shows, as last logged. */
  shownLogged: ShownView | undefined
  /**
   * The trees it last made of the markdown it shows (`FilledMarkdown`),
   * which a step takes again for a text that fills to the same. At most one
   * entry for each text the block has.
   */
  readonly markdownFilled: FilledMarkdown
  /** Its next run as last drafted: its version, and what it was drafted from. */
  nextRun: Versioned | undefined
  /** The scripts its next run shows (`nextRunScriptsOf`), once read: none for a task that runs none. */
  nextRunScripts: { readonly scripts: NextRunScripts | undefined } | undefined
  /** The places whose values or outputs its next run reads (`readPlacesOf`), once read. */
  readPlaces: ReadonlySet<number> | undefined
  /** What waits for the person about it, if anything. */
  request: PersonRequest | undefined
  /**
   * The values a person entered in place of outputs a task's `env` reads
   * (`EnterOutputs`), by the output's block, then its key: none while it
   * holds none. Replaced whole at each change. Saved with the session.
   */
  entered: EnteredOutputs | undefined
}

/** Values entered in place of outputs, by the output's block's id, then its key (`BlockRecord.entered`). */
type EnteredOutputs = ReadonlyMap<string, ReadonlyMap<string, Held<string>>>

/**
 * What a block of a reloaded document held before the reload: nothing, for
 * a block the document did not have or one with no id, which no reload
 * follows; or its record, and whether the reload keeps the block
 * (`keepKeyOf`) or starts it over.
 */
type Before =
  | { readonly _tag: "New" }
  | {
      readonly _tag: "Kept" | "StartsOver"
      readonly record: BlockRecord
      /** Whether the block is at the place it had. */
      readonly stays: boolean
    }

/**
 * The record of a block of a reloaded document, from what it held before
 * (`before`) and its form as the new document makes it (`fresh`); of a
 * block of a document just opened, from nothing.
 *
 * A block the reload keeps keeps what it did: its run, its form and its
 * Submit, its notices, and the renders its fields run or hold, which keep
 * their turns. Their time is not kept: each field has its again
 * (`giveTimeAgain`), so templates that ran out of time together, as they
 * can on a busy machine, render again at a save. A render running at the
 * reload is not dropped, and its time counts against the field's when it
 * ends. A template that alone took over the limit fails again: the form
 * keeps its values, so the template is the same text, and its error is
 * kept for that text. One that starts over has done nothing, and its form
 * keeps the values of the fields it still has, unreviewed, as a resumed
 * session's form does.
 *
 * What the session last logged of a block, and its view data, follow its
 * id, kept or not, so the changes the next step derives compare against
 * them. A read its view data asked for that has not ended was asked for
 * its place: it goes unless the block stays there, and the block asks
 * again.
 *
 * What the session read of the document for a block (what it shows, its
 * next run) is read again: every place is new.
 *
 * What waited for the person about a block is withdrawn: it was asked
 * about the block as it was (`withdrawnByReload`).
 *
 * A block keeps the values a person entered in place of outputs, whether
 * the reload keeps it or starts it over, as its form keeps its values: one
 * its `env` no longer reads is not read (`enteredOf`).
 */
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
        : {
            now:
              kept?.form?.now ??
              (values === undefined ? fresh : restoreValues(fresh, savedValuesOf(values))),
            start: fresh,
            submit: kept?.form?.submit ?? NEVER_SUBMITTED,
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
    readsChanged: kept?.readsChanged,
    shownLogged: undefined,
    markdownFilled: new Map(),
    nextRun: undefined,
    nextRunScripts: undefined,
    readPlaces: undefined,
    request: undefined,
    entered: had?.entered,
  }
}

/**
 * What a block of a document just opened had before: nothing. Its record
 * (`reloadedRecord`) holds only its form, if it has one, as it starts.
 */
const NEW: Before = { _tag: "New" }

/** Each field of a block's record, by its name (`storeSizes`). */
const RECORD_FIELDS = Object.keys(reloadedRecord(NEW, undefined))

const sameStatus = Schema.toEquivalence(BlockStatus)
const sameShown = Schema.toEquivalence(ShownView)
const decodeRunId = Schema.decodeSync(RunId)

const sameFields = Schema.toEquivalence(Schema.Array(FieldView))

/** A block that names no files. */
const NO_FILES: RunbookTexts = new Map()
const NO_FILE_BYTES: RunbookFiles = new Map()

/**
 * `request` with the environment under `prefix` asked first
 * (`EngineOptions.envPrefixes`), and not again where the block asks it.
 */
const withEnvPrefix = (request: CredentialRequest, prefix: string | undefined): CredentialRequest =>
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

/** `$REPO_FILES`, for a process task's run: the repository the task names, as today's app gives it. */
const repoFiles = (at: RunRoots): { readonly REPO_FILES?: string } =>
  Option.match(at.repository, { onNone: () => ({}), onSome: (ref) => ({ REPO_FILES: ref.path }) })

/**
 * What any task's run may get of the blocks its reference props name
 * (`ReferencedBy` in the block contract): each key only while the block
 * gave it.
 */
interface Referenced {
  readonly repository?: RepositoryRef
  readonly gitCredential?: GitCredentialRef
}

/**
 * What a task reads when it runs: what it reads from the session (`reads`);
 * its environment; the session's roots and the repository it names, and
 * each path it names, resolved; the git credential its `git-credential`
 * prop names (`gitCredentialFor`), while its block's values hold one; and
 * the choice its RunBlock made of its question's (`answer`). It starts in
 * the repository, or else the working folder.
 */
const taskInput = (
  at: RunRoots,
  reads: TaskReads,
  { env, envSources }: RunEnvBuilt,
  paths: Readonly<Record<string, string>>,
  gitCredential: Option.Option<GitCredentialRef>,
  answer: string | undefined,
  rendered: RenderedOutput | undefined,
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
})

/** The `output` path a task that renders its output names, as its contract makes it name one. */
const outputOf = (paths: Readonly<Record<string, string>>): Effect.Effect<string> => {
  const output = paths["output"]
  return output === undefined
    ? bugInRunbooks("a task that renders its output names no `output` path")
    : Effect.succeed(output)
}

/** A run's environment, and which block gave each variable. */
type RunEnvBuilt = Pick<TaskInput, "env" | "envSources">

/** A block's notices (`BlockRecord.notices`). */
type Notices = Arr.NonEmptyReadonlyArray<Notice>

/**
 * What the engine says under the block of a run whose PATH wasn't read
 * again (`TaskBlock.freshPath`): that the run went on with the PATH it
 * had, over the entry point's reason. Its heading isn't the window's
 * notice's, "PATH wasn't read again", which says the same of every read.
 */
const pathNotReadNotice = ({ message }: PathNotRead): Notice => ({
  heading: "The run used the PATH from before",
  message,
})

/**
 * The question a run meets (`TaskQuestion.ask`), as every client gets it
 * (`shownQuestion`), with the choices it offers of its block's
 * (`Question.choices`).
 */
interface Met {
  readonly question: QuestionWords
  readonly choices: Arr.NonEmptyReadonlyArray<Choice<string>>
}

/**
 * A choice as a window draws it (`ChoiceView`): only one the person alone
 * gives is destructive or does more than its block (`effects`).
 */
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

/**
 * The choices of `offered`, its block's, that `question` names
 * (`Question.choices`), in the block's order. A key none of them has, or
 * no key, is ruled out by the block's types: a bug in Runbooks, which
 * never starts a run its question can't say the answers of.
 */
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

/** Whether `choice` is one of the block's that does more than it (`Choice.effects`): taken only in reply. */
const repliesOnly = (slot: Slot, choice: string): boolean =>
  Option.exists(
    slot.runnable,
    ({ node }) =>
      node.block.question?.choices.some(
        (offered) => offered.key === choice && offered.effects !== undefined,
      ) === true,
  )

/** Whether a window would show `a` and `b` alike, their choices among it. */
const sameQuestion = (a: QuestionView, b: QuestionView): boolean =>
  a.subject === b.subject &&
  a.subjectLabel === b.subjectLabel &&
  a.heading === b.heading &&
  a.message === b.message &&
  a.origin === b.origin &&
  a.choices.length === b.choices.length &&
  a.choices.every((choice, i) => choice.key === b.choices[i]?.key)

/**
 * Why a run fails whose block asked about a subject past
 * `LIMITS.maxQuestionChars`: the block's fault. A subject is never cut,
 * as a reply names it, so a cut one could let a reply meant for one
 * question be taken for another.
 */
const subjectTooLong = (length: number): TaskFailed =>
  new TaskFailed({
    message: `The block asked a question about a subject of ${length.toLocaleString("en-US")} characters, more than the ${LIMITS.maxQuestionChars.toLocaleString("en-US")} a question's subject may have, so nothing of the block's ran. A subject is never cut, as an answer names it.`,
  })

/** Whether `choice` is one of the block's that only the person gives (`Choice.personOnly`). */
const personOnly = (slot: Slot, choice: string): boolean =>
  Option.exists(
    slot.runnable,
    ({ node }) =>
      node.block.question?.choices.some(
        (offered) => offered.key === choice && offered.personOnly === true,
      ) === true,
  )

/** The keys of the choices a task's question offers: none for one that asks none. */
const offeredBy = (runnable: Runnable): ReadonlyArray<string> =>
  runnable.node.block.question?.choices.map(({ key }) => key) ?? []

/** What the session reads of one block when it opens. */
interface BlockRead {
  /** The block's node, as the parser made it. */
  readonly node: BlockNode
  /** Its form, as it starts: a form block's, or a task's own. */
  readonly form: Option.Option<Form>
  /** Its own props as a client is sent them (`DocumentBlock`). */
  readonly props: Option.Option<Schema.Json>
  /**
   * The errors found reading it, which the document lists beside the
   * parser's (`withProblems`). A block with any is misconfigured, and has
   * neither form nor props.
   */
  readonly problems: ReadonlyArray<FoundError>
}

/**
 * Reads what the session needs of each block, from its props and the files
 * it names: its form, a form block's or a task's own, and its props as a
 * client is sent them. `fields` gets no services, so this does no I/O, as it
 * happens before trust. A form that cannot be read, a form block output
 * naming a field its form does not have, a read of a key of a field that is
 * no map (`withKeyedReads`), or props that cannot be sent, is a
 * configuration error in its block, which the block's node then holds beside
 * the parser's, so the block is `Misconfigured` like any other. The
 * document lists no more than `MAX_ERRORS` of them with the parser's.
 */
const readBlocks = Effect.fnUntraced(function* (
  document: RunbookDocument,
  texts: ReadonlyMap<number, RunbookTexts>,
  patterns: PatternScope,
) {
  const read = yield* Effect.forEach(document.blocks, (node): Effect.Effect<BlockRead> => {
    const none: BlockRead = { node, form: Option.none(), props: Option.none(), problems: [] }
    // The parser found errors in it: the block is Misconfigured, and nothing more is read.
    if (node._tag === "Misconfigured") return Effect.succeed(none)
    const { props } = node
    switch (node.class) {
      // Its props may hold a sign-in field's default, which the engine shows
      // only once the block's provider says the field is not secret.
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
  // Every block's reads are checked against the forms as read, before any is refused for its own.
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

/**
 * A block's form. Its props are not sent: they define the form, and may
 * hold a sensitive field's default. Each reason the form cannot be made
 * (`makeForm`) is a configuration error.
 */
const readForm = (
  document: RunbookDocument,
  node: BlockNode,
  fields: Effect.Effect<FormSpec, PropErrors>,
): Effect.Effect<BlockRead> =>
  Effect.match(fields, {
    onSuccess: (spec) =>
      Result.match(makeForm(spec), {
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
      }),
    onFailure: (errors) => ({
      node,
      form: Option.none(),
      props: Option.none(),
      problems: errors.map(({ message, prop, at }) =>
        openProblem(document, node, message, { prop, at }),
      ),
    }),
  })

/**
 * A form block's read, refused when an output names a field its form does
 * not have: that output could never be published. One error for each.
 */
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

/**
 * Whether the block's own form inherits (`TaskBlock.inheritsFields`): a
 * task whose fields are those of the forms it names where they have them.
 */
const inheritsFields = (node: BlockNode): boolean =>
  node._tag === "Configured" && node.class === "task" && node.block.inheritsFields === true

/**
 * The forms a block's field is looked up in, the one that gives its value
 * last: `named`, the forms its `inputsId` names in order, then its own
 * place. The last form with the field gives it, but a block whose own form
 * inherits has its own field be the other form's, read-only, so the forms
 * it names win and its own comes first.
 */
const lookupOrder = <A>(node: BlockNode, own: A, named: ReadonlyArray<A>): ReadonlyArray<A> =>
  inheritsFields(node) ? [own, ...named] : [...named, own]

/** The type of a field that is no map, with its article, as a message names it. */
const KEYLESS_TYPE: Record<Exclude<Field["type"], "map">, string> = {
  string: "a string",
  int: "an int",
  float: "a float",
  bool: "a bool",
  list: "a list",
  enum: "an enum",
}

/**
 * A block's read, refused for each input it reads a key of from a field
 * that is no map, such as `{{ .inputs.region.name }}` of a string field: no
 * value of that field has keys, so the block would wait for it forever
 * (`emptyInputsIn`). The field is the one the block reads, as for its
 * values (`lookupOrder`): of the forms its `inputsId` names, then its own,
 * the last with the field. One error for each, at the place it is written: an input its
 * run is given at its prop or its line in a file, one only its view data
 * reads (`ViewData.templates`) at the block.
 */
function withKeyedReads(
  document: RunbookDocument,
  read: BlockRead,
  forms: ReadonlyMap<number, Form>,
  indices: ReadonlyMap<BlockId, number>,
): BlockRead {
  const { node } = read
  if (node._tag === "Misconfigured" || read.problems.length > 0) return read
  const given = new Set(node.inputs.map(({ path }) => path))
  const viewed = (viewDataOf(node.block)?.templates?.(node.props) ?? []).flatMap((text) =>
    templateReferences(text).flatMap((ref) => (ref._tag === "Input" ? [ref.path] : [])),
  )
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

/** The problem `withKeyedReads` finds in `written`, which reads a key of `field` of `form`. */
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
  // A name is what the author wrote, of any length: each is quoted (`said`), the field's name and its keys apart.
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

/**
 * A block's props, encoded with its own schema, as JSON. A block's schema
 * that cannot encode what it decoded is a bug in the block, not in the
 * runbook; its block does not run, as the window could not show it.
 */
/** A block's own props, encoded with its schema, as a client is sent them (`DocumentBlock`). */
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

/**
 * A block's read with the props it shows (`ShownProps`) as a client is sent
 * them: picked from its props, encoded with its schema. None of its other
 * props is sent. A read that failed, or a block that writes none of the
 * props it shows, is as it was.
 */
function withShownProps(document: RunbookDocument, read: BlockRead): BlockRead {
  if (read.node._tag === "Misconfigured" || read.problems.length > 0) return read
  const shown = shownPropsOf(read.node.block)
  if (shown.length === 0) return read
  const sent = readProps(document, read.node)
  if (Option.isNone(sent.props)) return sent
  const picked = pickedProps(sent.props.value, shown)
  return Object.keys(picked).length === 0 ? read : { ...read, props: Option.some(picked) }
}

/** An encoded block's props, by name: none when they are not an object, as no struct's are. */
type EncodedProps = { readonly [name: string]: Schema.Json }

const propsIn = (props: Schema.Json): EncodedProps =>
  props === null || typeof props !== "object" || Array.isArray(props)
    ? {}
    : Object.fromEntries(Object.entries(props))

/** The props of `props`, an encoded block's, that `names` names, as they are. */
const pickedProps = (props: Schema.Json, names: ReadonlyArray<string>): EncodedProps =>
  Object.fromEntries(Object.entries(propsIn(props)).filter(([name]) => names.includes(name)))

/** A configuration error the engine found in a block when the session opened, to be listed or counted. */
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
    /** In a file the block names, rather than at the block: `PropError.at`. */
    readonly at?: PropError["at"]
    /** In the runbook, at this span rather than the block's. */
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

/**
 * The nodes of `read`, each with the errors found reading it after the
 * parser's. The document lists `MAX_ERRORS` in all, the parser's first, in
 * file order, and one that counts the rest; a block with a problem and
 * none listed has that one (`FoundErrors`).
 */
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

/** A file a task runs as a script, with the text the session holds of it. */
interface HeldScriptFile {
  readonly path: RunbookPath
  readonly text: string
}

/** A task's `folds`, as the document carries them: each once, and none for a block that folds none. */
function foldsOf(folds: ReadonlyArray<TaskFold> | undefined): {
  readonly folds?: readonly [TaskFold, ...Array<TaskFold>]
} {
  const [first, ...rest] = [...new Set(folds)]
  return first === undefined ? {} : { folds: [first, ...rest] }
}

/**
 * The choices of a task's question that do more than its block, each its
 * label and effects (`DocumentBlock.choiceEffects`): none for most.
 */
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

/**
 * Each file `node`'s task runs as a script (a `File` its `scripts`
 * gives), in its order, with its text as the session read it (`files`).
 * None for a task that declares no scripts. An inline script is in the
 * block's props, so it is not one. The parser reads each as one of the
 * block's files, so the session holds the text of each a configured task
 * names; one it does not hold is left out of the document and of
 * `GetScriptFiles` alike.
 */
function heldScriptFiles(
  node: ConfiguredNode<"task">,
  files: RunbookTexts,
): ReadonlyArray<HeldScriptFile> {
  if (node.block.scripts === undefined) return []
  return node.block.scripts(node.props).flatMap((source): ReadonlyArray<HeldScriptFile> => {
    if (source._tag !== "File") return []
    const text = files.get(source.path)
    return text === undefined ? [] : [{ path: source.path, text }]
  })
}

/** What `text`, one of `node`'s scripts, is written in, as its task says (`scriptLanguage`): `text` when it says nothing. */
function scriptLanguageOf(node: ConfiguredNode<"task">, text: string): string {
  return node.block.scriptLanguage?.(node.props, text) ?? "text"
}

/**
 * Each script `node`'s task runs (`TaskBlock.scripts`), in its order, as
 * a next run shows it (`nextRunScript`): an inline one from its prop, a
 * file's from its text as the session read it (`files`). A file whose text
 * the session does not hold is left out, as `heldScriptFiles` leaves it.
 * None for a block that declares no scripts.
 */
function nextRunScriptsOf(
  node: ConfiguredNode<"task">,
  files: RunbookTexts,
): ReadonlyArray<NextRunScript> {
  if (node.block.scripts === undefined) return []
  const props: Readonly<Record<string, unknown>> = propsRecord(node.props)
  return node.block.scripts(node.props).flatMap((source): ReadonlyArray<NextRunScript> => {
    const text = source._tag === "File" ? files.get(source.path) : props[source.prop]
    return typeof text === "string"
      ? [nextRunScript(source, text, scriptLanguageOf(node, text))]
      : []
  })
}

/** A block's decoded props, by name: none when they are not an object. */
const propsRecord = (props: unknown): Readonly<Record<string, unknown>> =>
  props !== null && typeof props === "object" ? Object.fromEntries(Object.entries(props)) : {}

/**
 * A task's read, refused when what a window shows before its run
 * (`NextRun`) could not hold its scripts and its `env` (`nextRunProblems`):
 * one configuration error for each reason, at its `env` prop where that is
 * the cause. `task` is the task's node as the parser made it. A read that
 * failed already, or a task that declares no scripts, is as it was.
 */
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

/**
 * A block's markdown props (`markdownPropsOf`: a display block's, or those
 * another shows), each in `props` as `tree` gives its text: those `props`
 * hold as text, and `tree` makes a tree of. Beside them, the markdown
 * nested in the props it shows (`nestedMarkdownOf`), from `decoded`, its
 * props as written. Undefined when there are none.
 */
function markdownOf(
  block: AnyBlock,
  props: Schema.Json | undefined,
  decoded: unknown,
  tree: (text: string) => TreeNode | undefined,
): MarkdownTrees | undefined {
  if (props === null || typeof props !== "object") return undefined
  // An array's entries are named by number, which no prop is.
  const entries = new Map(Object.entries(props))
  const trees = markdownPropsOf(block).flatMap((name) => {
    const text = entries.get(name)
    const made = typeof text === "string" ? tree(text) : undefined
    return made === undefined ? [] : [[name, made] as const]
  })
  const all = [...trees, ...nestedMarkdownOf(block, decoded, tree)]
  return all.length === 0 ? undefined : Object.fromEntries(all)
}

/**
 * Each markdown text a block names inside a prop it shows
 * (`ShownProps.nestedMarkdown`), from its decoded props, as `tree` gives
 * it, under its `nestedMarkdownKey`. None for a prop the props leave out.
 */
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
  if (nested === undefined || decoded === null || typeof decoded !== "object") return []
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

/** What a read of `block`'s view data may do (`ViewData.does`), for a block that declares it. */
const viewDataDoesOf = (block: AnyBlock): string | undefined => viewDataOf(block)?.does

/**
 * The tree of `node`'s description, `description` as written or filled
 * (`tree`), where the window's frame draws a description. A configured
 * display block's frame draws none: its view draws all of itself
 * (`drawsItself`), and its own `description` prop's tree is in `markdown`.
 * A misconfigured one shows a header, which draws it.
 */
const descriptionTreeOf = (
  node: BlockNode,
  description: string | undefined,
  tree: (description: string) => TreeNode | undefined,
): TreeNode | undefined =>
  description === undefined || (node._tag === "Configured" && node.class === "display")
    ? undefined
    : tree(description)

/** The session's document as a window renders it, each block's props as `readBlocks` encoded them. */
function documentViewOf(
  document: RunbookDocument,
  props: ReadonlyMap<number, Schema.Json>,
  texts: ReadonlyMap<number, RunbookTexts>,
): DocumentView {
  const { frontMatter } = document
  // The blocks written at the top of the runbook: where a page is.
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
      if (node._tag === "Misconfigured")
        return node.class === "display"
          ? { _tag: "Misconfigured", ...placed, class: "display", ...page, errors: node.errors }
          : { _tag: "Misconfigured", ...placed, class: node.class, errors: node.errors }
      const sent = props.get(node.index)
      const markdown = markdownOf(block, sent, node.props, blockMarkdownTree)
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
          // A task's own form is no step: its task is.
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
            ...content,
          }
      }
    }),
    warnings: document.warnings,
  }
}

/** The place of the block each id names: the first block's that has it, as a later one is a duplicateId error. */
function blockIndicesOf(document: RunbookDocument): ReadonlyMap<BlockId, number> {
  const indices = new Map<BlockId, number>()
  for (const node of document.blocks)
    if (node.id !== undefined && !indices.has(node.id)) indices.set(node.id, node.index)
  return indices
}

/**
 * The forms `node` reads values from (`Slot.reads`): each block its
 * `inputsId` names (`indices`), in the order written, each once. An id
 * that names no block reads nothing.
 */
function inputsReadBy(node: BlockNode, indices: ReadonlyMap<BlockId, number>): Slot["reads"] {
  return Array.from(new Set(node.shared.inputsId)).flatMap((id) => {
    const index = indices.get(id)
    return index === undefined ? [] : [{ index, id }]
  })
}

function slotsOf(document: RunbookDocument): ReadonlyArray<Slot> {
  const outside = readersOfOutsideState(document)
  const ids = new Map<number, BlockId>()
  for (const node of document.blocks) if (node.id !== undefined) ids.set(node.index, node.id)
  const indices = blockIndicesOf(document)
  return document.blocks.flatMap((node) => {
    if (node.id === undefined) return []
    const walked = walkedBy(node)
    const waits: Wait[] = []
    for (const edge of document.edges) {
      const target = ids.get(edge.to)
      if (edge.from !== node.index || target === undefined) continue
      // Detection walks a source's block itself; an output its props read, it waits for.
      if (walked.has(target) && edge.source._tag !== "Output") continue
      // Reading a block's outputs needs it to have run, as `dependsOn` does.
      const capability = edge.source._tag === "Prop" ? edge.source.capability : "run"
      const outputsOnly = edge.source._tag === "Output"
      const seen = waits.findIndex(
        (wait) => wait.target === edge.to && wait.blocker.capability === capability,
      )
      if (seen === -1)
        waits.push({
          target: edge.to,
          blocker: { _tag: "WaitingFor", block: target, capability },
          outputsOnly,
        })
      else if (!outputsOnly) waits[seen] = { ...waits[seen]!, outputsOnly }
    }
    const reads = inputsReadBy(node, indices)
    const keysRead = new Map<number, Set<string>>()
    for (const { from, to, source } of document.edges) {
      if (from !== node.index || source._tag !== "Output") continue
      keysRead.set(to, (keysRead.get(to) ?? new Set()).add(source.key))
    }
    const readsOutputs = Array.from(keysRead, ([index, keys]) => {
      const id = ids.get(index)
      return id === undefined ? [] : [{ index, id, keys }]
    }).flat()
    return [
      {
        index: node.index,
        node,
        id: node.id,
        waits,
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

/**
 * The blocks a credential block's detection sources name: its detection
 * walks them in order (`makeCredentials`), so the edges its sources make
 * to them are not waits; an output its props read is. None for any other
 * block, or one with configuration errors. Sources name blocks by id, as
 * written: the props are not filled for them.
 */
function walkedBy(node: BlockNode): ReadonlySet<BlockId> {
  if (node._tag === "Misconfigured" || node.class !== "credential") return new Set()
  return new Set(
    node.block
      .request(node.props)
      .detect.flatMap((source) => (source.kind === "outputs" ? [source.from] : [])),
  )
}

/** A credential block with no configuration errors, and its node, whose props the session fills. */
interface ConfiguredCredential extends CredentialSlot {
  readonly node: ConfiguredNode<"credential">
}

/** The credential blocks with no configuration errors. */
function credentialSlotsOf(slots: ReadonlyArray<Slot>): ReadonlyArray<ConfiguredCredential> {
  return slots.flatMap(({ node, index, id }) =>
    node._tag === "Misconfigured" || node.class !== "credential"
      ? []
      : [{ index, id, node, block: node.block, outputs: node.block.outputs(node.props) }],
  )
}

function formOutputsOf(node: BlockNode): FormOutputDecls {
  return node._tag === "Configured" && node.class === "form" ? node.block.outputs(node.props) : {}
}

function runnableOf(node: BlockNode): Option.Option<Runnable> {
  if (node._tag === "Misconfigured" || node.class !== "task") return Option.none()
  const { block, props } = node
  return Option.some({
    node,
    outputs: block.outputs(props),
    exclusive: block.exclusive?.(props) ?? false,
    staysDone: block.staysDone?.(props) ?? false,
    listsRepository: block.listsRepository?.(props) ?? true,
    runsCommands: block.effects.includes("process"),
  })
}

/** The mark a repository `slot`'s block made carries when the Files panel doesn't list it (`TaskBlock.listsRepository`). */
const unlistedIf = (slot: Slot): { readonly unlisted?: true } =>
  Option.exists(slot.runnable, ({ listsRepository }) => !listsRepository) ? { unlisted: true } : {}

const outputsView = (outputs: ReadonlyMap<string, Held<string>>): Record<string, OutputView> =>
  Object.fromEntries(Array.from(outputs, ([key, output]) => [key, visible(output)]))

const sameOutputs = (
  a: ReadonlyMap<string, Held<string>>,
  b: ReadonlyMap<string, Held<string>>,
): boolean =>
  a.size === b.size &&
  Array.from(a).every(([key, output]) => {
    const other = b.get(key)
    return other?.sensitive === output.sensitive && reveal(other) === reveal(output)
  })

/** Why a run ended badly. Interrupting a run cancels it. */
function taskErrorOf(cause: Cause.Cause<TaskError>): TaskError {
  const error = Cause.findErrorOption(cause)
  if (Option.isSome(error)) return error.value
  if (Cause.hasInterruptsOnly(cause)) return new TaskCancelled({})
  const defect = Cause.squash(cause)
  return new TaskFailed({
    message: `The block stopped with an unexpected error: ${defect instanceof Error ? defect.message : String(defect)}`,
  })
}

/** A submitted form, as it is saved: a submit is the form's run. */
const SUBMITTED: Saved = { kind: "run", payload: { _tag: "Submitted" } }
/** A form reset after a Submit, as it is saved: its readers still get its values live. */
const RESET_AFTER_SUBMIT: Saved = { kind: "run", payload: { _tag: "ResetAfterSubmit" } }

/** Where a form block is, as the session saves it. */
type SubmitState = "never" | "submitted" | "reset"

/** What the session last saved of a block. Undefined is nothing saved yet; a null run, none. */
interface SavedBlock {
  readonly form: Form | undefined
  readonly submitted: SubmitState | undefined
  readonly run: RunState | null | undefined
  /** What a reset kept of the run it took away, as last saved. */
  readonly wrote: Wrote | undefined
  readonly credential: CredentialState | undefined
  readonly env: CredentialEnv | undefined
  readonly entered: EnteredOutputs | undefined
}

/** The kinds of state a block saves: what goes with a block a reload removed. */
const SAVED_BLOCK_KINDS: ReadonlyArray<SavedKind> = ["values", "run", "credential", "entered"]

const NOTHING_SAVED: SavedBlock = {
  form: undefined,
  submitted: undefined,
  run: undefined,
  wrote: undefined,
  credential: undefined,
  env: undefined,
  entered: undefined,
}

/** The values entered in place of outputs, as the session saves them. */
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

/** The values entered in place of outputs a resumed session takes back (`savedEnteredOf`). */
const restoredEntered = (saved: SavedEntered): EnteredOutputs =>
  new Map(
    Object.entries(saved.outputs).map(([block, keys]) => [
      block,
      new Map(
        Object.entries(keys).map(([key, { value, sensitive }]) => [key, hold(sensitive, value)]),
      ),
    ]),
  )

/**
 * When the blocks that read a form get what is entered in it: from its first
 * Submit on, or at once.
 */
export type FormValues = "afterSubmit" | "live"

/**
 * Whether a run's plan is read, as today's app reads it: once its script
 * exits, whatever the exit code (its events end, or fail as a script's exit
 * code fails them, `TaskFailed`), and once its time limit stops it
 * (`TaskTimedOut`). A run the person cancels is interrupted, so it never
 * gets here: it has none, as today's has none. By the time a stopped run's
 * events end, its script's processes have been asked to end and, past a
 * grace, killed (`ProcessSpawner`'s `kill`), so nothing writes to the
 * folder as it is read; a file cut short reads as a unit whose plan could
 * not be read.
 */
const planIsRead = (ran: Exit.Exit<unknown, TaskError>): boolean =>
  Exit.isSuccess(ran) ||
  Option.exists(
    Cause.findErrorOption(ran.cause),
    (error) => error._tag === "TaskFailed" || error._tag === "TaskTimedOut",
  )

/**
 * What a run found, as its view is sent it (`BlockView.findings`): encoded
 * with its block's schema (`TaskBlock.findings`), JSON of at most
 * `LIMITS.maxFindingsChars` characters. The schema's type says it encodes
 * JSON, but a number that isn't finite, or a schema cast to that type, can
 * give a value that isn't: `JSON.stringify` throws on a bigint, and the
 * view's JSON check refuses a NaN. So it is checked here too. Findings that
 * fail any of this are not kept, and the line says why in the run's log.
 */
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

/**
 * A saved run's findings, if its block reads them now: decoded with its
 * block's schema, and kept as a run's are (`keptFindings`). A block whose
 * schema changed since the session was saved shows none until it runs.
 */
function restoredFindings(slot: Slot, saved: Schema.Json | undefined): Schema.Json | undefined {
  if (saved === undefined || Option.isNone(slot.runnable)) return undefined
  const { block } = slot.runnable.value.node
  if (block.findings === undefined) return undefined
  return Option.match(Schema.decodeUnknownOption(block.findings)(saved), {
    onNone: () => undefined,
    onSome: (findings) => Result.getOrUndefined(keptFindings(block, findings)),
  })
}

/** A run's findings as it is saved: absent when it has none. */
const savedFindingsOf = (run: Run): { readonly findings?: Schema.Json } =>
  run.findings === undefined ? {} : { findings: run.findings }

const encodePlan = Schema.encodeSync(PlanSummary)
const decodePlan = Schema.decodeUnknownOption(PlanSummary)

/** A run's plan as it is saved: its summary cut to `MAX_SAVED_PLAN_CHARS`, absent when it has none. */
const savedPlanOf = (run: Run): { readonly plan?: Schema.Json } =>
  run.plan === undefined
    ? {}
    : { plan: encodePlan(fitPlan(run.plan.summary, MAX_SAVED_PLAN_CHARS)) }

/**
 * A saved run's plan, as a resumed session takes it back: from an earlier
 * run. One this Runbooks's summary can't read, as one a later version
 * saved, is left out.
 */
const restoredPlan = (saved: Schema.Json | undefined): PlanView | undefined =>
  saved === undefined
    ? undefined
    : Option.getOrUndefined(
        Option.map(decodePlan(saved), (summary) => ({
          summary: fitPlan(summary, LIMITS.maxPlanChars),
          fromEarlierRun: true as const,
        })),
      )

/** The files a run touched, as it is saved (`savedFilesOf`). */
const savedFilesOfRun = (run: Run) =>
  savedFilesOf(
    Array.from(run.files, ([file, change]) => ({ path: file, change })),
    run.filesTruncated,
  )

/** Outputs as they are saved: each value as it is, with whether it is sensitive. */
const savedOutputsOf = (outputs: ReadonlyMap<string, Held<string>>): SavedOutputs =>
  Array.from(outputs, ([key, output]) => ({
    key,
    value: reveal(output),
    sensitive: output.sensitive,
  }))

/** Outputs as a resumed session takes them back. */
const restoredOutputs = (saved: SavedOutputs): ReadonlyMap<string, Held<string>> =>
  new Map(saved.map(({ key, value, sensitive }) => [key, hold(sensitive, value)]))

/** A run as it is saved. Its log is saved from the end. */
function savedRunOf(run: Run): SavedRun {
  const { state, log } = run
  switch (state._tag) {
    // What the block owned as it started: what it wrote part way counts as edited.
    case "Running":
      return { _tag: "Running", ...savedWrittenOf(run.written) }
    case "Done":
      return {
        _tag: "Done",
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
          }),
        }),
        log: savedLogOf(log.slice(log.start()), log.end()),
        ...savedFindingsOf(run),
        ...savedPlanOf(run),
        ...savedFilesOfRun(run),
        ...savedWrittenOf(run.written),
      }
    case "Failed":
      return {
        _tag: "Failed",
        error: state.error,
        ...Option.match(state.kept, {
          onNone: () => ({}),
          onSome: (kept) => ({ kept: savedOutputsOf(kept) }),
        }),
        log: savedLogOf(log.slice(log.start()), log.end()),
        ...savedFindingsOf(run),
        ...savedPlanOf(run),
        ...savedFilesOfRun(run),
        ...savedWrittenOf(run.written),
      }
  }
}

/** What the block owns in its output folder (`Written`), as it is saved: none before it owned any. */
const savedWrittenOf = (written: Written | undefined): { readonly owned?: SavedOwned } =>
  written === undefined ? {} : { owned: savedOwnedOf(written.output, written.files) }

/** What the block owns, as a resumed session takes it back. */
const restoredWritten = (saved: SavedOwned | undefined): Written | undefined =>
  saved === undefined
    ? undefined
    : { output: saved.output, files: new Map(saved.files.map(({ path: at, hash }) => [at, hash])) }

/** What a reset kept of a run, as it is saved: the files it touched, and what it wrote there. */
const savedResetOf = (wrote: Wrote): SavedRun => ({
  _tag: "Reset",
  ...savedFilesOf(
    Array.from(wrote.files, ([file, change]) => ({ path: file, change })),
    wrote.filesTruncated,
  ),
  ...savedWrittenOf(wrote.written),
})

/** What a resumed session takes back of a run a reset took away, under a new run id. */
const restoredWrote = (saved: SavedRun): Wrote | undefined =>
  saved._tag === "Reset"
    ? {
        run: crypto.randomUUID(),
        files: new Map((saved.files ?? []).map(({ path: file, change }) => [file, change])),
        filesTruncated: saved.filesTruncated === true,
        written: restoredWritten(saved.owned),
      }
    : undefined

/**
 * A task's run as a resumed session takes it back, under a new id. One the
 * app stopped on before it ended comes back failed. A form's submit and a
 * block that is no runnable task's give none.
 */
function restoredRun(slot: Slot, saved: SavedRun): Run | undefined {
  if (Option.isNone(slot.runnable)) return undefined
  const restore = (
    state: RunState,
    kept: {
      readonly omitted: number
      readonly lines: ReadonlyArray<LogLine>
      readonly findings?: Schema.Json
      readonly plan?: Schema.Json
    },
    // The files it touched, as `BlockView.files` listed them, and what it wrote (`Written`).
    touched: SavedFiles & { readonly owned?: SavedOwned } = {},
  ): Run => {
    const log = makeWindow(RUN_LOG, kept.omitted)
    log.push(kept.lines)
    return {
      id: decodeRunId(crypto.randomUUID()),
      slot,
      log,
      flushed: log.start(),
      state,
      files: new Map((touched.files ?? []).map(({ path: file, change }) => [file, change])),
      filesTruncated: touched.filesTruncated === true,
      findings: restoredFindings(slot, kept.findings),
      plan: restoredPlan(kept.plan),
      written: restoredWritten(touched.owned),
      origin: undefined,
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
    // A run the app stopped on failed: it keeps nothing, as a run that fails does.
    case "Running":
      return restore(
        {
          _tag: "Failed",
          error: new TaskFailed({ message: "Runbooks stopped before the run ended." }),
          kept: Option.none(),
        },
        { omitted: 0, lines: [] },
        saved,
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

/** A runbook the parser did not refuse: what a session opens, or reloads. */
export type ParsedRunbook = Extract<ParseResult, { readonly _tag: "Parsed" }>

/** What `takeDocument` did. */
export type ReloadResult =
  | { readonly _tag: "Reloaded" }
  /** The runbook is the one the session holds: nothing changed. */
  | { readonly _tag: "Unchanged" }
  | Extract<ReloadHeld, { readonly _tag: "Running" }>

/** What the session's watcher read of its runbook on a save: parsed, refused, or not read. */
export type RunbookRead = ParseResult | { readonly _tag: "Unreadable"; readonly message: string }

/**
 * Where a reload takes the files the runbook names from: as they were read
 * with it (`runbookAndFiles` watch mode), or at the text the session holds,
 * each it holds none of as read (`runbook`).
 */
export type ReloadFilesFrom = "read" | "held"

/** What reloading the session's runbook did, or why the session holds back the one on disk. */
export type RunbookReload = ReloadResult | Exclude<ReloadHeld, { readonly _tag: "Running" }>

/**
 * What a reload compares of a block to keep it (`DocumentChanged`): its
 * registry block, its own props as its schema encodes them but those it
 * declares cosmetic, and its shared props but those only shown. None for a
 * block with errors, or whose props do not encode as a JSON object: a
 * reload never keeps it.
 */
function keepKeyOf(node: BlockNode): string | undefined {
  if (node._tag === "Misconfigured") return undefined
  const { block } = node
  const cosmetic = new Set(cosmeticPropsOf(block))
  const shared = Object.entries(node.shared)
    .filter(([prop]) => !SHOWN_SHARED_PROPS.has(prop))
    .sort(([a], [b]) => (a < b ? -1 : 1))
  const encoded = Result.flatMap(Schema.encodeUnknownResult(block.props)(node.props), (props) =>
    Schema.decodeUnknownResult(Schema.Record(Schema.String, Schema.Json))(props),
  )
  if (Result.isFailure(encoded)) return undefined
  const own = Object.entries(encoded.success).filter(([prop]) => !cosmetic.has(prop))
  return JSON.stringify([block.name, own, shared])
}

// ---------------------------------------------------------------------------
// The session
// ---------------------------------------------------------------------------

/** A task's run as it was asked for, with what it was asked against. */
interface RunAsked {
  readonly _tag: "run"
  readonly runnable: Runnable
  /** The block's run then, if it had one. */
  readonly run: Run | undefined
  /** Each form the run reads, as the run would read it then. */
  readonly reads: ReadonlyArray<Form | undefined>
  /** Each other block the run takes env or outputs from, as it was then. */
  readonly upstream: ReadonlyArray<Upstream>
  /** The answer to the block's question the run was asked with (`RunBlock.answer`). */
  readonly answer: Answer | undefined
  /** For an Update, the version of the next files it writes (`Approval.nextFilesVersion`). */
  readonly nextFilesVersion: NextFilesVersion | undefined
  /**
   * Why the run fails as it starts, running nothing of the block's: a
   * question it met about a subject past the limit (`subjectTooLong`).
   */
  readonly fails?: TaskFailed
}

/** What an agent asked for that waits for the person (`Approval`), with what it was asked against. */
interface Pending {
  readonly approval: Approval
  /** The block it was asked about. */
  readonly slot: Slot
  readonly asked:
    | RunAsked
    | {
        readonly _tag: "act"
        readonly action: CredentialAction
        readonly state: CredentialState | undefined
      }
}

/**
 * A run that met its block's question, which waits for the person to
 * answer it (`BlockSummary.question`), with what it was asked against, as
 * an approval's run is.
 */
interface Asking {
  readonly question: QuestionView
  /** The block it was asked about. */
  readonly slot: Slot
  readonly asked: RunAsked
}

/**
 * What waits for the person about a block (`BlockSummary.approval` or
 * `question`): one request at a time, so a block never holds both.
 * `order` is when it was asked: the session goes through its requests in
 * that order, and a question asked again in its place keeps its own.
 */
type PersonRequest =
  | { readonly _tag: "Approval"; readonly order: number; readonly pending: Pending }
  | { readonly _tag: "Asking"; readonly order: number; readonly asking: Asking }

/** The approval `request` waits for, if it is one. */
const approvalIn = (request: PersonRequest): ReadonlyArray<Pending> => {
  switch (request._tag) {
    case "Approval":
      return [request.pending]
    case "Asking":
      return []
  }
}

/** The question `request` asks, if it is one. */
const askingIn = (request: PersonRequest): ReadonlyArray<Asking> => {
  switch (request._tag) {
    case "Approval":
      return []
    case "Asking":
      return [request.asking]
  }
}

/**
 * A block a run takes env or outputs from (`envFrom`, or its templates'
 * `{{ .outputs }}`), as the run would take them: a credential block's
 * state, a form as read. Each changes identity when what it gives changes,
 * and can without the block leaving done: a login choosing another role
 * goes Ready to Ready. A task's rerun passes through Running, which blocks
 * the reader, so `notReady` withdraws its approval.
 */
interface Upstream {
  readonly credential: CredentialState | undefined
  readonly form: Form | undefined
}

const decodeApprovalId = Schema.decodeSync(ApprovalId)
const sameAction = Schema.toEquivalence(CredentialAction)

const neverWaits = (
  tag: CredentialAction["_tag"],
): tag is (typeof NEVER_WAITING_CREDENTIAL_ACTIONS)[number] =>
  (NEVER_WAITING_CREDENTIAL_ACTIONS as ReadonlyArray<string>).includes(tag)

/**
 * What an agent's `action` acts on in `state`, for its approval's card
 * (`ApprovalTarget`): the role and the tenant its row has for a SignInTo
 * (for one that names the target a choice waits on: its level and id, with
 * the name the choice lists it by), the level and id for a ChooseTarget, with
 * the name the picker lists it by, the level for a ChangeTarget or a
 * Switch, and, for the SignIn of a switch, the target it signs in at, as
 * the form lists it. Each text is the agent's or the provider's, cut to a
 * line.
 */
function targetOf(
  action: CredentialAction,
  state: CredentialState | undefined,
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
      // A switch's sign-in moves the login to the target it names, which the card says.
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

/**
 * The approval an agent's `action` waits for in `state`, if any: every
 * action but `NEVER_WAITING_CREDENTIAL_ACTIONS` waits, and ChooseTarget only
 * once the block holds an identity, as a target after sign-in. Before
 * then an agent chooses only a target the level lists: `credentials`
 * refuses one typed. What waits
 * is returned as `Approval["action"]`, so an action in neither list does
 * not compile.
 */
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

/**
 * Whether `action` taken in `state` moves what a Ready block's login
 * selects: a ChangeTarget, a ChooseTarget of a Ready block's, a SignInTo,
 * which moves the provider's default while it signs in, or a Switch, which
 * takes the block out of Ready to sign in at another target. A first
 * choice, before the block is Ready, does not.
 */
const movesReadyTarget = (action: CredentialAction, state: CredentialState | undefined): boolean =>
  state?._tag === "Ready" &&
  (action._tag === "ChangeTarget" ||
    action._tag === "Switch" ||
    action._tag === "ChooseTarget" ||
    action._tag === "SignInTo")

export interface Session {
  readonly id: SessionId
  /** What the person calls the session now (`SessionSummary.name`). */
  readonly name: () => string
  /**
   * Calls the session `name`, saves it, and says so (`SessionRenamed`). The
   * engine checked that no other session has it, and that it is not the
   * session's own.
   */
  readonly rename: (name: string) => Effect.Effect<void, UnknownSession>
  /** Who opened it is the engine's to say (`SessionSummary.openedBy`). */
  readonly summary: () => Omit<SessionSummary, "openedBy">
  readonly view: () => SessionView
  /** The document the session holds now, as a window renders it. It changes only as the session reloads. */
  readonly documentView: () => DocumentView
  /** Trusts the session if `hash` is its document's, and takes `runner` to run its blocks with. */
  readonly trust: (hash: ContentHash, runner: Runner) => Effect.Effect<TrustResult>
  /** The hashes of the document the session holds now: what a person trusts it until it changes for. */
  readonly documentHash: () => DocumentHash
  /**
   * Takes `hashes` as what the person trusts the session's runbook until it
   * changes for, or none once they forgot it, and says what that changes
   * of its trust (`TrustChanged`): whether it is `remembered`, or what
   * `changed` since. It trusts nothing: only opening on those hashes does.
   */
  readonly rememberedTrust: (hashes: Option.Option<DocumentHash>) => Effect.Effect<void>
  /**
   * Forgets the runbook's remembered trust (`rememberedTrust` with none),
   * and that the person trusted the session: it stays trusted while it is
   * open, and saves that it is not, so the next session asks.
   */
  readonly forgetTrust: Effect.Effect<void>
  /** Every event after `after`, then each new one. Ends with `SessionClosed`, or at once after it. */
  readonly events: (after: number | undefined) => Stream.Stream<EventEnvelope, UnknownSequence>
  /**
   * The events after `after`, one page, as `ReadEvents` gives them: at
   * once, or once one is logged within `timeoutMillis`, or none. After
   * `SessionClosed` none is logged, so it answers at once.
   */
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
  /** The text of the files the block runs as scripts, as the session holds them, from the document it holds now. */
  readonly getScriptFiles: (block: BlockId) => Effect.Effect<ScriptFiles, UnknownBlock>
  /**
   * Asks the task's lookup (`TaskBlock.lookup`) `request`, for a person
   * (`Lookup`): refused unless the session is trusted and the block
   * declares one and has no configuration errors. The block gets the git
   * credential its `git-credential` prop names and the repository its
   * `repository` prop names (`LookupInput`), and its answer is bounded
   * by `LIMITS.maxLookupsInFlight`, `lookupTimeLimitMillis` and
   * `maxLookupReplyChars`.
   */
  readonly lookup: (
    block: BlockId,
    request: Schema.Json,
  ) => Effect.Effect<Schema.Json, UnknownBlock | LookupRefused | LookupFailed>
  /**
   * Runs a task or submits a form. An agent's also waits until every field
   * it reads is reviewed, and its task's run, while the settings say so, for
   * the person's approval. An agent's is `Forbidden` while agent access is off.
   * With `nextRunVersion`, it is refused `NextRunChanged` unless that is the
   * version of the block's next run now, once nothing else refuses it and
   * before an agent's is asked approval. With `nextFilesVersion`, it is
   * refused `NextFilesChanged` unless that is the version of the block's
   * next files now, checked as `nextRunVersion` is, and then writes them.
   * An agent's Update with none writes those shown, refused so while none
   * are; while the settings ask no approval, it is refused `OutputChanged`
   * if a file it would write over or remove is not as the block's last run
   * wrote it. These come before the block's question.
   */
  readonly runBlock: (
    block: BlockId,
    origin: Origin,
    nextRunVersion?: NextRunVersion,
    answer?: Answer,
    nextFilesVersion?: NextFilesVersion,
  ) => Effect.Effect<RunResult, UnknownSession | UnknownBlock | WrongClass | Forbidden>
  /**
   * What the task's next run would write into its output folder, and
   * remove there (`NextFiles`), as last rendered and diffed: `NoNextFiles`
   * while its `ShownView.nextFiles` is not `Rendered`.
   */
  readonly getNextFiles: (block: BlockId) => Effect.Effect<NextFiles, UnknownBlock | NoNextFiles>
  /**
   * Enters values in a form, or a task's own form, as if typed, then
   * `parts` in place of parts of its fields' templates (`SetValues.parts`).
   */
  readonly setValues: (
    block: BlockId,
    values: Readonly<Record<string, FieldValue>>,
    origin: Origin,
    parts?: PartValues,
  ) => Effect.Effect<SetValuesResult, UnknownSession | UnknownBlock | WrongClass>
  /**
   * Enters values in place of outputs the task's `env` reads, or takes
   * them out (`EnterOutputs`). The engine lets only a person's through.
   */
  readonly enterOutputs: (
    block: BlockId,
    outputs: ReadonlyArray<{
      readonly block: BlockId
      readonly key: string
      readonly value: string | null
    }>,
  ) => Effect.Effect<EnterOutputsResult, UnknownSession | UnknownBlock | WrongClass>
  /** An agent's counts every field the form shows as reviewed; a person's changes nothing. */
  readonly confirmValues: (
    block: BlockId,
    origin: Origin,
  ) => Effect.Effect<ReadonlyArray<FieldView>, UnknownSession | UnknownBlock | WrongClass>
  /** With `subject`, withdraws only the block's question about that subject (`CancelBlock`). */
  readonly cancelBlock: (
    block: BlockId,
    subject?: string,
  ) => Effect.Effect<CancelResult, UnknownSession | UnknownBlock | WrongClass>
  readonly resetBlock: (
    block: BlockId,
  ) => Effect.Effect<void, UnknownSession | UnknownBlock | WrongClass>
  /**
   * Takes the runbook its watcher read, with its files as `files` says, as
   * the session's document, as `DocumentChanged` says. Only the session's
   * watcher calls it, and `reloadFiles` takes files so: a reload keeps
   * trust while the session is open. Only `reloadFiles`, a person's
   * choice, saves it for the new hash, over a document a person trusted or
   * chose. The files read with it count as read from disk, as the
   * watcher's are (`filesChanged`).
   *
   * Unless it takes it, or it is the document the session holds, the
   * session holds the runbook back (`SessionView.reloadHeld`): refused or
   * unread until the next save, or until no block runs, when it takes it
   * without another.
   */
  readonly reload: (
    read: RunbookRead,
    files: ReloadFilesFrom,
  ) => Effect.Effect<RunbookReload, UnknownSession>
  /**
   * What the session's watcher does when files the runbook names change:
   * `facts` is what it read at each path. Each block that names one shows
   * how its files differ from the text the session holds (`filesOnDisk`).
   * A path no block names is not the watcher's, and is left out.
   */
  readonly filesChanged: (
    facts: ReadonlyMap<RunbookPath, FileFact>,
  ) => Effect.Effect<void, UnknownSession>
  /**
   * What the session's watcher does when the system refuses a watch, as it
   * stops: from then on the session watches nothing (`SessionView.unwatched`),
   * and says why once (`Unwatched`).
   */
  readonly unwatched: (message: string) => Effect.Effect<void, UnknownSession>
  /**
   * Saves what the person reviewed of the generated files, which the engine
   * keeps, with the rest of what the session saves: one the database
   * refuses is saved again on the session's next update.
   */
  readonly saveReview: (saved: SavedReview) => Effect.Effect<void>
  /**
   * Takes the files `block` names, at the bytes its `filesOnDisk` shows at
   * `hash`: what `filesChanged` was given, never read again. The session
   * parses the runbook it holds with them, and reloads (`reload`).
   */
  readonly reloadFiles: (
    block: BlockId,
    hash: ContentHash,
  ) => Effect.Effect<ReloadFilesResult, UnknownSession | UnknownBlock>
  /**
   * The block once it is not running, awaiting approval, waiting for the
   * person to answer its question or rendering its next files, or as it is
   * after `timeoutMillis`.
   */
  readonly waitForBlock: (
    block: BlockId,
    timeoutMillis: number,
    logOffset: number | undefined,
    logLimit: number | undefined,
  ) => Effect.Effect<{ readonly block: BlockView; readonly timedOut: boolean }, UnknownBlock>
  /**
   * Moves a credential block as a person or agent asks, if its state takes
   * the action. An agent's that uses or forgets a login waits, while the
   * settings say so, for the person's approval. An agent's is `Forbidden`
   * while agent access is off.
   */
  readonly actOnCredential: (
    block: BlockId,
    action: CredentialAction,
    origin: Origin,
  ) => Effect.Effect<ActResult, UnknownSession | UnknownBlock | WrongClass | Forbidden>
  /**
   * The person's answer to an approval the session holds: approving starts
   * what the agent asked for, as it would have started then; denying starts
   * nothing. Either way the session logs `ApprovalResolved`.
   */
  readonly resolveApproval: (
    approval: ApprovalId,
    approve: boolean,
  ) => Effect.Effect<void, UnknownSession | UnknownApproval>
  /**
   * Denies every approval the session holds, and withdraws each question
   * about a folder an agent's run met: agent access was turned off.
   */
  readonly denyApprovals: Effect.Effect<void>
  /** Every done block's outputs, by block id. */
  readonly outputs: () => Record<string, Record<string, OutputView>>
  /** Every repository a block's latest run registered, done, in the runbook's order. */
  readonly repositories: () => ReadonlyArray<RepositoryRef>
  /** Interrupts every run, logs `SessionClosed` and ends every `events` stream. Idempotent. */
  readonly close: Effect.Effect<void>
  /** Whether `close` has begun. Once begun, it ends, however its caller does. */
  readonly closing: () => boolean
}

/**
 * What a session says of the work its synchronous passes do: each block
 * status it decides (`decided`), and each form's fields or block's outputs
 * a read of forms' sources reads (`read`). By default nobody hears it. A test
 * counts it to bound how that work grows with a runbook's length, which a
 * clock bounds only on a machine with nothing else to do.
 */
export interface SessionWork {
  readonly decided: () => void
  readonly read: () => void
  /**
   * Once each reload is taken: how many blocks the document has, and how
   * many entries each store of per-block state holds, by its name, as the
   * reload started (`before`) and once it is taken (`stores`). A test reads
   * it to bound what a session holds across reloads, which no view shows,
   * and to see that each store it bounds held something for the reload to
   * clear.
   */
  readonly reloaded: (held: {
    readonly blocks: number
    readonly before: Readonly<Record<string, number>>
    readonly stores: Readonly<Record<string, number>>
  }) => void
}

export const SessionWork = Context.Reference<SessionWork>("runbooks/engine/SessionWork", {
  defaultValue: () => ({ decided: () => {}, read: () => {}, reloaded: () => {} }),
})

export const makeSession = Effect.fnUntraced(function* (options: {
  readonly id: SessionId
  /** What the person calls the session: one the engine chose, or the saved session's. */
  readonly name: string
  /** The runbook, as loaded. */
  readonly runbook: ParsedRunbook
  /** What the session parses its runbook again for, to take files a block names (`reloadFiles`). */
  readonly appVersion: string
  /** The folders the engine set for the session. */
  readonly roots: Roots
  /** What every run's environment starts from, read as the run starts. */
  readonly baseEnvironment: Effect.Effect<BaseEnvironment>
  /**
   * What a run of a block that asks for PATH to be read again
   * (`TaskBlock.freshPath`) waits for before it reads `baseEnvironment`:
   * the entry point's read (`LiveEnvironment.freshPath`), or none at once
   * where it reads no PATH again.
   */
  readonly freshPath: Effect.Effect<Option.Option<PathNotRead>>
  readonly registry: Registry
  /** The session's folder of credential provider state, which the engine set. */
  readonly stateFolder: string
  /**
   * What a credential block's provider runs with, from the names the block
   * declares, as the engine started: what the provider's words are
   * redacted against.
   */
  readonly providerEnvironment: (envNames: ReadonlyArray<string>) => BaseEnvironment
  /**
   * `providerEnvironment` with the entry point's live variables over it
   * (`LiveEnvironment.now`), read as a provider opens.
   */
  readonly providerEnvironmentNow: (
    envNames: ReadonlyArray<string>,
  ) => Effect.Effect<BaseEnvironment>
  /** Values taken out of every credential provider's words, beside its environment's secrets (`EngineOptions.secrets`). */
  readonly secrets: ReadonlyArray<Redacted.Redacted<string>>
  /** The CA bundle main hands on (`SystemTrust.caBundleFile`) and the settings' proxy, now: a provider reads them when it opens. */
  readonly network: Effect.Effect<ProviderNetwork>
  /** Reads the system's trust store again, on a credential block's CheckAgain (`CredentialHost.rereadTrust`). */
  readonly rereadTrust: Effect.Effect<void>
  /** What the runbook's saved session lets this one take back, when the engine resumes it. */
  readonly resume: Option.Option<Resume>
  /** When the runbook's last session finished, when the engine starts this one in its place. */
  readonly previousFinished: Option.Option<PreviousFinished>
  /** Where the session saves what it holds. */
  readonly saver: SessionSaver
  /**
   * The hashes of what the person trusted the runbook until it changed for,
   * when it opens (`SessionStore.rememberedTrust`). The engine trusts it if
   * they are its document's; else the session says what changed.
   */
  readonly remembered: Option.Option<DocumentHash>
  /** The sequence of the session's first event: where a resumed session's earlier one ended. */
  readonly firstSequence: number
  /** When the blocks that read a form get what is entered in it (`EngineOptions.formValues`). */
  readonly formValues: FormValues
  /**
   * Renders a template a form's value or default holds that the fill does
   * not render (linked.ts), with the variables it reads, as today's app
   * renders one: boilerplate's functions, `shell` off. It reads nothing
   * outside, so it renders before the session is trusted too.
   */
  readonly renderValue: (
    template: string,
    variables: Readonly<Record<string, unknown>>,
    timeLimitMillis: number,
  ) => Effect.Effect<TimedRender>
  /** The prefix each credential block asks the environment under first (`EngineOptions.envPrefixes`). */
  readonly envPrefixes: ReadonlyMap<BlockId, string>
  /** Whether a service principal's tenants hold a step (`EngineOptions.servicePrincipalTenants`). */
  readonly servicePrincipalTenants: "check" | "ignore"
  /**
   * What the settings say of agents now: whether they may drive the app
   * (`agentAccess`), and whether the person approves what they start
   * (`confirmAgentRuns`).
   */
  readonly agents: Effect.Effect<{ readonly access: boolean; readonly confirm: boolean }>
  /**
   * Whether the settings auto-accept a task's next files now: auto-accept
   * is on (`Settings.autoAccept`), and instruction mode, which runs
   * nothing, is off.
   */
  readonly autoAccept: Effect.Effect<boolean>
  /**
   * What watches the runbook and the files it names on disk, given the
   * session, what it holds at each named path now, and the runbook's text
   * it holds now. It runs in the session's scope: closing the session ends
   * it.
   */
  readonly watch?: (
    session: Session,
    files: () => ReadonlyMap<RunbookPath, FileFact>,
    source: () => string,
  ) => Effect.Effect<void>
}) {
  const { id, roots, baseEnvironment, freshPath, saver, registry, appVersion } = options
  const resume = Option.getOrUndefined(options.resume)
  const previousFinished = Option.getOrUndefined(options.previousFinished)
  const tally = yield* SessionWork
  const opening = yield* readBlocks(
    options.runbook.document,
    options.runbook.texts,
    options.runbook.patterns,
  )
  // What the session holds of its runbook: what it opened, until it reloads (`reload`).
  let document = opening.document
  let texts = options.runbook.texts
  let fileBytes = options.runbook.fileBytes
  /** The runbook's text, and what was at each path its blocks name, as the session holds them. */
  let source = options.runbook.source
  let heldFiles = options.runbook.files
  /**
   * What the watcher last read at each path the runbook names
   * (`filesChanged`): what a block's `filesOnDisk` shows, and what
   * `reloadFiles` takes, never read again.
   */
  const disk = new Map<RunbookPath, FileFact>()
  /**
   * What the session holds back of the runbook on disk, until a reload
   * takes one: why it refused it or did not read it, or a reload that waits
   * for the blocks running to end, which the session takes once none runs.
   */
  let reloadHold:
    | { readonly _tag: "Refused"; readonly why: Exclude<ReloadHeld, { readonly _tag: "Running" }> }
    | { readonly _tag: "Waiting"; readonly read: ParsedRunbook; readonly files: ReloadFilesFrom }
    | undefined
  /** `SessionView.reloadHeld`, as last logged. */
  let heldShown: ReloadHeld | undefined
  /** Why the session watches nothing, once its watcher stopped. */
  let unwatched: Unwatched | undefined
  /** Why the session is not saved, from a save the database refused until one succeeds. */
  let notSaved: NotSaved | undefined
  /**
   * The run that finished the session, once one did
   * (`TaskBlock.finishesSession`), with whether `SessionFinished` is logged
   * (it comes once, in the step the run finished in). Each save saves that
   * it finished, which changes nothing once the database has it
   * (`SessionSaver.finish`).
   */
  let finishedBy: { readonly finished: Finished; logged: boolean } | undefined
  let documentView = documentViewOf(document, opening.props, texts)
  let slots = slotsOf(document)
  /** The place of the block each id names, as `slots` has them. */
  let blockIndices = blockIndicesOf(document)
  /** For each block written inside blocks with a show condition, their places (`hiddenAt`). */
  let enclosing = enclosingConditions(document)
  const credentialSlots = credentialSlotsOf(slots)
  let credentialSlotAt = new Map(credentialSlots.map((slot) => [slot.index, slot]))
  const scope = yield* Scope.make()
  /**
   * Each block's read of its view data while it runs or waits its turn, by
   * block index: one at most, as a newer one interrupts it (latest wins),
   * and the scope's close ends them all.
   */
  const viewReads = yield* Scope.provide(FiberMap.make<number>(), scope)
  const startViewRead = yield* FiberMap.runtime(viewReads)()
  /** Each task's render of its next files, by block index, as `viewReads`. */
  const nextRenders = yield* Scope.provide(FiberMap.make<number>(), scope)
  const startNextRender = yield* FiberMap.runtime(nextRenders)()
  /** Renders no task keeps any more, whose folders go once the step that dropped them ends. */
  let unkept: Scope.Closeable[] = []
  /** Where the session's renders go: its own state folder, owner-only, never a task's output folder. */
  const rendersFolder = nodePath.join(options.stateFolder, "renders")
  /** The number the next ask of a read of view data takes (`ViewDataAsk.token`). */
  let viewDataAsks = 0
  /**
   * The characters of each `Read` view data as JSON, once counted: each
   * stays the same object while a block shows it, through a reload too.
   */
  const viewDataChars = new WeakMap<ViewDataView, number>()
  /** The characters of `shown` as JSON, if it is a `Read`, for the session's bound. */
  const charsOfViewData = (shown: ViewDataView | undefined): number => {
    if (shown?._tag !== "Read") return 0
    const known = viewDataChars.get(shown)
    if (known !== undefined) return known
    const chars = JSON.stringify(shown.data).length
    viewDataChars.set(shown, chars)
    return chars
  }
  /**
   * Each block's props as one text, for the key of its reads
   * (`viewReadKey`): encoded with its own schema, once for each node of
   * the document. Props that do not encode, which the parse decoded with
   * the same schema, take a text no other node's has, so a reload reads
   * them again.
   */
  const propsKeys = new WeakMap<ConfiguredNode, string>()
  /**
   * What the boilerplate renderer made of each template a form's value or
   * default holds that the fill does not render, by template and
   * variables, the most recently read last: `VALUE_RENDERS_KEPT` at
   * most, or as many as the forms' fields may hold parts, if more.
   */
  const valueRenders = new Map<string, ValueRender>()
  const valueRendersKept = () => {
    let fields = 0
    for (const { form } of records.values()) fields += form?.now.length ?? 0
    return Math.max(VALUE_RENDERS_KEPT, fields * LIMITS.maxValues)
  }
  /** Each value's render while it runs or waits its turn, by its key in `valueRenders`. The scope's close ends them. */
  const valueRendering = yield* Scope.provide(FiberMap.make<string, void, never>(), scope)
  const startValueRender = yield* FiberMap.runtime(valueRendering)()
  /** Wakes `rendersEnd`'s waits once a field's renders end and the forms that read them moved. */
  const valueRendered = yield* PubSub.sliding<void>(1)
  /** How many times a step has moved a value or an output (`movePlace`). */
  let moves = 0
  /**
   * The keys of the renders `valueRendering` runs or holds, each with
   * `moves` when a read last asked for it: one asked for again meanwhile
   * is not started again.
   */
  const valueRendersRunning = new Map<string, number>()
  /** The renders of `field` of the form at `index` (`BlockRecord.fieldRenders`). */
  const fieldRendersOf = (index: number, field: string): FieldRenders => {
    const { fieldRenders } = recordAt(index)
    const known = fieldRenders.get(field)
    if (known !== undefined) return known
    const made = { spentMillis: 0, held: 0, lock: Semaphore.makeUnsafe(1) }
    fieldRenders.set(field, made)
    return made
  }
  /** A render the field's time ran out for: the field's error until a value or an output moves. */
  const BUDGET_SPENT: ValueRender = {
    _tag: "OutOfTime",
    error: `This field's templates took over ${LIMITS.previewTimeLimitMillis} ms to render together. They render again when a value or an output changes, or the runbook reloads.`,
  }
  /**
   * What the renderer made of `template` with `variables` for `field` of
   * the form at `index` (`FormSources.render`), or undefined while it
   * renders: one asked for the first time starts, within what the field's
   * time left (`BlockRecord.fieldRenders`), and fails at once when none is left. Its
   * text is kept once it ends; when the last render the field holds ends,
   * one step moves each form that reads them, so a value of many parts is
   * read again once, not once for each.
   */
  const renderOfValue =
    (index: number): LinkLookup["render"] =>
    (template, variables, field) => {
      const key = JSON.stringify([template, variables])
      const known = valueRenders.get(key)
      if (known !== undefined) {
        valueRenders.delete(key)
        valueRenders.set(key, known)
        return known
      }
      const queue = fieldRendersOf(index, field)
      if (queue.spentMillis >= LIMITS.previewTimeLimitMillis) return BUDGET_SPENT
      // Once the session is closing, its scope's close ends every render.
      if (closing()) return undefined
      const asked = valueRendersRunning.has(key)
      valueRendersRunning.set(key, moves)
      if (asked) return undefined
      queue.held += 1
      /**
       * Its render, with the time the field's renders before it left, or
       * none once that ran out; or nothing once no read asked for it since
       * the last move, as no value holds it now. Were one to, the step once
       * the field's renders end reads it, and asks for it again.
       */
      const rendering = queue.lock.withPermits(1)(
        Effect.suspend((): Effect.Effect<ValueRender | undefined> => {
          if (valueRendersRunning.get(key) !== moves) return Effect.succeed(undefined)
          const left = LIMITS.previewTimeLimitMillis - queue.spentMillis
          if (left <= 0) return Effect.succeed(BUDGET_SPENT)
          const startedAt = moves
          return Effect.map(options.renderValue(template, variables, left), (timed) => {
            if (moves === startedAt) queue.spentMillis += timed.millis
            if (!timed.tookTooLong) return timed.render
            // Stopped short of a render's own limit: the field's time ran out.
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
        // One the field's time ran out for is not kept: asked again, it fails at once.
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
      // Never within the read that asked for it: a renderer that answers at
      // once would end it, and move the forms, while that read still runs.
      startValueRender(key, Effect.yieldNow.pipe(Effect.andThen(rendering), Effect.flatMap(keep)))
      return undefined
    }

  /**
   * Waits while `rendering` holds, read again each time a field's renders
   * end, for `LIMITS.maxRenderWaitMillis` at most: a field's time between
   * two moves (`BlockRecord.fieldRenders`), and one render it already ran at the move,
   * which its own start bounded. So renders another call keeps starting
   * never hold a caller longer, and what still renders past it reaches
   * the caller by `FieldsChanged`. Reading a form asks for the renders its
   * fields need now; the last of a field's renders moves the forms before
   * it wakes this, so one that reads what it made has started.
   */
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

  /** Whether the form at `index` has a field of `names` the renderer still renders. */
  const rendersAmong = (index: number, names: ReadonlySet<string>): boolean => {
    const form = formNowAt(index)
    return (
      form !== undefined &&
      renderingFieldsOf(form, formSourcesOf(index)).some((name) => names.has(name))
    )
  }

  /**
   * Whether a form `block` reads, as its run reads it, or its own, has a
   * field the renderer still renders.
   */
  const readsRendering = (block: BlockId): boolean => {
    const slot = slots.find((candidate) => candidate.id === block)
    if (slot === undefined) return false
    const formAt = formReaderOf(slot.node.class)
    return valueSourcesOf(slot.node).some((index) => {
      const form = index === slot.index ? formNowAt(index) : formAt(index)
      return form !== undefined && renderingFieldsOf(form, formSourcesOf(index, formAt)).length > 0
    })
  }
  const lock = yield* Semaphore.make(1)
  /** The lookups the session answers at once (`LIMITS.maxLookupsInFlight`). */
  const lookups = yield* Semaphore.make(LIMITS.maxLookupsInFlight)
  /** Wakes `events` and `waitForBlock` readers. Each keeps one pending wake at most. */
  const changed = yield* PubSub.sliding<void>(1)

  let trust: Trust = { _tag: "Untrusted" }
  /** What the person trusts the runbook until it changes for, if anything (`rememberedTrust`). */
  let remembered = Option.getOrUndefined(options.remembered)
  /**
   * The session's trust as a client reads it: `remembered` while trusted
   * for what the person trusts until it changes, and what `changed` since
   * while untrusted on anything else.
   */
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
  /** Says the session's trust (`TrustChanged`) if `change` changes it. */
  const changeTrust = (emit: (event: EngineEvent) => void, change: () => void) => {
    const before = JSON.stringify(trustState())
    change()
    const after = trustState()
    if (JSON.stringify(after) !== before) emit({ _tag: "TrustChanged", trust: after })
  }
  /**
   * Where the session is in its close: `closing` once the close starts, and
   * no command changes the session after it; `closed` once `SessionClosed`
   * is logged, and nothing is logged after it.
   */
  let closeState: "open" | "closing" | "closed" = "open"
  /** Whether the close has started: the session is closing or closed. */
  const closing = () => closeState !== "open"
  /**
   * What the session holds of each block of its document, by its place
   * (`BlockRecord`). A reload makes them anew, by `reloadedRecord`.
   */
  const records = new Map<number, BlockRecord>(
    document.blocks.map((node) => [node.index, reloadedRecord(NEW, opening.forms.get(node.index))]),
  )
  /** The record of the block at `index`, a place the document has. */
  const recordAt = (index: number): BlockRecord => {
    const record = records.get(index)
    // The session changes only what a block of its document holds.
    if (record === undefined)
      throw bugInRunbooksError(`the session has no record of a block at place ${index}`)
    return record
  }
  /** The latest run of the block at `index`: none while it is idle. */
  const runAt = (index: number): Run | undefined => records.get(index)?.run
  /**
   * What the block at `index` last wrote: its latest run's, else what a
   * reset kept of the run it took away. None for a block that wrote nothing.
   */
  const wroteAt = (index: number): Wrote | undefined => {
    const run = runAt(index)
    return run === undefined ? records.get(index)?.wrote : wroteOf(run)
  }
  /** The form of the block at `index` as it is now: none for a block without one. */
  const formNowAt = (index: number): Form | undefined => records.get(index)?.form?.now
  /** The `order` the next request asked of the person takes (`PersonRequest`). */
  let nextRequestOrder = 0
  /**
   * The requests the last reload withdrew, in the order they were asked,
   * until its step's derived changes say so (`approvalChanges`,
   * `askingChanges`).
   */
  let withdrawnByReload: ReadonlyArray<PersonRequest> = []
  /** Each request that waits for the person, in the order asked. */
  const requestsAsked = (): ReadonlyArray<PersonRequest> =>
    Array.from(records.values())
      .flatMap(({ request }) => (request === undefined ? [] : [request]))
      .sort((a, b) => a.order - b.order)
  /** Each pending approval, in the order asked. */
  const approvalsAsked = (): ReadonlyArray<Pending> => requestsAsked().flatMap(approvalIn)
  /** Each task's question that waits for the person, in the order asked. */
  const askingsAsked = (): ReadonlyArray<Asking> => requestsAsked().flatMap(askingIn)
  /** What waits for the person about the block `block` names now, if anything. */
  const requestOf = (block: BlockId): PersonRequest | undefined => {
    const index = blockIndices.get(block)
    return index === undefined ? undefined : records.get(index)?.request
  }
  /** The block's pending approval, if it has one. */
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
  /** The block's question, if it asks one now. */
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
  /**
   * Takes `held` from what waits for the person. It is what its block's
   * record holds, or one a reload withdrew: the record at its place was
   * then made with no request, and nothing asks between the reload and its
   * step's derived changes, which settle it.
   */
  const settle = (held: Pending | Asking) => {
    const blockRecord = records.get(held.slot.index)
    if (blockRecord !== undefined) blockRecord.request = undefined
  }
  const log = makeWindow(EVENT_LOG, options.firstSequence)
  /** The last event the session has logged, as a view's `sequence`: none while it has logged none. */
  const lastLogged = (): { readonly sequence?: number } =>
    log.end() === 0 ? {} : { sequence: log.end() - 1 }
  /** Whether the log has ended: its last event is `SessionClosed`, and nothing is logged after it. */
  const logEnded = () => log.slice(log.end() - 1)[0]?.event._tag === "SessionClosed"

  for (const slot of slots) {
    const record = recordAt(slot.index)
    const { form } = record
    const values = resume?.values.get(slot.id)
    if (values !== undefined && form !== undefined) form.now = resumeValues(form.now, values)
    const entered = resume?.entered.get(slot.id)
    if (entered !== undefined && slot.node.class === "task")
      record.entered = restoredEntered(entered)
    const saved = resume?.runs.get(slot.id)
    if (saved === undefined) continue
    // A resumed session saved the form as it was, not as it was submitted, so that is what its latest Submit took.
    if (slot.node._tag === "Configured" && slot.node.class === "form" && form !== undefined)
      switch (saved._tag) {
        case "Submitted":
          form.submit = { state: "submitted", last: form.now }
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
      record.run = restoredRun(slot, saved)
      record.wrote = restoredWrote(saved)
    }
  }

  /**
   * What the session last saved of the document it holds: whether its trust
   * is saved, and each block's state, by block index. It saves only what
   * changed since. A reload starts a new record, so a write of the old
   * document that ends after it marks nothing of the new.
   */
  let saved: {
    trust: boolean
    readonly blocks: Map<number, SavedBlock>
  } = { trust: false, blocks: new Map() }
  /** Where a form block is: never submitted, submitted, or reset after a Submit. */
  const submitStateOf = (index: number): SubmitState =>
    records.get(index)?.form?.submit.state ?? "never"

  /** What the person reviewed of the generated files, as the engine last gave it (`saveReview`). */
  let review: SavedReview | undefined
  /** The review last saved. */
  let savedReview: SavedReview | undefined
  /** The runbook hash the saver records: the one the session opened with, until it reloads. */
  let savedRunbook = document.hash.runbook
  /** What the person calls the session (`rename`), and the name the saver records. */
  let sessionName = options.name
  let savedName = sessionName
  const saving = yield* Semaphore.make(1)
  /**
   * What each refusal the last save met said: the next save warns only of
   * one it did not, so a refusal that lasts is warned of once.
   */
  let refusalsWarned: ReadonlySet<string> = new Set()
  /**
   * Each block a reload removed whose saved states the database may still
   * hold: each save deletes them, until the database has.
   */
  const removedSaved = new Set<BlockId>()
  let fileHashes = fileHashesOf(document)

  /**
   * What saving a credential block in `state` does: a Ready login is saved
   * with the values its provider gave; one signed out, expired or short of
   * a requirement is dropped. Any other state leaves what was saved, so a
   * login not yet checked again, or a provider that is down, keeps it.
   */
  const credentialWrite = (
    slot: CredentialSlot,
    state: CredentialState | undefined,
    env: CredentialEnv | undefined,
    files: Readonly<Record<string, string>>,
  ): Effect.Effect<void, SessionDatabaseError> | undefined => {
    switch (state?._tag) {
      case "Ready":
        return env === undefined
          ? undefined
          : saver.put(
              slot.id,
              { kind: "credential", payload: savedLoginOf(slot, state, env) },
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

  /**
   * Saves the trust, the finish, the name, the review, and each block's
   * form, submit, run, and credential with the env it gave, that changed
   * since the last save. First the session's row, if the database has not
   * taken it: refused, nothing else is saved, and the next save tries it
   * again. Each write marks what it saved once the database has it, so one
   * the database refused is made again on the next update, and warned of
   * once (`refusalsWarned`). Then the session says whether it is saved
   * (`sayNotSaved`): not when the row or a write but the name's failed, and
   * again when none did. It runs to its end, so each write it starts ends.
   */
  const persist: Effect.Effect<void> = Effect.uninterruptible(
    saving.withPermit(
      Effect.suspend(() => {
        // First, so each state saved after a reload records the runbook it was saved against.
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
        /** The last refusal that leaves part of the session unsaved: what `notSaved` says. */
        let lastRefusal: SessionDatabaseError | undefined
        const noteRefusal = (error: SessionDatabaseError) =>
          Effect.suspend(() => {
            lastRefusal = error
            return warnOf(error)
          })
        const writes: Array<Effect.Effect<void>> = []
        const write = (save: Effect.Effect<void, SessionDatabaseError>, done: () => void) =>
          writes.push(save.pipe(Effect.andThen(Effect.sync(done)), Effect.catch(noteRefusal)))
        const record = saved
        if (trust._tag === "Trusted" && trust.chosen && !record.trust)
          write(saver.trust(document.hash.combined), () => {
            record.trust = true
          })
        if (finishedBy !== undefined)
          write(saver.finish(DateTime.toEpochMillis(finishedBy.finished.at)), () => {})
        // A name the database refuses, as one another Runbooks took, is tried
        // again each save, and leaves the session saved: it keeps the name it
        // saved, and every other part still goes in.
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
        if (review !== undefined && review !== savedReview) {
          const reviewed = review
          write(saver.review(reviewed), () => {
            savedReview = reviewed
          })
        }
        // Before the blocks' own writes, so a block a later reload brought back keeps only its own.
        for (const block of removedSaved)
          write(
            Effect.forEach(SAVED_BLOCK_KINDS, (kind) => saver.drop(block, kind), {
              discard: true,
            }),
            () => {
              removedSaved.delete(block)
              // What a block brought back saved before this drop went, it saves again.
              const back = slots.find((slot) => slot.id === block)
              if (back !== undefined) record.blocks.delete(back.index)
            },
          )
        for (const slot of slots) {
          // Each row is the id's: only the block the id names saves it, not a later one of the same id.
          if (blockIndices.get(slot.id) !== slot.index) continue
          const last = record.blocks.get(slot.index) ?? NOTHING_SAVED
          const mark = (part: Partial<SavedBlock>) => () => {
            record.blocks.set(slot.index, {
              ...(record.blocks.get(slot.index) ?? NOTHING_SAVED),
              ...part,
            })
          }
          const files = fileHashes.get(slot.id) ?? {}
          const form = formNowAt(slot.index)
          if (form !== undefined && form !== last.form)
            write(
              saver.put(slot.id, { kind: "values", payload: savedValuesOf(form) }, files),
              mark({ form }),
            )
          const submitState = submitStateOf(slot.index)
          if (slot.node.class === "form" && submitState !== last.submitted)
            write(
              submitState === "submitted"
                ? saver.put(slot.id, SUBMITTED, files)
                : submitState === "reset"
                  ? saver.put(slot.id, RESET_AFTER_SUBMIT, files)
                  : saver.drop(slot.id, "run"),
              mark({ submitted: submitState }),
            )
          const run = runAt(slot.index)
          const state = run?.state ?? null
          const wrote = run === undefined ? records.get(slot.index)?.wrote : undefined
          if (slot.node.class === "task" && (state !== last.run || wrote !== last.wrote))
            write(
              run !== undefined
                ? saver.put(slot.id, { kind: "run", payload: savedRunOf(run) }, files)
                : wrote !== undefined
                  ? saver.put(slot.id, { kind: "run", payload: savedResetOf(wrote) }, files)
                  : saver.drop(slot.id, "run"),
              mark({ run: state, wrote }),
            )
          const entered = records.get(slot.index)?.entered
          if (entered !== last.entered)
            write(
              entered === undefined
                ? saver.drop(slot.id, "entered")
                : saver.put(slot.id, { kind: "entered", payload: savedEnteredOf(entered) }, files),
              mark({ entered }),
            )
          const credential = credentialSlotAt.get(slot.index)
          const login = credential === undefined ? undefined : credentials.stateOf(slot.index)
          const env = store.get(slot.id)
          if (credential !== undefined && (login !== last.credential || env !== last.env)) {
            const loginWrite = credentialWrite(credential, login, env, files)
            const marked = mark({ credential: login, env })
            if (loginWrite === undefined) marked()
            else write(loginWrite, marked)
          }
        }
        // The row once, then the rest: each other write needs it, or would try it again.
        return runbookChanged.pipe(
          Effect.andThen(saver.saveRow),
          Effect.matchEffect({
            onFailure: noteRefusal,
            onSuccess: () => Effect.all(writes, { discard: true }),
          }),
          Effect.andThen(
            Effect.suspend(() => {
              refusalsWarned = problems
              // A save with nothing to write says so too: what was refused may need no save now.
              return sayNotSaved(lastRefusal === undefined ? undefined : notSavedOf(lastRefusal))
            }),
          ),
        )
      }),
    ),
  )

  /**
   * Takes `next` as `SessionView.notSaved`, and logs `NotSavedChanged` when
   * it changed. Not once the session is closing: nothing is logged after
   * `SessionClosed`, and no window or agent acts on it then.
   */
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
  /** The blocks `isDone` is deciding, so a loop of forms that wait for each other ends. */
  const deciding = new Set<number>()
  /** The forms whose sources (`formSourcesOf`) are being read, so a loop of forms that read each other ends. */
  const reading = new Set<number>()
  /**
   * What the outermost read of a form's sources (`formSourcesOf`) has read
   * so far: each read form's fields, and each form block's outputs. A
   * form's linked defaults read the forms its block reads the same way, so
   * without it a chain of forms, each of whose fields reads the one
   * before's twice, reads each form a power of the chain's length times.
   * Each read under it reads forms with its `formAt`, which
   * `formSourcesOf` passes on. Nothing a read reads changes while it runs,
   * which is synchronous, and the outermost read forgets it all.
   */
  let readSoFar: ReadSoFar | undefined

  /** What the current synchronous pass has worked out so far. */
  let currentPass: Pass | undefined

  /** Runs `work` in the current pass, or in a new one that ends with it. */
  const inOnePass = <A>(work: (pass: Pass) => A): A => {
    if (currentPass !== undefined) return work(currentPass)
    const pass: Pass = { statuses: new Map(), running: undefined }
    currentPass = pass
    try {
      return work(pass)
    } finally {
      currentPass = undefined
    }
  }

  /** A form's doneness depends on what it waits for, so it is asked of `statusOf`. */
  const isDone = (index: number): boolean => {
    const slot = slotAt.get(index)
    if (slot === undefined || deciding.has(index)) return false
    deciding.add(index)
    const done = statusOf(slot)?._tag === "Done"
    deciding.delete(index)
    return done
  }

  /** The fields of the block's form that are empty or invalid. None for a block without a form. */
  const needsInput = (index: number): ReadonlyArray<string> => {
    const form = formNowAt(index)
    return form === undefined ? [] : fieldErrors(form, formSourcesOf(index)).map(([name]) => name)
  }

  /**
   * The form at `index` as a block that reads it gets it: as it starts, from
   * its defaults, until its first Submit, as today's app registers a form's
   * values when it appears; then as it is, each change live. A task's own
   * form, and a form nested in a task, have no Submit: they are always live.
   */
  const readFormAt = (index: number): Form | undefined =>
    readsLive(index) ? formNowAt(index) : records.get(index)?.form?.start

  /**
   * The form at `index` as a credential block reads it: as of its latest
   * Submit, so what it signs in with changes only when the person submits,
   * and an edit typed a key at a time never starts it over (CredentialBlock
   * in the block contract). Until the first Submit, and for a form with no
   * Submit, as `readFormAt` gives it.
   */
  const signInFormAt = (index: number): Form | undefined => {
    const submit = records.get(index)?.form?.submit
    return options.formValues === "live" || submit === undefined || submit.state === "never"
      ? readFormAt(index)
      : submit.last
  }

  /** How a block of `kind` reads a form: a credential block as of its latest Submit, any other as `readFormAt`. */
  const formReaderOf = (kind: BlockNode["class"]): ((index: number) => Form | undefined) =>
    kind === "credential" ? signInFormAt : readFormAt

  /** Whether a block that reads the form at `index` gets it as it is (`readFormAt`), not as it starts. */
  const readsLive = (index: number): boolean => {
    const node = slotAt.get(index)?.node
    return (
      options.formValues === "live" ||
      node?.class !== "form" ||
      node.nestedIn !== undefined ||
      submitStateOf(index) !== "never"
    )
  }

  /**
   * The first form the block reads that its readers get as it starts, not
   * yet Submitted, as what an agent's run waits for: the agent set or saw
   * values the run would not get. A person's runs with the starting values,
   * as today's app does; an agent's is refused.
   */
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
    const form = slot.reads.find(({ index }) => !readsLive(index))
    return form === undefined
      ? undefined
      : { _tag: "Blocked", by: [{ _tag: "WaitingFor", block: form.id, capability: "values" }] }
  }

  /**
   * A block that reads values waits for a readable form (`isReadable`), as
   * it reads it (`formAt`); one that only reads outputs, for a done block or
   * the outputs a cancelled rerun kept (`Failed.kept`); any other
   * reference, for a done block.
   */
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

  /**
   * Each input the block's templates read that has no value yet (`inputsIn`),
   * with the form it waits on: of the forms it reads, in order, then its
   * own, the last with the field, as for its values (`lookupOrder`). An input that no form
   * it reads has holds nothing: its run fails, naming it. A form block's
   * inputs are what its fields' linked defaults read, which read an empty
   * field as empty (form.ts), so a form waits on none.
   */
  const emptyInputsOf = (slot: Slot): ReadonlyArray<Blocker> =>
    slot.node.class === "form"
      ? []
      : emptyInputsIn(
          lookupOrder(slot.node, slot, slot.reads),
          slot.node.inputs.map(({ path }) => path),
          formReaderOf(slot.node.class),
        )

  /**
   * Each of `inputs` that has no value yet, with the form it waits on: of
   * the forms `reads` names, the last with the field, as for values. Each
   * form is checked once, the first time an input needs it, however many
   * inputs there are (`inputsIn`).
   */
  const emptyInputsIn = (
    reads: ReadonlyArray<{ readonly index: number; readonly id: BlockId }>,
    inputs: ReadonlyArray<string>,
    formAt: (index: number) => Form | undefined,
  ): ReadonlyArray<Blocker> => {
    const lastFirst = [...reads].reverse().flatMap((read) => {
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

  /** The runs running, in the runbook's order: read once a pass. */
  const runningNow = (): ReadonlyArray<Run> =>
    inOnePass(
      (pass) =>
        (pass.running ??= Array.from(records.values())
          .flatMap(({ run }) => (run?.state._tag === "Running" ? [run] : []))
          .sort((a, b) => a.slot.index - b.slot.index)),
    )

  /**
   * Each running task that takes the login of the credential block `target`
   * (its env, or its git credential), in the runbook's order. A credential
   * block's target is not changed under them.
   */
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

  /**
   * Each running task this task may not run beside, in the runbook's order:
   * one of the two runs alone and the other runs commands. None for a block
   * that is no task. A running task is refused a run before this is asked
   * (`AlreadyRunning`), so it never meets its own run here.
   */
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

  /**
   * Whether `wait` is a form's on a block of which it reads only outputs
   * its fields read (`fieldOutputsOf`), and no field asked for waits for
   * its options from (`optionsWaitFor`), as today's Inputs: the form may
   * be submitted while a linked default waits, and its readers wait for
   * what the default comes to (`isReadable`); a value typed over it waits
   * for nothing. A field's options still to come hold the form, while the
   * field is asked for, and so does an output any other part of it reads.
   */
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

  /**
   * Whether `wait` is only to read outputs of its block, and a person
   * entered a value in place of each the task reads (`enteredOf`). A block
   * it also names in a prop, as `dependsOn`, it still waits for.
   */
  const enteredInPlace = (slot: Slot, { target, outputsOnly }: Wait): boolean => {
    const read = slot.readsOutputs.find(({ index }) => index === target)
    return (
      outputsOnly &&
      read !== undefined &&
      Array.from(read.keys).every((key) => enteredOf(slot, read.id, key) !== undefined)
    )
  }

  const blockersOf = (slot: Slot): ReadonlyArray<Blocker> => {
    const waiting = slot.waits
      .filter((wait) => !isSatisfied(wait, formReaderOf(slot.node.class)))
      .filter((wait) => !waitsOnlyForFields(slot, wait))
      .filter((wait) => !enteredInPlace(slot, wait))
      .map((wait) => wait.blocker)
    // A block a role's id reads may be one the block waits for already.
    const tenants = tenantBlockersOf(slot).filter(
      (blocker) =>
        blocker._tag !== "WaitingFor" ||
        !waiting.some(
          (held) => held.block === blocker.block && held.capability === blocker.capability,
        ),
    )
    return [
      ...(trust._tag === "Trusted" ? [] : [{ _tag: "Untrusted" as const }]),
      ...waiting,
      ...emptyInputsOf(slot),
      ...tenants,
      ...exclusiveOf(slot),
    ]
  }

  /** Each role a credential block lists (`Reach`), and what it names now: its id filled from what it reads. */
  const rolesOfCredential = (credential: ConfiguredCredential): ReadonlyArray<RoleRead> => {
    const { reach } = credential.block
    if (reach === undefined) return []
    const sources = fillSourcesOf(credential.node, signInFormAt)
    return reach.roles(credential.node.props).map((role) => ({
      role,
      id: roleIdOf(role, sources, reach.idProblem),
    }))
  }

  /**
   * The credential block a task takes the roles it names from, and those
   * names: the block of the task's `reaches` scope in its `envFrom`, which
   * the parser checked lists them. None for a task that names none.
   */
  const rolesNeededBy = (
    slot: Slot,
  ):
    | { readonly signIn: ConfiguredCredential; readonly wanted: ReadonlyArray<string> }
    | undefined => {
    const { node } = slot
    if (node._tag === "Misconfigured" || node.class !== "task") return undefined
    const needs = node.block.reaches
    if (needs === undefined) return undefined
    const wanted = needs.roles(node.props)
    const signIn = slot.waits
      .flatMap(({ target, blocker }) =>
        blocker.capability === "env" ? [credentialSlotAt.get(target)] : [],
      )
      .find(
        (credential) =>
          credential?.block.scope === needs.scope && credential.block.reach !== undefined,
      )
    return signIn === undefined || wanted.length === 0 ? undefined : { signIn, wanted }
  }

  /** Whether a sign-in's tenants hold no step: it is a service principal and the engine is told to leave them (`EngineOptions.servicePrincipalTenants`). */
  const ignoresTenantsOf = (state: { readonly identity: { readonly kind: string } }): boolean =>
    options.servicePrincipalTenants === "ignore" && state.identity.kind === "servicePrincipal"

  /**
   * What holds a task for the roles it needs of its sign-in, once that is
   * Ready: for a role whose id reads what is not there yet, the block that
   * gives it or the field it reads; for one whose tenant the sign-in
   * cannot reach, the sign-in's row says why. A role not needed, and one
   * not checked yet, holds nothing.
   */
  const tenantBlockersOf = (slot: Slot): ReadonlyArray<Blocker> => {
    const needed = rolesNeededBy(slot)
    if (needed === undefined) return []
    const { signIn, wanted } = needed
    const state = credentials.stateOf(signIn.index)
    if (state?._tag !== "Ready") return []
    if (ignoresTenantsOf(state)) return []
    const reads = rolesOfCredential(signIn)
    return wanted.flatMap((name): ReadonlyArray<Blocker> => {
      const read = reads.find(({ role }) => roleKey(role.role) === roleKey(name))
      if (read === undefined) return []
      const unreachable = {
        _tag: "TenantUnreachable" as const,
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
          const empty = emptyInputsIn(
            slotAt.get(signIn.index)?.reads ?? [],
            read.id.inputs,
            signInFormAt,
          )
          return waiting.length === 0 && empty.length === 0 ? [unreachable] : [...waiting, ...empty]
        }
        case "Own":
        case "Known": {
          const row = (state.reach ?? []).find(({ role }) => roleKey(role) === roleKey(name))
          return row !== undefined && holdsRun(row.status) ? [unreachable] : []
        }
      }
    })
  }

  /**
   * Asks the sign-in about the roles `slot` needs as it is asked to run, or
   * as the person approves a run an agent asked for, whatever it last said,
   * so a login elsewhere that made a tenant refuse is found before the run
   * starts. The rows take the answer, and nothing is run or failed: the
   * block's blockers (`tenantBlockersOf`) are read from them after, in the
   * lock. It is asked before the lock is taken, and bounded as any provider
   * call, so a sign-in that does not answer holds no other command; an
   * answer for a login the block no longer has is dropped (`epoch`). A
   * block something else already holds, or that is running, is not asked
   * about.
   */
  const recheckTenants = (slot: Slot): Effect.Effect<void> =>
    Effect.suspend(() => {
      const needed = rolesNeededBy(slot)
      if (
        needed === undefined ||
        notReady(slot) !== undefined ||
        statusOf(slot)?._tag === "Running"
      )
        return Effect.void
      const state = credentials.stateOf(needed.signIn.index)
      if (state?._tag === "Ready" && ignoresTenantsOf(state)) return Effect.void
      return credentials.recheck(needed.signIn.index, needed.wanted)
    })

  /** Why the block cannot start now, whoever asks: what blocks it, then its own form. */
  const notReady = (
    slot: Slot,
  ): Extract<BlockStatus, { readonly _tag: "Blocked" | "NeedsInput" }> | undefined => {
    const by = blockersOf(slot)
    if (Arr.isReadonlyArrayNonEmpty(by)) return { _tag: "Blocked", by }
    const fields = needsInput(slot.index)
    return fields.length > 0 ? { _tag: "NeedsInput", fields } : undefined
  }

  /**
   * The first form the block reads, then its own, with a field nobody has set
   * or confirmed. A person sees the form in the window, so only an agent's
   * run waits for it.
   */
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

  /** The repository a task names with `repository`, as the task that made it registered it. */
  const repositoryFor = (slot: Slot): Option.Option<RepositoryRef> => {
    const wait = slot.waits.find(({ blocker }) => blocker.capability === "repository")
    const state = wait === undefined ? undefined : runAt(wait.target)?.state
    return state?._tag === "Done" ? state.repository : Option.none()
  }

  /**
   * Where a block's values come from, in merge order, a later one's field
   * winning: each form its `inputsId` names, in order, each once
   * (`inputsReadBy`), then its own place, a form's fields or a task's own,
   * whose fields it inherits give those forms' values
   * (`TaskBlock.inheritsFields`).
   * A run's values (`valuesFor`), the forms an approval is checked against
   * (`formsReadBy`) and a fill (`fillSourcesOf`) all take them from here,
   * so what a block shows and what its run gets agree. A block without an
   * id reads as one with it does.
   */
  const valueSourcesOf = (node: BlockNode): ReadonlyArray<number> => [
    ...inputsReadBy(node, blockIndices).map(({ index }) => index),
    node.index,
  ]

  /** The values a task runs with, from its value sources (`valueSourcesOf`). */
  const valuesFor = (slot: Slot): TaskValues =>
    new Map(
      valueSourcesOf(slot.node).flatMap((index) => {
        const form = readFormAt(index)
        return form === undefined ? [] : Array.from(valuesOf(form, formSourcesOf(index)))
      }),
    )

  /** Whether the block at `index` is a task whose own form inherits (`TaskBlock.inheritsFields`). */
  const inheritsAt = (index: number): boolean => {
    const node = document.blocks[index]
    return node !== undefined && inheritsFields(node)
  }

  /**
   * What the form at `index` reads beyond its own fields (`FormSources`),
   * as a block that reads forms with `formAt` reads them: the fields of
   * the forms its block's `inputsId` names, as a linked default reads them
   * (`linkedFieldsOf`), waiting while they wait and failed while they have
   * an error, the last with the field winning, as for its values
   * (`valueSourcesOf`); and each output as its block last published it,
   * `notRun` while the block is not done. The
   * parser refuses a loop of forms that read each other, so a form met
   * again on the way reads nothing. A task's own form inherits the fields
   * those forms have where the task says so (`TaskBlock.inheritsFields`).
   */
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
      // As `field` and `output` find them: the last form read that has the field, the block's declaration.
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

  /**
   * `work` while the form at `index` reads its sources, with what the
   * outermost read has read so far (`readSoFar`), as `formAt` gives forms:
   * each form's fields and each form block's outputs are read once.
   */
  const readingFrom = <A>(
    index: number,
    formAt: (index: number) => Form | undefined,
    work: (read: {
      readonly values: (index: number) => ReadonlyMap<string, Linked<Held<FieldValue>>> | undefined
      readonly outputs: (slot: Slot) => ReadonlyMap<string, Held<string>> | undefined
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

  /**
   * What a fill of the block's text or props reads (the block contract's
   * Filling): its value sources (`valueSourcesOf`), as `formAt` gives
   * them (a run's `readFormAt`, unless a credential block's props), and
   * each output as its block last published it.
   */
  const fillSourcesOf = (
    node: BlockNode,
    formAt: (index: number) => Form | undefined = readFormAt,
  ): FillSources => {
    const values = new Map<string, Held<FieldValue>>()
    for (const index of valueSourcesOf(node)) {
      const form = formAt(index)
      if (form !== undefined)
        for (const [name, held] of heldValuesOf(form, formSourcesOf(index, formAt)))
          values.set(name, held)
    }
    return {
      input: ([name, ...keys]) => {
        const held = name === undefined ? undefined : values.get(name)
        const value = held === undefined ? undefined : valueAt(reveal(held), keys)
        if (held === undefined || value === undefined) return undefined
        return held.sensitive ? Redacted.make(value) : value
      },
      output: (block, key) => {
        const slot = slots.find((candidate) => candidate.id === block)
        return (slot === undefined ? undefined : outputsAsRead(slot, formAt))?.get(key)?.value
      },
    }
  }

  /**
   * A block's outputs as a reader that reads forms with `formAt` gets them:
   * once it is done, a form's from `formAt`, as that reader reads the
   * form's values, so a credential block reads them as of the form's latest
   * Submit (`signInFormAt`); any other block's as it publishes them
   * (`outputsPublished`).
   */
  const outputsAsRead = (
    slot: Slot,
    formAt: (index: number) => Form | undefined,
  ): ReadonlyMap<string, Held<string>> | undefined => {
    const given = outputsPublished(slot)
    if (given === undefined || slot.node.class !== "form") return given
    const form = formAt(slot.index)
    return form === undefined
      ? given
      : outputsOf(form, slot.formOutputs, formSourcesOf(slot.index, formAt))
  }

  /**
   * The props `node`'s view gets, as its block sends them (`written`,
   * `DocumentBlock.props`), and those it shows (`showing`): a
   * display block's every one but those it keeps as written
   * (`DisplayBlock.asWritten`); another block's shown props (`ShownProps`),
   * only once one reads a value, as until then `written` is what it shows.
   * Undefined for a block that shows none, or that is misconfigured.
   */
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
      const asWritten: ReadonlyArray<string> = block.asWritten ?? []
      const showing = Object.fromEntries(
        Object.entries(propsIn(sent.props)).filter(([name]) => !asWritten.includes(name)),
      )
      return { node, written: sent.props, showing }
    }
    const showing = pickedProps(sent.props, names)
    return jsonHoldsReference(showing) ? { node, written: sent.props, showing } : undefined
  }

  /**
   * The props a block sends filled (`showingOf`), or why they cannot be. A
   * display block's are checked with its own schema, those it keeps as
   * written among them, unfilled. Another block's shown props are checked
   * with their fields alone (`viewPropsSchema`), since its view gets only
   * those, and its other props stay as written.
   */
  const filledProps = (
    { node: { block, props }, written, showing }: NonNullable<ReturnType<typeof showingOf>>,
    sources: FillSources,
  ): Result.Result<Schema.Json, unknown> => {
    if (block.class === "display")
      return Result.flatMap(fillProps(block.props, props, sources, block.asWritten), ({ value }) =>
        sentProps(block, value),
      )
    const schema = viewPropsSchema(block)
    // registryProblems names a block that shows props from a schema that is no struct.
    if (schema === undefined) return Result.fail("no struct to pick its shown props from")
    const filled = Object.fromEntries(
      Object.entries(showing).map(([name, value]) => [name, fillJson(value, sources).value]),
    )
    return Result.map(Schema.decodeUnknownResult(schema)(filled), () => ({
      ...propsIn(written),
      ...filled,
    }))
  }

  /**
   * What the block shows now, filled, if its title or description reads a
   * value, or the props it shows do (`showingOf`, `ShownView`). Props their
   * schema refuses filled show as written (`filledProps`).
   */
  const shownOf = (node: BlockNode): ShownView | undefined => {
    const { title, description } = node.shared
    const shows = showingOf(node)
    const values = viewValuesFor(node)
    const hidden = mayHide(node) ? hiddenAt(node.index) : undefined
    const viewData = records.get(node.index)?.viewData?.shown
    const nextRun = nextRunOf(node)
    const nextFiles = records.get(node.index)?.nextFiles?.shown
    // A task that renders its output may show next files, so it shows none once they go.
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
    // Props their schema refuses filled show as written, their trees too.
    const filled = shows === undefined ? undefined : filledProps(shows, sources)
    const shownProps =
      shows === undefined || filled === undefined
        ? undefined
        : Result.getOrElse(filled, () => shows.written)
    const markdown =
      shows === undefined || filled === undefined
        ? undefined
        : markdownOf(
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

  /** Whether the block has a show condition the engine follows, or is written inside one. */
  const mayHide = (node: BlockNode): boolean =>
    conditionOf(node) !== undefined || enclosing.has(node.index)

  /** The block's show condition, unless it is misconfigured: then it shows, its errors in place of its view. */
  const conditionOf = (node: BlockNode) =>
    node._tag === "Misconfigured" ? undefined : node.showWhen

  /**
   * Whether the block at `index` shows by its own condition: it has none,
   * it holds, or it is a task that runs, which stays in view until it ends.
   */
  const showsByOwn = (index: number): boolean => {
    const node = document.blocks[index]
    const condition = node === undefined ? undefined : conditionOf(node)
    if (condition === undefined) return true
    const slot = slotAt.get(index)
    if (slot?.node.class === "task" && statusOf(slot)?._tag === "Running") return true
    return conditionHolds(condition, {
      status: ({ block }) => {
        const target = slotAt.get(blockIndices.get(block) ?? -1)
        return target === undefined ? undefined : statusOf(target)
      },
      output: ({ block, key }) => {
        const target = slotAt.get(blockIndices.get(block) ?? -1)
        return target === undefined ? undefined : outputsAsRead(target, readFormAt)?.get(key)?.value
      },
    })
  }

  /**
   * Whether the block at `index` is hidden now (`ShownView.hidden`): by its
   * own condition (`showsByOwn`), or because a block it is written inside
   * is. A task that runs inside a block that hides is hidden with it.
   */
  const hiddenAt = (index: number): boolean =>
    !showsByOwn(index) || (enclosing.get(index) ?? []).some((outer) => !showsByOwn(outer))

  /**
   * The values `node`'s view is sent (`ShownView.values`), for a display
   * block or a form whose `viewValues(props)` is true and that reads a
   * form: each form its `inputsId` names, in order, as a reader gets it
   * (`readFormAt`), a later one's field winning, a sensitive value
   * `<redacted>` as a fill shows it, and a field that holds none left out.
   */
  const viewValuesFor = (node: BlockNode): Record<string, FieldValue> | undefined => {
    if (node._tag === "Misconfigured") return undefined
    const { block } = node
    if (block.class !== "display" && block.class !== "form") return undefined
    if (block.viewValues?.(node.props) !== true) return undefined
    const read = inputsReadBy(node, blockIndices)
    if (read.length === 0) return undefined
    // A Map, then own keys: a field named `__proto__` is a key like any other.
    const values = new Map<string, FieldValue>()
    for (const { index } of read)
      for (const [name, held] of viewValuesOf(readFormAt(index) ?? [], formSourcesOf(index)))
        values.set(
          name,
          held.sensitive ? maskOutput(Redacted.make(templateText(reveal(held)))) : held.value,
        )
    return Object.fromEntries(values)
  }

  /** Logs the block's form's fields, as a client is shown them. */
  const logFields = (
    slot: Slot,
    fields: ReadonlyArray<FieldView>,
    emit: (event: EngineEvent) => void,
  ) => {
    recordAt(slot.index).fieldsLogged = fields
    emit({ _tag: "FieldsChanged", block: slot.id, fields })
  }

  /**
   * A `FieldsChanged` for each form whose fields read other blocks
   * (`readsOthers`) once what they read moved them: an output published or
   * withdrawn, or a field of a form it reads, which a variable the form
   * inherits is.
   */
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

  /**
   * The places a step moved before its shown views were derived
   * (`shownChanges`): a form a SetValues was sent to, and a block whose
   * outputs were published or withdrawn, whatever their values.
   */
  const movedPlaces = new Set<number>()
  /**
   * Notes that the step moved the place `at`: each field's renders have
   * their time again (`giveTimeAgain`).
   */
  const movePlace = (at: number) => {
    movedPlaces.add(at)
    moves += 1
    for (const { fieldRenders } of records.values()) giveTimeAgain(fieldRenders)
  }

  /** Notes the place of the block whose outputs `event` publishes or withdraws, if it does. */
  const movedBy = (event: EngineEvent) => {
    if (event._tag !== "OutputsPublished" && event._tag !== "OutputsWithdrawn") return
    const at = blockIndices.get(event.block)
    if (at !== undefined) movePlace(at)
  }

  /**
   * The places whose values or outputs the task at `index` reads, its own
   * among them: the forms it reads (`valueSourcesOf`) and the blocks whose
   * outputs its props read (`Slot.readsOutputs`), then, for each form block
   * among them, what that form reads in turn: the forms its `inputsId`
   * names, and the outputs its fields' defaults and options read, which the
   * document's edges hold, a form's fields from a file too. A task or
   * credential block it reads is not followed: only its own run or sign-in
   * moves its outputs.
   */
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

  /** The scripts the task in `slot` runs, as its next run shows them (`nextRunScriptsOf`). */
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

  /** Whether the block in `target` declares its output `key` sensitive: a form's, when its field is. */
  const declaresSensitive = (target: Slot, key: string): boolean => {
    const credential = credentialSlotAt.get(target.index)
    const decls = Option.isSome(target.runnable)
      ? target.runnable.value.outputs
      : (credential?.outputs ?? {})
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

  /**
   * What a run started now gets of `.outputs.<block>.<key>`, as `readsFor`
   * gives it: the output, `Waiting` while the block publishes none (it is
   * not done, and no cancelled rerun kept its outputs), `Missing` when
   * what it publishes lacks the key. Sensitive when it is held so, or
   * its block declares it so, whatever it reads.
   */
  const outputRead = (block: BlockId, key: string): ReferenceRead => {
    const target = slotAt.get(blockIndices.get(block) ?? -1)
    if (target === undefined) return { _tag: "Missing", sensitive: false }
    const given = outputsPublished(target)
    const held = given?.get(key)
    const sensitive = held?.sensitive === true || declaresSensitive(target, key)
    if (held !== undefined) return { _tag: "Value", value: reveal(held), sensitive }
    return { _tag: given === undefined ? "Waiting" : "Missing", sensitive }
  }

  /**
   * The value a person entered in place of the output `block`'s `key` for
   * the task in `slot`, while its `env` reads that output (`EnterOutputs`).
   */
  const enteredOf = (slot: Slot, block: BlockId, key: string): Held<string> | undefined =>
    slot.envOutputs.get(block)?.has(key) === true
      ? records.get(slot.index)?.entered?.get(block)?.get(key)
      : undefined

  /**
   * What each reference in the `env` of the task in `slot` reads, as a run
   * started now reads it: an input from the last of the forms it reads with
   * the field, as for its values (`valuesFor`), an output as its block gave
   * it (`outputRead`), or the value a person entered in its place
   * (`enteredOf`), sensitive when that was, or when the output is or may
   * be one: its block has given no outputs (`Waiting`), as for a form's
   * value typed in place of an output. A block that gave outputs without
   * it (`Missing`) doesn't hide it.
   */
  const referenceReaderOf = (slot: Slot): ((reference: ReferenceSource) => ReferenceRead) => {
    let readers: ReadonlyArray<ReturnType<typeof inputReader>> | undefined
    const readersOf = () =>
      (readers ??= [...slot.reads, slot].reverse().flatMap(({ index }) => {
        const form = readFormAt(index)
        return form === undefined ? [] : [inputReader(form, formSourcesOf(index))]
      }))
    return (reference) => {
      if (reference._tag === "Output") {
        const output = outputRead(reference.block, reference.key)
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
        const got = reader(reference.path)
        if (got !== undefined)
          return got._tag === "Value" ? { ...got, value: templateText(got.value) } : got
      }
      return { _tag: "Missing", sensitive: false }
    }
  }

  /**
   * The task's next run as it stands now (`draftNextRun`), its `env` read
   * as a run started now reads it (`referenceReaderOf`). Undefined for a
   * block that is no task, has configuration errors, or runs no script.
   */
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

  /**
   * The task's next run (`ShownView.nextRun`), with its version
   * (`versioned`): a new one once a place it reads moved in the step
   * (`movedPlaces`), or it drafts otherwise.
   */
  const nextRunOf = (node: BlockNode): NextRun | undefined => {
    const draft = nextRunDraftOf(node)
    const blockRecord = recordAt(node.index)
    if (draft === undefined) {
      blockRecord.nextRun = undefined
      return undefined
    }
    const read = readPlacesOf(node.index)
    const next = versioned(
      blockRecord.nextRun,
      draft,
      Array.from(movedPlaces).some((place) => read.has(place)),
    )
    blockRecord.nextRun = next
    return { version: next.version, ...draft.view }
  }

  /** The version of the task's next files shown now, while the session keeps their render. */
  const keptVersion = (slot: Slot): NextFilesVersion | undefined => {
    const held = records.get(slot.index)?.nextFiles
    return held?.kept !== undefined &&
      held.shown._tag === "Rendered" &&
      held.shown.version === held.kept.version
      ? held.kept.version
      : undefined
  }

  /**
   * Whether a run of `slot` now is an Update: a run of a task that renders
   * its output, after one that wrote files, which a reset did not undo.
   */
  const updatesRender = (slot: Slot): boolean =>
    rendersOutput(slot.node) && wroteAt(slot.index) !== undefined

  /**
   * The task's next files as shown, their output folder read again: as
   * they were; or, a file there changed since, read again and shown at a
   * new version, so a person's edit shows as what a run would write over.
   * None while none show rendered, and once the read fails, which shows.
   */
  const keptAgain = (slot: Slot): Effect.Effect<KeptRender | undefined> =>
    Effect.gen(function* () {
      const kept = records.get(slot.index)?.nextFiles?.kept
      if (kept === undefined || keptVersion(slot) === undefined || trust._tag === "Untrusted")
        return undefined
      const again = yield* Effect.result(
        trust.runner.readNextFiles(kept.folder, kept.output, kept.owned),
      )
      if (Result.isSuccess(again) && again.success.disk === kept.read.disk) return kept
      return yield* update((): KeptRender | undefined => {
        const held = records.get(slot.index)?.nextFiles
        if (held === undefined || held.kept !== kept) return undefined
        if (Result.isFailure(again)) {
          unkeep(slot.index)
          held.shown = { _tag: "Failed", message: renderFailure(again.failure) }
          return undefined
        }
        const renewed = { ...kept, version: newNextFilesVersion(), read: again.success }
        held.kept = renewed
        held.shown = { _tag: "Rendered", version: renewed.version }
        return renewed
      })
    })

  /**
   * The next files a run of `slot` writes, read again (`keptAgain`). A run
   * that sent `version`: `Same` while that is still their version, else
   * `Changed`, every version for a block that shows none. An agent's
   * Update that sent none: those shown, `Changed` while none are, as an
   * agent writes only next files a person could see. Any other run that
   * sent none: none, and it renders as it starts.
   */
  const nextFilesFor = (
    slot: Slot,
    origin: Origin,
    version: NextFilesVersion | undefined,
  ): Effect.Effect<
    { readonly _tag: "Changed" } | { readonly _tag: "Same"; readonly kept: KeptRender } | undefined
  > =>
    Effect.gen(function* () {
      if (version === undefined && (origin !== "agent" || !updatesRender(slot))) return undefined
      const kept = yield* keptAgain(slot)
      return kept === undefined || (version !== undefined && kept.version !== version)
        ? ({ _tag: "Changed" } as const)
        : ({ _tag: "Same", kept } as const)
    })

  /**
   * Why the check of what an Update of `slot` would write failed, as a
   * run's failure, while it stays failed. An Update that names no version
   * runs renders as it starts, and what it renders now was never shown, so
   * it fails with that reason, writes nothing, and renews the check.
   */
  const failedCheck = (slot: Slot): TaskFailed | undefined => {
    const shown = records.get(slot.index)?.nextFiles?.shown
    return shown?._tag === "Failed" && updatesRender(slot)
      ? new TaskFailed({ message: shown.message })
      : undefined
  }

  /**
   * Whether a run that writes `kept` would write over or remove a file
   * that is not as the block's runs last wrote it (`NextFile.edited`): one
   * a person changed since, one the block never wrote, or one it can't
   * read. `keptAgain` read the output folder just before.
   */
  const overwritesEdit = (kept: KeptRender): boolean => kept.read.edited.length > 0

  /** The render the task at `index` keeps, which the run that starts now takes: no step drops it. */
  const takeKept = (index: number): KeptRender | undefined => {
    const held = records.get(index)?.nextFiles
    const kept = held?.kept
    if (held !== undefined) held.kept = undefined
    return kept
  }

  /**
   * `NextRunChanged` for a run that sent `version` when that is not the
   * version of the block's next run as last shown (`ShownView.nextRun`),
   * every version for a block that has none.
   */
  const nextRunChanged = (slot: Slot, version: NextRunVersion | undefined): Refusal | undefined =>
    version === undefined || records.get(slot.index)?.nextRun?.version === version
      ? undefined
      : { _tag: "NextRunChanged" }

  /**
   * A `ShownChanged` for each block whose filled text changed since it was
   * last logged. What the step moved is then taken (`movedPlaces`).
   */
  const shownChanges = (): ReadonlyArray<EngineEvent> => {
    const changes = document.blocks.flatMap((node): ReadonlyArray<EngineEvent> => {
      const shown = shownOf(node)
      const blockRecord = recordAt(node.index)
      const before = blockRecord.shownLogged
      if (shown === undefined || (before !== undefined && sameShown(before, shown))) return []
      blockRecord.shownLogged = shown
      return [{ _tag: "ShownChanged", shown }]
    })
    movedPlaces.clear()
    return changes
  }

  /**
   * A credential block's props filled, or the PropError that fails the
   * block (the block contract's CredentialBlock): a reference with no
   * value, props its schema refuses filled, or a prop that still holds
   * `{{ }}` filled, which the block would read as a value still to come.
   * Its message follows the prop's name, as the window says it: "`region`
   * reads ...".
   */
  const credentialPropsOf = ({ node }: ConfiguredCredential): Result.Result<unknown, PropError> => {
    const filled = fillProps(node.block.props, node.props, fillSourcesOf(node, signInFormAt))
    if (Result.isFailure(filled)) {
      const { prop, message } = filled.failure
      return Result.fail(new PropError({ prop, message: `is refused once filled: ${message}` }))
    }
    // Nothing waits for what a prop it only shows reads, its own title among them (`onlyShows`).
    const read = ({ prop }: { readonly prop: string }) => !onlyShows(node.block, prop)
    const [missing] = filled.success.missing.filter(read)
    if (missing !== undefined)
      return Result.fail(
        new PropError({
          prop: missing.prop,
          message: `reads ${missing.written}, which has no value.`,
        }),
      )
    const [templated] = filled.success.templated.filter(read)
    return templated === undefined
      ? Result.succeed(filled.success.value)
      : Result.fail(
          new PropError({
            prop: templated.prop,
            message: `is refused once filled: it still holds {{ }} at character ${templateAt(templated.text)}, which nothing fills in.`,
          }),
        )
  }

  /** The request a credential block's props make now, filled, or the PropError that fails it. */
  const credentialRequestOf = (slot: Slot): Result.Result<CredentialRequest, PropError> => {
    const credential = credentialSlotAt.get(slot.index)
    // The session asks only of a credential block with no configuration errors.
    if (credential === undefined) throw bugInRunbooksError(`${slot.id} is not a credential block`)
    return Result.map(credentialPropsOf(credential), (props) =>
      withEnvPrefix(credential.block.request(props), options.envPrefixes.get(slot.id)),
    )
  }

  /** The instruction a credential block's props make, filled as far as they fill, else as written. */
  const credentialInstructionOf = (slot: Slot): Instruction | undefined => {
    const credential = credentialSlotAt.get(slot.index)
    if (credential === undefined) return undefined
    const { block, props } = credential.node
    const filled = fillProps(block.props, props, fillSourcesOf(credential.node, signInFormAt))
    return block.instruction(Result.isSuccess(filled) ? filled.success.value : props)
  }

  /**
   * What a task reads from the session: its values, each output its
   * templates name as its block last published it, or as a person entered
   * it in its place (`enteredOf`), and the files it names as they were
   * hashed when the runbook opened, as text and as bytes. An output its
   * block has not published, and no person entered, is left out.
   */
  const readsFor = (slot: Slot): TaskReads => {
    const outputs: BlockOutputs = new Map(
      slot.readsOutputs.map((read) => {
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
        return [read.id, named] as const
      }),
    )
    return {
      values: valuesFor(slot),
      outputs,
      files: texts.get(slot.index) ?? NO_FILES,
      fileBytes: fileBytes.get(slot.index) ?? NO_FILE_BYTES,
    }
  }

  /**
   * A block's own run decides its status once it has one. Only an idle block,
   * or a submitted form, shows what blocks it or its fields that need input;
   * `runBlock` still refuses a block that has run while either holds.
   */
  const statusOf = (slot: Slot): BlockStatus | undefined =>
    slot.node.class === "display" ? undefined : lifecycleStatusOf(slot)

  /**
   * The status of a form, task or credential block, each of which has one
   * (`BlockSummary.status`): a display block has none (`statusOf`).
   */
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
    // A task's own form has no Submit: it counts as submitted, as today's app has it.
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

  /**
   * A credential block's lifecycle decides its status once it has started,
   * which it does once nothing blocks it and its props fill, unless its
   * detection waits for the block a source names. Props that do not fill
   * fail it, with no lifecycle.
   */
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
    const state = credentials.stateOf(slot.index)
    if (state !== undefined) return credentialStatus(state)
    const request = credentialRequestOf(slot)
    return Result.isFailure(request) ? { _tag: "Failed", error: request.failure } : { _tag: "Idle" }
  }

  /** What a done form or credential block publishes: a form's from its values, a credential's from its provider. */
  const derivedOutputs = (slot: Slot): ReadonlyMap<string, Held<string>> | undefined => {
    switch (slot.node.class) {
      case "form": {
        const form = formNowAt(slot.index)
        return form === undefined
          ? undefined
          : outputsOf(form, slot.formOutputs, formSourcesOf(slot.index))
      }
      case "credential":
        return credentialSlotAt.has(slot.index) ? credentials.outputs(slot.index) : undefined
      case "display":
      case "task":
        return undefined
    }
  }

  /**
   * Publishes a form's or credential block's outputs as it becomes done or
   * they change, and withdraws them as it stops being done.
   */
  const derivedOutputChanges = (): ReadonlyArray<EngineEvent> =>
    slots.flatMap((slot): ReadonlyArray<EngineEvent> => {
      const blockRecord = recordAt(slot.index)
      const before = blockRecord.published
      const outputs = statusOf(slot)?._tag === "Done" ? derivedOutputs(slot) : undefined
      if (outputs === undefined) {
        if (before === undefined) return []
        blockRecord.published = undefined
        movePlace(slot.index)
        return [{ _tag: "OutputsWithdrawn", block: slot.id }]
      }
      if (before !== undefined && sameOutputs(before, outputs)) return []
      blockRecord.published = outputs
      movePlace(slot.index)
      return [{ _tag: "OutputsPublished", block: slot.id, outputs: outputsView(outputs) }]
    })

  /**
   * A `BlockStatusChanged` for each block whose status moved, and a
   * `BlockActionsChanged` for each whose actions changed while its status
   * did not: a client that read a view then reads it again either way.
   */
  const statusChanges = (): ReadonlyArray<EngineEvent> =>
    slots.flatMap((slot): ReadonlyArray<EngineEvent> => {
      const status = statusOf(slot)
      if (status === undefined) return []
      const blockRecord = recordAt(slot.index)
      const before = blockRecord.status
      const actions = actionsOf(slot, status)
      const offered = `${actions.join()} ${runNeedsInput(slot, status)}`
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

  /** The blocks running now, as a reload counts them. */
  const runningIds = (): ReadonlyArray<BlockId> =>
    inOnePass(() =>
      // A block awaiting approval is not running: a reload withdraws its approval (`reloadedRecord`).
      slots.filter((slot) => statusOf(slot)?._tag === "Running").map((slot) => slot.id),
    )

  /**
   * Why the session holds back the runbook on disk now: refused, unread, or
   * waiting for the blocks running. Once the last ends, it names those it
   * waited for until the session takes the reload.
   */
  const heldNow = (): ReloadHeld | undefined => {
    if (reloadHold === undefined) return undefined
    if (reloadHold._tag === "Refused") return reloadHold.why
    const [first, ...rest] = runningIds()
    return first === undefined ? heldShown : { _tag: "Running", blocks: [first, ...rest] }
  }

  const sameHeld = (a: ReloadHeld | undefined, b: ReloadHeld | undefined): boolean =>
    a?._tag === "Running" && b?._tag === "Running" ? a.blocks.join() === b.blocks.join() : a === b

  /** `SessionFinished`, in the step a run finished the session, after its block's status. */
  const finishedChanges = (): ReadonlyArray<EngineEvent> => {
    if (finishedBy === undefined || finishedBy.logged) return []
    finishedBy.logged = true
    return [{ _tag: "SessionFinished", block: finishedBy.finished.block }]
  }

  /** `ReloadHeldChanged`, when why the session holds back a reload moved. */
  const heldChanges = (): ReadonlyArray<EngineEvent> => {
    const now = heldNow()
    if (sameHeld(now, heldShown)) return []
    heldShown = now
    return [
      now === undefined ? { _tag: "ReloadHeldChanged" } : { _tag: "ReloadHeldChanged", held: now },
    ]
  }

  /**
   * Set while a reload stops the credential blocks it starts over: none
   * starts until their providers are closed, as each one's state folder is
   * the one its block had.
   */
  let reloading = false

  /**
   * Each credential block whose lifecycle stopped (`restarts`) until its
   * provider is closed: none starts again before, as its state folder is
   * the one it had.
   */
  const startingOver = new Set<BlockId>()

  /**
   * The request a credential block's lifecycle may start with now: the
   * session is trusted, nothing blocks it, and its props fill.
   */
  const startWith = (index: number): CredentialRequest | undefined => {
    const slot = slotAt.get(index)
    if (closing() || reloading || slot === undefined || startingOver.has(slot.id)) return undefined
    if (blockersOf(slot).length > 0) return undefined
    const request = credentialRequestOf(slot)
    return Result.isSuccess(request) ? request.success : undefined
  }

  /**
   * Starts over, in the caller's step, each credential block whose
   * lifecycle started with a request its props no longer make: what they
   * read changed, something blocks it again, or they no longer fill. Logs
   * `CredentialStartedOver` for each, and returns, by block, what closes
   * each one's provider.
   */
  const restarts = (
    emit: (event: EngineEvent) => void,
  ): ReadonlyArray<readonly [BlockId, Effect.Effect<void>]> =>
    slots.flatMap((slot) => {
      if (!credentialSlotAt.has(slot.index) || startingOver.has(slot.id)) return []
      const started = credentials.requestOf(slot.index)
      if (started === undefined) return []
      const now = blockersOf(slot).length > 0 ? undefined : credentialRequestOf(slot)
      if (now !== undefined && Result.isSuccess(now) && Equal.equals(now.success, started))
        return []
      startingOver.add(slot.id)
      emit({ _tag: "CredentialStartedOver", block: slot.id })
      return [[slot.id, credentials.restart(slot.index)] as const]
    })

  /** Logs `events`, numbered on from the last, at `at`. */
  const logEvents = (events: ReadonlyArray<EngineEvent>, at: DateTime.Utc) => {
    const first = log.end()
    log.push(events.map((event, i) => ({ session: id, sequence: first + i, at, event })))
  }

  /**
   * As `update`, for a running run's events and its log's flush: a change
   * to what only the run holds (its log, the outputs it holds until it
   * ends, its warning, the files it touched). No block's status, published
   * outputs or shown text, no approval, reload hold, credential block or
   * folder listing reads them, and the session saves none of them (a run
   * is saved as its state changes), so the step derives nothing and saves
   * nothing: a run's lines cost the same in a session of any size. Its end,
   * which other blocks read, goes through `update` (`finish`). Only a run's
   * own fibers call it, and a session's close ends them before it marks
   * the session closed, so no step of it comes after. `sayNotSaved` calls
   * it too, for whether the session is saved, which nothing reads either,
   * and never once the session is closing. `change` gets the step's time,
   * which its events are logged at and its log lines say, as `update`'s.
   */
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

  /**
   * Whether the session reads `node`'s view data (`ShownView.viewData`): it
   * is trusted, and the block declares `viewData` and has no configuration
   * errors. A task's instruction is told the same (`InstructionView`), so
   * the two can't differ.
   */
  const readsViewData = (node: BlockNode): boolean =>
    trust._tag === "Trusted" && node._tag === "Configured" && viewDataOf(node.block) !== undefined

  /** `node`'s props as one text (`propsKeys`). */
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

  /**
   * What `node`'s view data is short of a read (`ViewData` in the block
   * contract): none outside a trusted session, for a block that declares
   * none, or one with configuration errors; `Waiting` while a field its
   * templates read is empty, or a block whose outputs they read is not
   * done; else what to read with, and its key. What it reads holds
   * nothing else up: it is no edge.
   */
  const viewDataAskOf = (
    node: BlockNode,
  ):
    | ViewDataView
    | { readonly _tag: "Ask"; readonly key: string; readonly input: ViewInput }
    | undefined => {
    if (node._tag === "Misconfigured" || !readsViewData(node)) return undefined
    const declared = viewDataOf(node.block)
    if (declared === undefined) return undefined
    const templates = declared.templates?.(node.props) ?? []
    // Its own form as it is now, as its view sets it; another as a block that reads it gets it.
    const formFor = (index: number) => (index === node.index ? formNowAt(index) : readFormAt(index))
    const named = inputsReadBy(node, blockIndices)
    const reads =
      node.id === undefined ? named : lookupOrder(node, { index: node.index, id: node.id }, named)
    const inputs = new Set(
      templates.flatMap((text) =>
        templateReferences(text).flatMap((ref) => (ref._tag === "Input" ? [ref.path] : [])),
      ),
    )
    const outputs = new Map<BlockId, ReadonlyMap<string, Held<string>>>()
    const unpublished = new Set<BlockId>()
    for (const read of outputsRead(...templates)) {
      const slot = slots.find((candidate) => candidate.id === read.block)
      const given = slot === undefined ? undefined : outputsAsRead(slot, readFormAt)
      if (given === undefined) {
        unpublished.add(read.block)
        continue
      }
      const held = given.get(read.key)
      if (held !== undefined)
        outputs.set(read.block, new Map([...(outputs.get(read.block) ?? []), [read.key, held]]))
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
    const values = new Map<string, Held<FieldValue>>()
    for (const index of valueSourcesOf(node)) {
      const form = formFor(index)
      if (form !== undefined)
        for (const [key, held] of heldValuesOf(form, formSourcesOf(index))) values.set(key, held)
    }
    const slot = slotAt.get(node.index)
    const input = viewInputOf(values, outputs, {
      roots,
      repository: slot === undefined ? Option.none() : repositoryFor(slot),
    })
    return { _tag: "Ask", key: viewReadKey(propsKeyOf(node), input), input }
  }

  /**
   * The blocks whose read of their view data starts over, in the caller's
   * step: each whose ask (`viewDataAskOf`) changed since it last asked,
   * and each with a read running that it asks for no more. Each other
   * block takes what `viewDataAskOf` says: none, or `Waiting`. One that
   * asks again keeps what it shows until its read ends, unless it shows
   * none yet, or only that it waits.
   */
  const viewDataToRead = (): ReadonlyArray<number> => {
    const asking = document.blocks.flatMap((node) => {
      const now = viewDataAskOf(node)
      const blockRecord = recordAt(node.index)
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
    // Once the session is closing, its scope's close ends every read, and
    // a closed FiberMap cannot be iterated: its iterator throws.
    const unasked = closing()
      ? []
      : Array.from(viewReads, ([index]) => index).filter(
          (index) => records.get(index)?.viewData?.asked === undefined,
        )
    return [...asking, ...unasked]
  }

  /**
   * Reads the view data the block at `index` asks for when its turn comes,
   * `LIMITS.viewDataEveryMillis` after its last read started, within the
   * engine's bounds (`boundedRead`), and takes it if the block's ask still
   * has this ask's number when the read ends: a newer ask interrupts this
   * read (`startViewRead`), waiting or reading, and a read that ends
   * before the newer one starts, or before a reset, is dropped. What it
   * reads is read at its start, so the last to start reads what the block
   * asks for last. It reads nothing for an ask that ended: a reload put
   * that ask's block where the block before left this start.
   */
  const readViewDataFor = (index: number): Effect.Effect<void> =>
    Effect.suspend(() => {
      const asked = records.get(index)?.viewData?.asked
      const node = document.blocks[index]
      const declared = node === undefined ? undefined : viewDataOf(node.block)
      if (
        asked === undefined ||
        asked.ended ||
        // Redundant, as defence in depth: a block asks for a read only in a
        // trusted session (`readsViewData`), and losing trust drops its ask,
        // so this never holds. It keeps a read from starting untrusted if
        // that changes, and gives the runner below.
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
          // Only the token tells this ask from the one after it: a reset asks
          // again for the same read, the same key, and saves (`persist`)
          // before it starts that read, which interrupts this one. A read
          // that ends while that save runs gets here first, and is dropped
          // (viewDataToken.test.ts).
          if (blockRecord === undefined || blockRecord.viewData?.asked?.token !== asked.token)
            return
          // The session's bound: every other block's data, as it is, and this.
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
        // So the block's author can find why: in the log only, as it's a
        // fault in the block, redacted and one line (`shownReadFailure`).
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

  /** Whether `node` is a task the session renders the next files of, once a run of it ended. */
  const rendersOutput = (node: BlockNode): boolean =>
    trust._tag === "Trusted" &&
    Option.exists(
      slotAt.get(node.index)?.runnable ?? Option.none(),
      ({ node: task }) => task.block.renderOutput !== undefined,
    )

  /**
   * What the task at `node` would render its next files from now
   * (`NextFilesRequest`): none outside a trusted session, for a block with
   * configuration errors or that renders no output, before a run of it
   * ended, while one runs, while it is hidden, and while it can't start: a
   * block it waits for not done, a field it reads empty or invalid.
   */
  const nextFilesRequestOf = (node: BlockNode): NextFilesRequest | undefined => {
    const slot = slotAt.get(node.index)
    if (slot === undefined || !rendersOutput(node)) return undefined
    const task = Option.getOrUndefined(slot.runnable)?.node
    const run = runAt(node.index)
    const wrote = wroteAt(node.index)
    if (task === undefined || wrote === undefined || run?.state._tag === "Running") return undefined
    if (notReady(slot) !== undefined || hiddenAt(node.index)) return undefined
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

  /** Drops what the task at `index` keeps of its next files: its folder goes once the step ends. */
  const unkeep = (index: number) => {
    const held = records.get(index)?.nextFiles
    if (held?.kept === undefined) return
    unkept.push(held.kept.scope)
    held.kept = undefined
  }

  /**
   * Notes, in the caller's step, who changed what each task that renders
   * its output reads since its latest run started (`ReadsChanged`): `by`,
   * for each whose values or outputs it reads (`readsKey`) differ from what
   * it last saw, or no one. A task with no run has none to note against.
   */
  const noteReadsChanged = (by: Origin | undefined) =>
    inOnePass(() => {
      for (const node of document.blocks) {
        const blockRecord = records.get(node.index)
        if (blockRecord === undefined) continue
        const slot = slotAt.get(node.index)
        if (blockRecord.run === undefined || slot === undefined || !rendersOutput(node)) {
          blockRecord.readsChanged = undefined
          continue
        }
        const seen = readsKey(readsFor(slot))
        const had = blockRecord.readsChanged
        if (had?.seen === seen) continue
        blockRecord.readsChanged =
          had === undefined
            ? { seen, by: new Set() }
            : { seen, by: by === undefined ? had.by : new Set([...had.by, by]) }
      }
    })

  /**
   * The tasks whose next files render again, in the caller's step, as
   * `viewDataToRead` has it: each whose request (`nextFilesRequestOf`)
   * changed since it last asked, which shows `Rendering` until its render
   * ends, and each with a render running that it asks for no more. One
   * that asks for none shows none, and keeps none.
   */
  const nextFilesToRender = (): ReadonlyArray<number> =>
    inOnePass(() => {
      const asking = document.blocks.flatMap((node) => {
        const blockRecord = recordAt(node.index)
        const now = nextFilesRequestOf(node)
        if (now === undefined) {
          unkeep(node.index)
          blockRecord.nextFiles = undefined
          return []
        }
        if (now.key === blockRecord.nextFiles?.asked.key) return []
        unkeep(node.index)
        blockRecord.nextFiles = { asked: now, shown: { _tag: "Rendering" }, kept: undefined }
        return [node.index]
      })
      // As `viewDataToRead`: a closed FiberMap cannot be iterated.
      const idle = closing()
        ? []
        : Array.from(nextRenders, ([index]) => index).filter(
            (index) => records.get(index)?.nextFiles === undefined,
          )
      return [...asking, ...idle]
    })

  /**
   * Renders the next files the task at `index` asks for, when its turn
   * comes, as `readViewDataFor` does, into a folder of the session's own,
   * and reads them against its output folder: kept, and shown at a new
   * version, if the task still asks for them when the read ends, else
   * dropped with their folder. A newer request interrupts this one.
   */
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
              const folder = yield* Scope.provide(runner.makeRenderFolder(rendersFolder), held)
              const paths = yield* runner.resolve(asked.at, asked.named, asked.block.repository)
              const output = yield* outputOf(paths)
              yield* runner.renderOutput(asked.block, asked.props, asked.reads, folder)
              const owned = ownedIn(asked.written, output)
              const files = yield* runner.readNextFiles(folder, output, owned)
              return { folder, output, owned, read: files }
            }),
          )
          yield* update(() => {
            const now = records.get(index)?.nextFiles
            if (now?.asked.key !== asked.key) return
            if (Result.isFailure(read)) {
              now.shown = { _tag: "Failed", message: renderFailure(read.failure) }
              return
            }
            const version = newNextFilesVersion()
            now.kept = { key: asked.key, version, scope: held, ...read.success }
            now.shown = { _tag: "Rendered", version }
            taken = true
          })
        }).pipe(Effect.onExit(() => (taken ? Effect.void : Scope.close(held, Exit.void))))
        // Apart from this render's fiber, which the run's own step interrupts as it starts.
        const shown = records.get(index)?.nextFiles?.shown
        if (taken && shown?._tag === "Rendered")
          yield* Effect.forkIn(autoAccept(index, shown.version), scope)
      })
    })

  /**
   * Whether auto-accept writes the next files the task in `slot` shows at
   * `version` now (`autoAccept`): they are still shown at it; the session
   * is trusted; the block's latest run is done; a person changed what it
   * reads since that run started, and no agent did (`ReadsChanged`); it is
   * shown, ready, and nothing is asked of the person about it; and it asks
   * no question, which no one is there to answer.
   */
  const autoAccepts = (slot: Slot, version: NextFilesVersion): boolean => {
    const blockRecord = records.get(slot.index)
    const shown = blockRecord?.nextFiles?.shown
    const since = blockRecord?.readsChanged
    return (
      shown?._tag === "Rendered" &&
      shown.version === version &&
      trust._tag === "Trusted" &&
      runAt(slot.index)?.state._tag === "Done" &&
      since !== undefined &&
      since.by.has("person") &&
      !since.by.has("agent") &&
      requestOf(slot.id) === undefined &&
      Option.exists(slot.runnable, ({ node }) => node.block.question === undefined) &&
      !inOnePass(() => hiddenAt(slot.index)) &&
      !keptDone(slot, statusOf(slot)) &&
      (notReady(slot) ?? unsubmittedFor(slot, "person") ?? reviewFor(slot, "person")) === undefined
    )
  }

  /**
   * Auto-accept (`Settings.autoAccept`): once the task at `index` shows the
   * next files at `version` that a person's change to what it reads made,
   * a run that writes them as a person's Accept would, read again first
   * (`keptAgain`), but leaves each file a person changed since the block
   * wrote it (`NextFile.edited`): the next files show it still, for the
   * person to accept. While the settings say so and `autoAccepts` holds,
   * and only for next files that write or remove a file: opening, trusting
   * or reloading a session writes nothing, nor does an agent's change.
   */
  const autoAccept = (index: number, version: NextFilesVersion): Effect.Effect<void> =>
    lock.withPermit(
      Effect.gen(function* () {
        const slot = slotAt.get(index)
        if (closing() || slot === undefined || !autoAccepts(slot, version)) return
        if (!(yield* options.autoAccept)) return
        const again = yield* keptAgain(slot)
        if (again === undefined || !autoAccepts(slot, again.version)) return
        const held = new Set(again.read.edited)
        const writes = [...again.read.writes, ...again.read.removed].some((at) => !held.has(at))
        if (!writes || Option.isNone(slot.runnable)) return
        const kept = takeKept(index)
        if (kept === undefined) return
        // A run that never started never takes the render: its folder goes now.
        yield* start(
          slot,
          slot.runnable.value,
          undefined,
          undefined,
          { kept, holds: "edited" },
          "person",
        ).pipe(
          Effect.onExit((exit) =>
            Exit.isSuccess(exit) ? Effect.void : Scope.close(kept.scope, Exit.void),
          ),
        )
      }),
    )

  /**
   * Applies `change` and logs the events it emits; logs each form's and
   * credential block's outputs that moved; starts the lifecycle of each
   * credential block that nothing blocks now; then withdraws each approval
   * that no longer holds, and logs the outputs that moved again, a status
   * change for each block whose status moved, and that the session
   * finished, if it just did, all in one synchronous step. Then it opens the
   * started blocks' providers. `change` gets the step's time, which its
   * events are logged at.
   */
  const update = <A>(
    change: (emit: (event: EngineEvent) => void, at: DateTime.Utc) => A,
    by?: Origin,
  ): Effect.Effect<A> => Effect.map(updateLogged(change, by), ({ result }) => result)

  /**
   * As `update`, and gives with `change`'s result the last event the session
   * had logged at the end of that step (`sequence`). Events logged after
   * the step, before it returns, are not its. A step a person or an agent
   * asked for names them (`by`): a change it makes to what a task that
   * renders its output reads is theirs (`ReadsChanged`).
   */
  const updateLogged = <A>(
    change: (emit: (event: EngineEvent) => void, at: DateTime.Utc) => A,
    by?: Origin,
  ): Effect.Effect<{ readonly result: A; readonly sequence?: number }> =>
    Effect.clockWith((clock) =>
      Effect.sync(() => {
        const events: EngineEvent[] = []
        const emit = (event: EngineEvent) => {
          movedBy(event)
          events.push(event)
        }
        const at = DateTime.makeUnsafe(clock.currentTimeMillisUnsafe())
        const result = change(emit, at)
        // A block's props fill from the outputs published, so what `change`
        // made a form or credential block publish goes out before any block
        // that reads it starts, or starts over. Withdrawals a restart causes
        // go out below.
        events.push(...inOnePass(() => derivedOutputChanges()))
        const restarted = restarts(emit)
        const started = credentials.enter(startWith, emit)
        // Before the statuses below, which a role a run needs may change.
        const asked = credentials.syncRows(emit)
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
      // Each block started over starts again once its provider is closed. Apart
      // from this step, as a call that moved another block may have stopped it.
      Effect.tap(({ restarted }) =>
        Effect.forEach(
          restarted,
          ([block, close]) =>
            Effect.forkIn(
              Effect.andThen(
                close,
                update(() => {
                  startingOver.delete(block)
                }),
              ),
              scope,
            ),
          { discard: true },
        ),
      ),
      Effect.tap(({ started }) =>
        // `startable` holds only in a trusted session.
        started.length === 0 || trust._tag === "Untrusted"
          ? Effect.void
          : credentials.begin(started, trust.runner.openProvider),
      ),
      // Each target a Ready block lists a role for that has no answer yet is asked of its provider.
      Effect.tap(({ asked }) => credentials.check(asked)),
      // Each block's read of its view data starts over, interrupting the one
      // before: once the session's scope has closed, each comes interrupted.
      Effect.tap(({ reread }) =>
        Effect.sync(() => {
          for (const index of reread) startViewRead(index, readViewDataFor(index))
        }),
      ),
      // And each task's next files, as a view data's.
      Effect.tap(({ rerenderFiles }) =>
        Effect.sync(() => {
          for (const index of rerenderFiles) startNextRender(index, renderNextFilesFor(index))
        }),
      ),
      // The folders of the renders no task keeps go.
      Effect.tap(({ dropped }) =>
        Effect.forEach(dropped, (held) => Scope.close(held, Exit.void), { discard: true }),
      ),
      Effect.map(({ result, last }) => ({ result, ...last })),
    )

  /**
   * Where the block an `outputs` detection source names stands, by its
   * status: a source whose rerun was cancelled is read for the outputs it
   * kept (`Failed.kept`), as any block that reads them is.
   */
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
    environment: options.providerEnvironment,
    environmentNow: options.providerEnvironmentNow,
    secrets: options.secrets,
    store,
    network: options.network,
    rereadTrust: options.rereadTrust,
    resuming: resume?.credentials ?? new Map(),
    roles: (block) => {
      const target = slots.find((candidate) => candidate.id === block)
      const credential = target === undefined ? undefined : credentialSlotAt.get(target.index)
      return credential === undefined ? [] : rolesOfCredential(credential)
    },
  })

  const isCurrent = (run: Run) => runAt(run.slot.index) === run

  /**
   * The block whose run `run` is now: none once the block ran or was reset,
   * or a reload started it over or dropped it. A reload that keeps the
   * block moves the run to its new place, which `Run.slot` does not say.
   */
  const holderOf = (run: Run): Slot | undefined => {
    for (const [index, held] of records) if (held.run === run) return slotAt.get(index)
    return undefined
  }

  /**
   * Posts `notice` under the block, after the ones it holds: past
   * `LIMITS.maxNotices`, the oldest goes (`noticesWith`).
   */
  const postNotice = (slot: Slot, notice: Notice, emit: (event: EngineEvent) => void) => {
    const blockRecord = recordAt(slot.index)
    blockRecord.notices = noticesWith(blockRecord.notices ?? [], notice)
    emit({ _tag: "NoticesChanged", block: slot.id })
  }

  /** Takes the block's notices away, as its next run starts or a reset does. */
  const clearNotices = (slot: Slot, emit: (event: EngineEvent) => void) => {
    const blockRecord = recordAt(slot.index)
    if (blockRecord.notices === undefined) return
    blockRecord.notices = undefined
    emit({ _tag: "NoticesChanged", block: slot.id })
  }

  /**
   * Says that `run`'s PATH wasn't read again (`TaskBlock.freshPath`), as
   * it starts: in its log, and under its block while the block holds it.
   */
  const sayPathNotRead = (run: Run, why: PathNotRead) =>
    update((emit, at) => {
      if (run.state._tag !== "Running") return
      run.log.push([logLine(at, "stderr", `${why.message} The run used the PATH from before.`)])
      const holder = holderOf(run)
      if (holder !== undefined) postNotice(holder, pathNotReadNotice(why), emit)
    })

  /**
   * Asks `run`'s block whether what the run left is still there as it left
   * it (`TaskBlock.checkResumed`). One that is gone starts the block over,
   * as a reset does, and one that changed keeps the run; either way the
   * block's view says what the check found, unless the block ran, was
   * reset, or a reload started it over or dropped it since: the answer is
   * not about the run it has then. A check that fails says nothing, so the
   * run stays.
   */
  const checkRun = (run: Run, runner: Runner, env: RunEnv) =>
    Effect.gen(function* () {
      const { slot, state } = run
      if (state._tag !== "Done" || Option.isNone(slot.runnable)) return
      const { block, props } = slot.runnable.value.node
      const answer = yield* Effect.exit(
        runner.checkResumed(block, props, {
          env,
          repository: state.repository,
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

  /**
   * Checks each done run the session took back whose block checks one, once
   * the session is trusted (`Run.awaitsCheck`): each in a fiber of its own in the
   * session's scope, apart from the step that trusted it, so a slow check
   * holds up no other command, and closing the session stops it. Only a
   * run a block's record still holds is checked: one its block no longer
   * has (it ran or was reset, or a reload started it over or dropped it)
   * would have its answer thrown away.
   */
  const checkResumed = (runner: Runner): Effect.Effect<void> =>
    Effect.suspend(() => {
      // A set: a later block of a kept block's id holds the same run.
      const runsToCheck = new Set(
        Array.from(records.values()).flatMap(({ run }) => (run?.awaitsCheck === true ? [run] : [])),
      )
      if (runsToCheck.size === 0) return Effect.void
      for (const run of runsToCheck) run.awaitsCheck = false
      return Effect.flatMap(baseEnvironment, (base) => {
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

  /** Each form the task reads, from its value sources (`valueSourcesOf`), as its run would read it now. */
  const formsReadBy = (slot: Slot): ReadonlyArray<Form | undefined> =>
    valueSourcesOf(slot.node).map((index) => readFormAt(index))

  /** Each block the task takes env, outputs or its git credential from, in order, as its run would take it now. */
  const upstreamOf = (slot: Slot): ReadonlyArray<Upstream> => {
    const indices = new Set<number>()
    for (const block of slot.node.shared.envFrom ?? []) {
      const from = slots.find((candidate) => candidate.id === block)
      if (from !== undefined) indices.add(from.index)
    }
    for (const { index } of slot.readsOutputs) indices.add(index)
    for (const { target, blocker } of slot.waits)
      if (blocker.capability === "git-credential") indices.add(target)
    return Array.from(indices, (index) => ({
      credential: credentialSlotAt.has(index) ? credentials.stateOf(index) : undefined,
      form: readFormAt(index),
    }))
  }

  /**
   * Whether an approval still holds: its block is as it was asked about,
   * and would start now as it would have then. A task's: the same run, the
   * same values read, the same env and outputs from the blocks it takes
   * them from, and nothing keeping it from starting. A credential block's:
   * the same state, which took the action when it was asked, and for a
   * change of a Ready block's target no run that uses the login running
   * (`InUse`).
   */
  const holds = ({ slot, asked }: Pending): boolean => {
    switch (asked._tag) {
      case "run":
        return runHolds(slot, asked)
      case "act":
        return (
          credentials.stateOf(slot.index) === asked.state &&
          (!movesReadyTarget(asked.action, asked.state) || usersRunning(slot).length === 0)
        )
    }
  }

  /**
   * Whether a run asked for still holds: the same run, the same values
   * read, the same env and outputs from the blocks it takes them from, and
   * nothing keeping it from starting.
   */
  const runHolds = (slot: Slot, asked: RunAsked): boolean => {
    const reads = formsReadBy(slot)
    return (
      runAt(slot.index) === asked.run &&
      reads.every((form, i) => form === asked.reads[i]) &&
      upstreamOf(slot).every(
        (now, i) =>
          now.credential === asked.upstream[i]?.credential && now.form === asked.upstream[i]?.form,
      ) &&
      notReady(slot) === undefined &&
      !hiddenAt(slot.index)
    )
  }

  /** The run `slot`'s RunBlock asks for now, with what it is asked against. */
  const runAsked = (
    slot: Slot,
    runnable: Runnable,
    answer: Answer | undefined,
    nextFilesVersion: NextFilesVersion | undefined,
  ): RunAsked => ({
    _tag: "run",
    runnable,
    run: runAt(slot.index),
    reads: formsReadBy(slot),
    upstream: upstreamOf(slot),
    answer,
    nextFilesVersion,
  })

  /** Withdraws `held`, its block's `question`, in the caller's step. */
  const unasked = (held: Asking): EngineEvent => {
    settle(held)
    return { _tag: "QuestionChanged", block: held.slot.id }
  }

  /**
   * `QuestionChanged`, gone, for each block whose run, asking its
   * question, no longer holds: one a reload withdrew, or one that would
   * not start now (`runHolds`).
   */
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
      ...askingsAsked().flatMap((held) => (runHolds(held.slot, held.asked) ? [] : [unasked(held)])),
    ]
  }

  /** Withdraws the block's `question`, if it has one: whether it had. */
  const withdrawAsking = (slot: Slot): Effect.Effect<boolean> =>
    update((emit) => {
      const held = askingOf(slot.id)
      if (held !== undefined) emit(unasked(held))
      return held !== undefined
    })

  /** Withdraws the block's `question` if it is about `subject`: whether it was. */
  const withdrawAsked = (slot: Slot, subject: string): Effect.Effect<boolean> =>
    update((emit) => {
      const held = askingOf(slot.id)
      const asked = held?.question.subject === subject
      if (held !== undefined && asked) emit(unasked(held))
      return asked
    })

  /**
   * The question a run of `slot` meets now, if its block asks one
   * (`TaskBlock.question`): asked with the values the run reads and its
   * paths resolved as the run resolves them. None when it doesn't, or
   * when the paths don't resolve: the run then fails as it would have,
   * before it does anything. `unchecked` when the block doesn't answer in
   * `QUESTION_TIMEOUT`, as this holds the session's lock, or its check
   * dies, as a resumed run's check that dies says nothing (`checkRun`): a
   * run started with no answer looks again.
   */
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
          block.repository,
        ),
      )
      if (Option.isNone(resolved)) return Option.none<Met>()
      const asked = yield* Effect.exit(
        runner.ask(block, props, { values, paths: resolved.value, roots }),
      )
      if (Exit.isFailure(asked)) return "unchecked" as const
      if (Option.isNone(asked.value)) return Option.none<Met>()
      const offered = yield* choicesOf(asked.value.value, choices)
      // As every client gets it, so a reply names the subject a view shows.
      return Option.some<Met>({ question: shownQuestion(asked.value.value), choices: offered })
    }).pipe(
      Effect.timeoutOption(QUESTION_TIMEOUT),
      Effect.map(Option.getOrElse(() => "unchecked" as const)),
    )

  /**
   * Asks the person the block's `question` for its run (`asked`), which
   * `origin` asked for: the run starts nothing until they answer. The
   * window shows it as it is logged, so a question asked again is logged
   * again only when what it shows changed.
   */
  const askQuestion = (slot: Slot, { question, choices }: Met, origin: Origin, asked: RunAsked) =>
    update((emit): RunResult => {
      // One request waits for the person at a time: this one, in place of an approval.
      const blockRecord = recordAt(slot.index)
      const request = blockRecord.request
      let held: Extract<PersonRequest, { readonly _tag: "Asking" }> | undefined
      switch (request?._tag) {
        case "Approval":
          emit(withdrawn(request.pending))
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
        asking: { question: shown, slot, asked },
      }
      if (held === undefined || !sameQuestion(held.asking.question, shown))
        emit({ _tag: "QuestionChanged", block: slot.id, question: shown })
      return { _tag: "Asked", subject: question.subject }
    })

  /**
   * Whether `answer` holds for the block's run now: one its sender sent
   * ahead (`ahead: true`) always does; a reply answers the question the
   * block asks now, about its `subject`, which is the question the run
   * meets now (`met`). A stale reply, to a question about another subject
   * or one withdrawn (cancelled, reset, answered, or gone with a change),
   * never does anything nobody was asked about.
   */
  const answers = (slot: Slot, answer: Answer, met: Option.Option<Met>): boolean =>
    "ahead" in answer ||
    (askingOf(slot.id)?.question.subject === answer.subject &&
      Option.exists(met, ({ question }) => question.subject === answer.subject))

  /** Withdraws `held`, as the person denying it would, in the caller's step. */
  const withdrawn = (held: Pending): EngineEvent => {
    settle(held)
    return { _tag: "ApprovalResolved", approval: held.approval.approval, approved: false }
  }

  /** `ApprovalResolved`, denied, for each approval that no longer holds: one a reload withdrew, or one `holds` says. */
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
      ...dropped.map(withdrawn),
      ...approvalsAsked().flatMap((held) => (holds(held) ? [] : [withdrawn(held)])),
    ]
  }

  /**
   * `ApprovalResolved`, denied, for each run's approval asked against a
   * version of its block's next run, or next files, that is no longer the
   * one shown, once the step's shown views gave each next run its version
   * (`shownChanges`): the person approves only what a window draws at the
   * version the approval names.
   */
  const renewedApprovals = (): ReadonlyArray<EngineEvent> =>
    approvalsAsked().flatMap((held) =>
      held.approval.action !== "run" ||
      ((held.approval.nextRunVersion === undefined ||
        records.get(held.slot.index)?.nextRun?.version === held.approval.nextRunVersion) &&
        (held.approval.nextFilesVersion === undefined ||
          keptVersion(held.slot) === held.approval.nextFilesVersion))
        ? []
        : [withdrawn(held)],
    )

  /** Withdraws the block's approval, if it has one: whether it had. */
  const withdraw = (slot: Slot): Effect.Effect<boolean> =>
    update((emit) => {
      const held = approvalOf(slot.id)
      if (held !== undefined) emit(withdrawn(held))
      return held !== undefined
    })

  /**
   * Denies every approval the session holds, and withdraws each question
   * an agent's run asked, which the person's answer would approve, in the
   * caller's step.
   */
  const denyAll = (emit: (event: EngineEvent) => void) => {
    for (const held of approvalsAsked()) emit(withdrawn(held))
    for (const held of askingsAsked()) if (held.question.origin === "agent") emit(unasked(held))
  }

  /**
   * Asks the person to approve `asked` for the block: the approval it holds
   * for the same request, or a new one in place of any other.
   */
  const ask = (slot: Slot, action: Approval["action"], asked: Pending["asked"]) =>
    Effect.map(
      update((emit) => {
        const blockRecord = recordAt(slot.index)
        const request = blockRecord.request
        switch (request?._tag) {
          case "Approval": {
            const held = request.pending
            const same =
              held.asked._tag === "run"
                ? asked._tag === "run" && asked.answer?.choice === held.asked.answer?.choice
                : asked._tag === "act" && sameAction(held.asked.action, asked.action)
            if (same) return held.approval.approval
            emit(withdrawn(held))
            break
          }
          // One request waits for the person at a time: this one, in place of a question.
          case "Asking":
            emit(unasked(request.asking))
            break
          case undefined:
            break
          default:
            Function.absurd(request)
        }
        // A run's names the version of its block's next run it was asked against.
        const nextRunVersion =
          asked._tag === "run" ? records.get(slot.index)?.nextRun?.version : undefined
        const nextFilesVersion = asked._tag === "run" ? asked.nextFilesVersion : undefined
        // Only an agent's request is approved, and an agent's choice only the person gives is
        // Forbidden before this, so the choice says what it does.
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
          ...(asked._tag === "act" ? targetOf(asked.action, asked.state) : {}),
          ...(nextFilesVersion === undefined ? {} : { nextFilesVersion }),
        }
        blockRecord.request = {
          _tag: "Approval",
          order: nextRequestOrder++,
          pending: { approval, slot, asked },
        }
        emit({ _tag: "ApprovalRequested", approval })
        return approval.approval
      }),
      (approval) => ({ _tag: "AwaitingApproval", approval }) as const,
    )

  /**
   * Whether what `origin` sends waits for the person's approval: an agent's,
   * while the settings say so. The settings are read here, under the lock,
   * so an approval asked once agent access is off is refused instead: the
   * engine denies those asked before, as it turns off (`denyApprovals`).
   */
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

  /**
   * The outputs a block publishes: a done run's, or those a cancelled run
   * kept (`Failed.kept`); or a form's or credential block's as last
   * published.
   */
  const outputsPublished = (slot: Slot): ReadonlyMap<string, Held<string>> | undefined =>
    outputsOfRun(runAt(slot.index)) ?? records.get(slot.index)?.published

  /**
   * Whether the outputs the task in `slot` publishes are an earlier session's
   * run's, and it read state outside the session: a script task whose
   * resumed run, or the run a cancelled rerun of it kept, gave outputs
   * (`BlockView.fromEarlierRun`).
   */
  const earlierRunOf = (slot: Slot): boolean => {
    const run = runAt(slot.index)
    return (
      slot.readsOutsideState && run?.fromEarlierRun === true && (outputsOfRun(run)?.size ?? 0) > 0
    )
  }

  /** The outputs the task at `index` kept of its done run when a rerun was cancelled. */
  const keptAt = (index: number): ReadonlyMap<string, Held<string>> | undefined => {
    const state = runAt(index)?.state
    return state?._tag === "Failed" ? Option.getOrUndefined(state.kept) : undefined
  }

  /**
   * Logs the run's lines that have not gone out yet, in events of at most
   * `LIMITS.maxLogBatchChars`.
   */
  const flush = (run: Run, emit: (event: EngineEvent) => void) => {
    const start = Math.max(run.flushed, run.log.start())
    const lines = run.log.slice(start)
    run.flushed = run.log.end()
    if (!isCurrent(run)) return
    for (const [at, batch] of batches(lines, lineChars, LIMITS.maxLogBatchChars))
      emit({ _tag: "LogLines", block: run.slot.id, run: run.id, offset: start + at, lines: batch })
  }

  /**
   * Holds an output the block declares, sensitive if the block declares it
   * so or the script marked it; or notes in the log that it was dropped.
   */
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
        logLine(at, "stderr", `Output "${key}" was dropped: the block does not declare it.`),
      )
    else state.outputs.set(key, hold(decl.sensitive || marked, value))
  }

  /** What a run's script wrote to `$RUNBOOK_OUTPUT` and `$RUNBOOK_ENV`, held as its events are. */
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

  const record = (run: Run, runnable: Runnable, batch: ReadonlyArray<TaskEvent<string, unknown>>) =>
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
            state.branch = Option.some(event.branch)
            break
        }
      }
      run.log.push(lines)
      touched(run, files, emit)
    })

  /** Lists what a running run touched, up to the limit, and tells clients what it listed. */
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

  /** Records what a run copied from `$GENERATED_FILES`, and logs each link it did not copy. */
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

  /**
   * Ends a run: publishes its outputs if it ended well, or records why it
   * did not. A cancelled run keeps the outputs the block published as it
   * started (`Running.kept`), and publishes them again: the block is not
   * done, but the blocks that read its outputs still can. A clean success
   * of a task that finishes the session finishes it, if nothing has.
   */
  const finish = (run: Run, exit: Exit.Exit<void, TaskError>) =>
    update((emit, at) => {
      const state = run.state
      if (state._tag !== "Running") return
      flush(run, emit)
      if (Exit.isSuccess(exit)) {
        if (
          finishedBy === undefined &&
          !state.warned &&
          Option.exists(run.slot.runnable, ({ node }) => node.block.finishesSession === true)
        )
          finishedBy = { finished: { at, block: run.slot.id }, logged: false }
        run.state = {
          _tag: "Done",
          outcome: state.warned ? "warning" : "success",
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
      // The outputs it publishes are the change of whoever asked for it.
    }, run.origin)

  /**
   * The `envFrom` sources of a run, in the order written: a done task's
   * exports as its latest run left them, or a credential block's handle,
   * which its provider answers when the run reads it.
   */
  const envSourcesFor = (slot: Slot): Effect.Effect<ReadonlyArray<EnvSource>> =>
    Effect.forEach(slot.node.shared.envFrom ?? [], (block) => {
      const target = slots.find((candidate) => candidate.id === block)
      const credential = target === undefined ? undefined : credentialSlotAt.get(target.index)
      if (target !== undefined && credential !== undefined)
        return Effect.succeed(
          credentialSource(block, credential.block.envNames, credentials.handle(target.index), () =>
            credentials.roleEnv(target.index),
          ),
        )
      const state = target === undefined ? undefined : runAt(target.index)?.state
      // `notReady` waits for every source to be done; a credential's handle
      // checks that it still is when the run reads it.
      return state?._tag === "Done"
        ? Effect.succeed(taskSource(block, state.env))
        : bugInRunbooks(`the envFrom source ${block} was not done when a run started`)
    })

  /**
   * The git credential a run gets: from the credential block its
   * `git-credential` prop names, through that block's handle, as the block
   * maps the values its provider gives a run's environment
   * (`CredentialBlock.gitCredential`). None
   * when the task names no such block, or the values hold none. `notReady`
   * waits for the block to be done; the handle checks it still is.
   */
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

  /** A variable two of the block's `envFrom` sources set: the author may not know which wins. */
  const conflictWarning = (slot: Slot, { name, earlier, later }: EnvConflict) =>
    new ConfigWarning({
      code: "envConflict",
      message: `${name} is set by both ${earlier} and ${later} in envFrom. The run gets ${later}'s, the later one.`,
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

  /**
   * A process task's environment, with a warning for each variable two of
   * its sources set. For a block that asks (`TaskBlock.freshPath`), PATH is
   * read again first, so the base holds what the read found; a read that
   * fails is said under the block and in the run's log, and the run goes
   * on with the PATH it had. Any other task starts no process, so it gets
   * none.
   */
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
          const base = yield* baseEnvironment
          const { env, givenBy, conflicts } = yield* buildRunEnv({ base, sources, own, sensitive })
          if (conflicts.length > 0)
            yield* update((emit) => {
              for (const conflict of conflicts)
                emit({ _tag: "Warning", warning: conflictWarning(run.slot, conflict) })
            })
          return { env, envSources: givenBy }
        })
      : Effect.succeed<RunEnvBuilt>({ env: {}, envSources: new Map() })

  /**
   * The run itself: its environment built and its paths resolved inside
   * their roots, before anything is made or started; then, for a process
   * task, the files its script writes to; then its events recorded as they
   * come, its log flushed now and then. Its plan is read as `planIsRead`
   * says. Only a run whose events end well (exit 0 or 2) has its other
   * files read; then its end is recorded, and the folder holding the files
   * goes. A run that `fails` fails with it before any of that.
   */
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
      /** What the block's runs left in its output folder before this one (`Written`). */
      readonly written: Written | undefined
      /** The next files the run accepts, which it writes: else it renders now. */
      readonly accepts: Accepts | undefined
    },
  ) => {
    const flushEvery = Effect.forever(
      Effect.andThen(
        Effect.sleep(LOG_FLUSH_INTERVAL),
        updateRunning((emit) => flush(run, emit)),
      ),
    )
    const { block, props } = runnable.node
    // What the run holds, its files among them, is released when its events
    // and files are done with, before its end is recorded.
    return Effect.scopedWith((held) =>
      Effect.gen(function* () {
        if (fails !== undefined) return yield* fails
        yield* Effect.forkChild(flushEvery)
        const built = yield* runEnv(run, runnable, sources, reads, sensitive)
        // A task waits for the repository block it names, so its run gets the repository it made.
        const repositoryBlock = run.slot.waits.find(
          ({ blocker }) => blocker.capability === "repository",
        )?.blocker.block
        if (repositoryBlock !== undefined && Option.isNone(at.repository))
          return yield* new TaskFailed({
            message: `The block ${repositoryBlock}, which this block names as its repository, made no repository, so nothing of this block's ran.`,
          })
        const gitCredential = yield* gitCredentialFor(run.slot)
        const named = block.paths?.(props, reads.values) ?? {}
        const paths = yield* runner.resolve(at, named, block.repository)
        if (block.repository !== undefined && run.state._tag === "Running")
          run.state.repository = Option.fromUndefinedOr(paths[block.repository])
        const files = block.effects.includes("process")
          ? yield* Scope.provide(runner.makeRunFiles, held)
          : undefined
        const writing =
          block.renderOutput === undefined
            ? undefined
            : yield* renderedFor(block, props, reads, paths, rendering, held, runner)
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
        )
        const ran = yield* Effect.exit(
          Stream.runForEachArray(runner.start(block, props, input, held), (batch) =>
            record(run, runnable, batch),
          ).pipe(
            // What it owns once it wrote all it meant to: a run that failed or was stopped part
            // way leaves the block's as it was, so what it did write counts as edited.
            Effect.tap(() =>
              Effect.sync(() => {
                if (writing !== undefined) run.written = writing.written
              }),
            ),
          ),
        )
        // Once the script has exited, whatever its exit code, or its time limit
        // has stopped it, what it left in `$RUNBOOK_PLAN_DIR` is read.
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
          // What a copy that stopped part way copied is in the generated folder, so it is listed.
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

  /**
   * What a run of a task that renders its output writes
   * (`TaskInput.rendered`), and what its block owns in its output folder
   * once it wrote it all (`Written`). A run that accepts next files writes
   * them, but none `holds` leaves, which keep what the block owned of them.
   * Any other renders now, in a folder the run holds, read against the
   * output folder for the files it removes, and writes every file it
   * renders, as the block's first run does.
   */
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
  ): Effect.Effect<{ readonly rendered: RenderedOutput; readonly written: Written }, TaskError> =>
    Effect.gen(function* () {
      const { accepts } = rendering
      if (accepts !== undefined) {
        const { kept } = accepts
        const left = new Set(accepts.holds === "edited" ? kept.read.edited : [])
        const writes = (at: string) => !left.has(at)
        return {
          rendered: {
            folder: kept.folder,
            files: kept.read.writes.filter(writes),
            removed: kept.read.removed.filter(writes),
          },
          written: { output: kept.output, files: ownedAfter(kept.owned, kept.read, left) },
        }
      }
      const output = yield* outputOf(paths)
      const folder = yield* Scope.provide(runner.makeRenderFolder(rendersFolder), held)
      yield* runner.renderOutput(block, props, reads, folder)
      const owned = ownedIn(rendering.written, output)
      const read = yield* runner.readNextFiles(folder, output, owned)
      return {
        // Every file it gave, the same as there too, as a run with no next files shown always wrote.
        rendered: {
          folder,
          files: [...new Set([...read.rendered.keys(), ...read.writes])],
          removed: read.removed,
        },
        written: { output, files: ownedAfter(owned, read, new Set()) },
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

  /** A block that may hold values and be run: a form, or a task, which may have a form of its own. */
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

  /** Why a block holds no form to put a value in. */
  const noForm = (slot: Slot): string =>
    slot.node._tag === "Misconfigured"
      ? `The block's configuration has errors, so it holds no values: ${slot.node.errors.map((e) => e.message).join(" ")}`
      : "The block has no form."

  /**
   * Replaces the block's form, and logs its fields if a client would see
   * them change from what was last logged. The form it replaces is read
   * only when none was: a read asks for its renders (`renderOfValue`), and
   * a value no longer held needs none.
   */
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

  /**
   * Starts the task's run, which nothing refuses now, or nothing changes.
   * `answer` is the choice it was asked with of its question's; a run
   * that `fails` runs nothing of the block's. With `kept`, the render an
   * Update named, the run writes it, and its folder goes when the run
   * ends, or now if it doesn't start.
   */
  const start = (
    slot: Slot,
    runnable: Runnable,
    answer: string | undefined,
    fails: TaskFailed | undefined,
    accepts: Accepts | undefined,
    origin: Origin,
  ) =>
    Effect.gen(function* () {
      // `notReady` refuses an untrusted session's block, so this holds the runner.
      if (trust._tag === "Untrusted")
        return yield* bugInRunbooks("a block was ready in an untrusted session")
      const { runner } = trust
      const previous = runAt(slot.index)
      // What the block wrote before: its latest run's, or a reset's.
      const wrote = wroteAt(slot.index)
      const at: RunRoots = { roots, repository: repositoryFor(slot) }
      const reads = readsFor(slot)
      // The names in its `env` that read a sensitive value, as its next run shows them `Hidden`.
      const sensitive = sensitiveNames(slot.node.shared.env ?? {}, referenceReaderOf(slot))
      const sources = yield* envSourcesFor(slot)
      // The run starts, or nothing changes: a RunBlock cancelled here would
      // leave the block Running with nothing to run it. The run itself
      // stays interruptible, as every fork starts.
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
            // What the block owns until the run wrote it all.
            written: wrote?.written,
            origin,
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
            recordAt(slot.index).run = run
            // The run writes what it writes, which it now answers for.
            recordAt(slot.index).wrote = undefined
            // What it reads is as it runs it: a change since is one after it (`noteReadsChanged`).
            recordAt(slot.index).readsChanged = undefined
            clearNotices(slot, emit)
          })
          // Started at once, so a cancel that comes before the run's first step still ends it.
          yield* Effect.forkIn(
            task(run, runnable, runScope, at, reads, sensitive, sources, runner, answer, fails, {
              written: wrote?.written,
              accepts,
            }),
            runScope,
            {
              startImmediately: true,
            },
          )
          return { _tag: "Started", run: run.id } as const
        }),
      )
    })

  /** Submits a form, as its button does: it is done from now on while it stays valid. It has no run. */
  const submit = (slot: Slot, origin: Origin, nextRunVersion: NextRunVersion | undefined) =>
    Effect.gen(function* () {
      if (slot.node._tag === "Misconfigured")
        return { _tag: "Refused", reason: { _tag: "Misconfigured" } } as const
      // A form has no next run: a Submit that sends a version is refused.
      const reason =
        notReady(slot) ??
        unsubmittedFor(slot, origin) ??
        reviewFor(slot, origin) ??
        nextRunChanged(slot, nextRunVersion)
      if (reason !== undefined) return { _tag: "Refused", reason } as const
      // What the blocks that read it get as of a Submit is the change of whoever submitted it.
      yield* update(() => {
        const { form } = recordAt(slot.index)
        if (form !== undefined) form.submit = { state: "submitted", last: form.now }
      }, origin)
      return { _tag: "Submitted" } as const
    })

  /** A person's confirm leaves the form as it is: only an agent's review counts. */
  const confirmedBy = (slot: Slot, form: Form, origin: Origin): Form => {
    switch (origin) {
      case "agent":
        return confirm(form, formSourcesOf(slot.index))
      case "person":
        return form
    }
  }

  /**
   * Interrupts the block's run if it is running, and waits until it has
   * ended. A cancel and the session's close keep the outputs the block
   * published as the run started (`Running.kept`); a reset's stop
   * (`"drop"`) keeps none, so no follower sees them published again for
   * the moment before the reset withdraws them.
   */
  const stop = (slot: Slot, outputs: "keep" | "drop") => {
    const run = runAt(slot.index)
    if (run?.state._tag !== "Running") return Effect.succeed(false)
    if (outputs === "drop") run.state.kept = Option.none()
    return Effect.as(Scope.close(run.state.scope, Exit.void), true)
  }

  const actionsOf = (slot: Slot, status: BlockStatus | undefined): ReadonlyArray<BlockAction> => {
    const values: ReadonlyArray<BlockAction> =
      formNowAt(slot.index) !== undefined ? ["setValues", "confirmValues"] : []
    switch (slot.node.class) {
      case "display":
        return []
      case "credential":
        return credentialSlotAt.has(slot.index) && credentials.acts(slot.index)
          ? ["credential"]
          : []
      // "run" submits a form. A task's own form has no Submit, so nothing to run or undo.
      case "form":
        return slot.node.nestedIn === undefined
          ? [...runActionsOf(slot, status), ...values]
          : values
      // A run awaiting approval, or asking its question, is withdrawn as a run is stopped (`CancelBlock`).
      // A hidden task can't start (`Refusal`'s `Hidden`): it keeps cancel and reset.
      case "task":
        return [
          ...runActionsOf(slot, status).filter(
            (action) => action !== "run" || !hiddenAt(slot.index),
          ),
          ...(requestOf(slot.id) === undefined ? [] : (["cancel"] as const)),
          ...values,
        ]
    }
  }

  /**
   * Whether only the block's own fields hold its run (`BlockSummary.runNeedsInput`): `runActionsOf`
   * would offer `run` were they filled. A hidden task's counts, as no event says when it hides.
   */
  const runNeedsInput = (slot: Slot, status: BlockStatus | undefined): boolean => {
    if (notReady(slot)?._tag !== "NeedsInput") return false
    switch (slot.node.class) {
      case "display":
      case "credential":
        return false
      // A task's own form has no Submit.
      case "form":
        return slot.node.nestedIn === undefined
      case "task":
        return (
          status?._tag === "NeedsInput" ||
          ((status?._tag === "Done" || status?._tag === "Failed") && !keptDone(slot, status))
        )
    }
  }

  /** Whether `slot` passed and a run would do nothing more (`TaskBlock.staysDone`): it runs again once reset. */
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

  /**
   * The block's summary, by its class: a display block has no status; a
   * task may wait on a run's approval or a question, a credential block on
   * a sign-in's approval.
   */
  const summaryOf = (slot: Slot): BlockSummary => {
    const title = records.get(slot.index)?.shownLogged?.title ?? slot.node.shared.title
    const head = { block: slot.id, tag: slot.node.tag, ...(title === undefined ? {} : { title }) }
    // A form's or a task's own fields may hold its run; a display or credential block has none.
    const heldByFields = (status: BlockStatus) =>
      runNeedsInput(slot, status) ? { runNeedsInput: true as const } : {}
    const tail = (status: BlockStatus | undefined) => ({
      actions: actionsOf(slot, status),
      ...(mayHide(slot.node) && hiddenAt(slot.index) ? { hidden: true as const } : {}),
    })
    if (slot.node.class === "display") return { ...head, class: "display", ...tail(undefined) }
    const status = lifecycleStatusOf(slot)
    const approval = approvalOf(slot.id)?.approval
    switch (slot.node.class) {
      case "form":
        return { ...head, class: "form", status, ...heldByFields(status), ...tail(status) }
      case "task": {
        const asking = askingOf(slot.id)
        return {
          ...head,
          class: "task",
          status,
          ...(approval?.action === "run" ? { approval } : {}),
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
          ...(approval === undefined || approval.action === "run" ? {} : { approval }),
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

  /**
   * A task's or credential block's instruction, each text step with the tree
   * the window walks, but one that nests too deep, or is longer than
   * `MAX_BLOCK_MARKDOWN_CHARS`, which the window draws as its text. It gets
   * no services, so it is built in any trust state.
   */
  const instructionOf = (slot: Slot): Instruction | undefined => {
    const written = Option.isSome(slot.runnable)
      ? slot.runnable.value.node.block.instruction(slot.runnable.value.node.props, readsFor(slot), {
          viewDrawn: readsViewData(slot.node),
        })
      : credentialInstructionOf(slot)
    return written?.map((step) => {
      if (step.kind !== "text") return step
      const tree = blockMarkdownTree(step.markdown)
      return tree === undefined ? step : { ...step, tree }
    })
  }

  /**
   * A runnable task's own words for its run (`labelsOf`), for its decoded
   * props and the values of its own form now, but a sensitive field's, one
   * whose linked default read a sensitive value included (`heldValuesOf`):
   * none for any other block. Not a value it reads from another block's form:
   * that form's FieldsChanged doesn't re-read this block's view in the
   * window, so the words would go stale. Not a sensitive one: every client
   * is sent the words, before trust too.
   */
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
    return labelsOf(block, props, values)
  }

  /** The paths a block names, further ones too, as the parser named them: none when its props don't decode. */
  const pathsOf = (slot: Slot): ReadonlyArray<RunbookPath> => slot.node.files

  /**
   * Sets each block's `filesOnDisk` from the files the session holds and
   * what the watcher read, and logs `FilesOnDiskChanged` for each whose
   * changed: every block, or only those that name one of `read`.
   */
  const refreshOnDisk = (emit: (event: EngineEvent) => void, read?: ReadonlySet<RunbookPath>) => {
    const seen = new Set<BlockId>()
    for (const slot of slots) {
      // As `byId`: an id is the first block's that has it; a later one is a duplicateId error.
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
    // A block whose detection waits for a source's block shows no state: its status says what it waits for.
    const credential =
      credentialSlotAt.has(slot.index) && credentials.waitingFor(slot.index) === undefined
        ? credentials.stateOf(slot.index)
        : undefined
    const instruction = instructionOf(slot)
    const labels = labelsFor(slot)
    const sections = form === undefined ? [] : sectionsOf(form)
    // Outputs a cancelled rerun kept, of a block that has outputs to read.
    const keptOutputs =
      keptAt(slot.index) !== undefined &&
      Option.exists(slot.runnable, ({ outputs: declared }) => Object.keys(declared).length > 0)
    const summary = summaryOf(slot)
    const every = { ...lastLogged(), ...(shown === undefined ? {} : { filesOnDisk: shown }) }
    const read = viewData === undefined ? {} : { viewData: viewData.shown }
    const published = { outputs: outputs === undefined ? {} : outputsView(outputs) }
    const fields = {
      ...(form === undefined ? {} : { fields: fieldViews(form, formSourcesOf(slot.index)) }),
      ...(sections.length === 0 ? {} : { sections }),
    }
    const steps = instruction === undefined ? {} : { instruction }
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
        }
      case "task":
        return {
          ...summary,
          ...every,
          ...steps,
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
          // A run's findings are sent once it has ended (`BlockView.findings`).
          ...(run === undefined || run.state._tag === "Running" || run.findings === undefined
            ? {}
            : { findings: run.findings }),
          // As is its plan (`BlockView.plan`).
          ...(run === undefined || run.state._tag === "Running" || run.plan === undefined
            ? {}
            : { plan: run.plan }),
          ...read,
          ...(notices === undefined ? {} : { notices }),
        }
    }
  }

  /**
   * How many entries each store of per-block state holds
   * (`SessionWork.reloaded`): the records, and how many of them hold each
   * field (`records.<field>`; a field's renders once it has one); the
   * credential blocks' stores; what is saved of each block; the blocks
   * starting over; what the watcher last read at each path; and the
   * removed blocks whose saved states wait to be deleted.
   */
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

  /**
   * Takes `next` as the session's document, as `DocumentChanged` says. The
   * caller holds the lock. It runs to its end, so the session never holds
   * half of either document.
   *
   * A block whose `keepKeyOf` and file hashes are as they were keeps its
   * run or submit, its form, and its credential block's provider and login.
   * Every other block starts over: a done task's outputs are withdrawn, as
   * a reset withdraws them, and a form keeps the values of the fields it
   * still has, unreviewed, as a resumed session's form does. A block the
   * runbook no longer has goes, with what was saved of it. The blocks that
   * wait for one that starts over keep their own runs, and wait for it
   * again, as after a reset. Trust stays as it was, for the new hash, while
   * the session is open. What is saved keeps the hash the person trusted,
   * unless `by` is the person, choosing the new hash (`ReloadFiles`) over a
   * document they trusted or chose (`Trust`'s `chosen`).
   */
  const takeDocument = (
    next: ParsedRunbook,
    by: "watcher" | "person",
  ): Effect.Effect<ReloadResult> =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        // A file missing before and outside the folder now hashes the same, and reads differently.
        if (
          next.document.hash.combined === document.hash.combined &&
          sameFiles(next.files, heldFiles)
        )
          return { _tag: "Unchanged" } as const
        const [first, ...rest] = runningIds()
        if (first !== undefined) return { _tag: "Running", blocks: [first, ...rest] } as const
        const sizesBefore = storeSizes()

        const read = yield* readBlocks(next.document, next.texts, next.patterns)
        const nextSlots = slotsOf(read.document)
        const nextCredentialSlots = credentialSlotsOf(nextSlots)
        const nextFileHashes = fileHashesOf(read.document)
        // As `byId`: an id is the first block's that has it.
        const before = new Map([...slots].reverse().map((slot) => [slot.id, slot]))
        const still = new Set(nextSlots.map((slot) => slot.id))
        const removed = slots.filter((slot) => !still.has(slot.id)).map((slot) => slot.id)
        const kept = new Set(
          nextSlots.flatMap((slot) => {
            const was = before.get(slot.id)
            const key = keepKeyOf(slot.node)
            return was !== undefined &&
              key !== undefined &&
              key === keepKeyOf(was.node) &&
              sameRecord(fileHashes.get(slot.id) ?? {}, nextFileHashes.get(slot.id) ?? {})
              ? [slot.id]
              : []
          }),
        )
        const isKept = (block: BlockId) => kept.has(block)

        reloading = true
        const stopping = yield* update((emit) => {
          // What the old document's blocks published that no block keeps. A
          // form or credential block the document still has withdraws its
          // own as its status moves, as every update derives.
          for (const slot of slots) {
            if (isKept(slot.id)) continue
            const ran = outputsOfRun(runAt(slot.index)) !== undefined
            if (ran || (!still.has(slot.id) && records.get(slot.index)?.published !== undefined))
              emit({ _tag: "OutputsWithdrawn", block: slot.id })
          }
          const formsChanged: Slot[] = []
          const nextSlotAt = new Map(nextSlots.map((slot) => [slot.index, slot]))
          /** What the block in `slot` held before: its id's first block's record, if the document had it. */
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
          // A block with no id is not followed: it keeps the view data its
          // place had only when the block there before had no id either, and
          // it asks for the same read, which only the new document says (below).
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
          // The renders the old records kept go with them: the new document renders its own.
          for (const index of records.keys()) unkeep(index)
          records.clear()
          for (const [index, made] of nextRecords) records.set(index, made)
          // What blocks hold is saved again, against the new runbook and its
          // files. Trust is only when a person chose this hash over one they
          // trusted or chose: after the watcher reloads, the hash saved stays
          // the one the person trusted, until they trust the session again.
          saved = { trust: false, blocks: new Map() }
          for (const block of removed) removedSaved.add(block)
          if (trust._tag === "Trusted")
            trust = { ...trust, chosen: trust.chosen && by === "person" }
          const stopped = credentials.reload(nextCredentialSlots, kept)
          store.useBlocks(nextCredentialSlots.map((slot) => slot.id))
          document = read.document
          texts = next.texts
          fileBytes = next.fileBytes
          documentView = documentViewOf(read.document, read.props, next.texts)
          slots = nextSlots
          blockIndices = blockIndicesOf(read.document)
          enclosing = enclosingConditions(read.document)
          slotAt = nextSlotAt
          credentialSlotAt = new Map(nextCredentialSlots.map((slot) => [slot.index, slot]))
          fileHashes = nextFileHashes
          source = next.source
          heldFiles = next.files
          // The watcher stops watching a path no block names, so what it read there goes stale.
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
          // Each block with no id that asks for the read its place's had (`unnamed`).
          for (const node of document.blocks) {
            const was = node.id === undefined ? unnamed.get(node.index) : undefined
            const now = was === undefined ? undefined : viewDataAskOf(node)
            if (was === undefined || now?._tag !== "Ask" || now.key !== was.asked.key) continue
            const blockRecord = recordAt(node.index)
            blockRecord.viewData = { shown: was.shown, asked: was.asked }
            if (was.started !== undefined) blockRecord.viewDataStarted = was.started
          }
          return stopped
        })
        yield* stopping
        reloading = false
        // Starts each credential block that starts over and nothing blocks.
        yield* update(() => undefined)
        tally.reloaded({
          blocks: document.blocks.length,
          before: sizesBefore,
          stores: storeSizes(),
        })
        return { _tag: "Reloaded" } as const
      }),
    )

  /** The session's runbook text parsed with `files`: it parsed before, and only a text refuses a runbook. */
  const parseHeld = (
    text: string,
    files: ReadonlyMap<RunbookPath, FileFact>,
  ): Effect.Effect<ParsedRunbook> => {
    const next = startParse(text, registry, { file: document.file, appVersion }).finish(files)
    // Unreachable: only a runbook's own text refuses it (`refusesRunbook`), and
    // this text parsed before. A file a block names stops that block alone (`badFile`).
    return next._tag === "Parsed"
      ? Effect.succeed(next)
      : bugInRunbooks(
          `the runbook parsed, but not with the files the session holds or a block showed on disk (${next.errors[0].message})`,
        )
  }

  /** Reloads the runbook its watcher read, as `reload` says. The caller holds the lock. */
  const attempt = (read: RunbookRead, files: ReloadFilesFrom): Effect.Effect<RunbookReload> =>
    Effect.gen(function* () {
      reloadHold = read._tag === "Parsed" ? undefined : { _tag: "Refused", why: read }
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
            )
      const taken = yield* takeDocument(next, "watcher")
      if (taken._tag === "Running") reloadHold = { _tag: "Waiting", read, files }
      yield* update((emit) => refreshOnDisk(emit))
      return taken
    })

  /** Takes the reload held back for the blocks running, once none runs. */
  const letThrough = Effect.suspend(() =>
    reloadHold?._tag !== "Waiting" || runningIds().length > 0
      ? Effect.void
      : lock.withPermit(
          Effect.suspend(() =>
            closing() || reloadHold?._tag !== "Waiting"
              ? Effect.void
              : Effect.asVoid(attempt(reloadHold.read, reloadHold.files)),
          ),
        ),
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

    view: () => ({
      session: id,
      name: sessionName,
      path: document.file,
      ...(document.frontMatter.title === undefined ? {} : { title: document.frontMatter.title }),
      // Read in the same step as the statuses: a change logs its events as it makes them.
      ...lastLogged(),
      trust: trustState(),
      blocks: inOnePass(() => slots.map(summaryOf)),
      shown: Array.from(records.values())
        .flatMap(({ shownLogged }) => (shownLogged === undefined ? [] : [shownLogged]))
        .sort((a, b) => a.index - b.index),
      warnings: document.warnings,
      ...(resume === undefined ? {} : { resumed: resume.resumed }),
      ...(previousFinished === undefined ? {} : { previousFinished }),
      ...(heldShown === undefined ? {} : { reloadHeld: heldShown }),
      ...(unwatched === undefined ? {} : { unwatched }),
      ...(notSaved === undefined ? {} : { notSaved }),
      ...(finishedBy === undefined ? {} : { finished: finishedBy.finished }),
    }),

    documentView: () => documentView,

    trust: (hash, runner) =>
      update((emit): TrustResult => {
        const current = document.hash.combined
        if (hash !== current) return { _tag: "HashChanged", current }
        if (trust._tag === "Trusted") {
          // A session trusted through a watcher's reload is trusted for this hash by the person now.
          trust = { ...trust, chosen: true }
        } else {
          changeTrust(emit, () => {
            trust = { _tag: "Trusted", runner, chosen: true }
          })
        }
        return { _tag: "Trusted" }
      }).pipe(
        Effect.tap((result) => (result._tag === "Trusted" ? checkResumed(runner) : Effect.void)),
      ),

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
          // A sequence not logged yet would be waited for past the session's end.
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

    // Without the lock, as `getBlock`, so the read never waits behind a
    // locked operation, such as a stop's grace. It is consistent without
    // it: it reads the block's slot, `texts` and `documentView` in one
    // synchronous step when it runs, and a reload replaces all three
    // together in one synchronous step under its own lock, so the read
    // gives one document's hash and that document's files.
    getScriptFiles: (block) =>
      Effect.suspend(() => {
        const slot = slots.find((candidate) => candidate.id === block)
        if (slot === undefined) return Effect.fail(new UnknownBlock({ session: id, block }))
        // A task with no configuration errors runs scripts; no other block does.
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

    // Without the lock, as `getBlock`: it reads the machine and changes nothing of the session.
    lookup: (block, request) =>
      Effect.gen(function* () {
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
              // A fault in the block: its words stay in the log, which a person's screen is not,
              // and the token the block held is not in them.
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

    reload: (read, files) =>
      lock.withPermit(
        Effect.andThen(
          notClosing,
          Effect.suspend(() => {
            // Read after what the watcher read before them, so they are what is
            // on disk now. Not again when a reload held back is taken: what the
            // watcher read since is newer.
            if (read._tag === "Parsed")
              for (const [named, fact] of read.files)
                if (heldFiles.has(named)) disk.set(named, fact)
            return attempt(read, files)
          }),
        ),
      ),

    filesChanged: (facts) =>
      lock.withPermit(
        Effect.andThen(
          notClosing,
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
      ),

    unwatched: (message) =>
      lock.withPermit(
        Effect.andThen(
          notClosing,
          update((emit) => {
            unwatched = { message }
            emit({ _tag: "Unwatched", message })
          }),
        ),
      ),

    saveReview: (reviewed) =>
      Effect.suspend(() => {
        review = reviewed
        return persist
      }),

    reloadFiles: (block, hash) =>
      lock.withPermit(
        Effect.gen(function* () {
          yield* notClosing
          const slot = yield* byId(block)
          if (recordAt(slot.index).onDisk?.hash !== hash) return { _tag: "NotShown" } as const
          const files = new Map(heldFiles)
          for (const named of pathsOf(slot)) {
            const fact = disk.get(named)
            if (fact !== undefined) files.set(named, fact)
          }
          const taken = yield* takeDocument(yield* parseHeld(source, files), "person")
          // Unreachable: the block showed files that differ from the session's, and took them.
          return taken._tag === "Unchanged" ? ({ _tag: "NotShown" } as const) : taken
        }),
      ),

    // A render takes a moment: a run asked for while a form its block reads renders waits for it, `LIMITS.maxRenderWaitMillis` at most, not refused at once.
    // What refuses an agent whatever the session holds comes before the wait: agent access off,
    // and a choice only the person gives, looked for again in the block the lock then finds.
    // Without the lock, as `getBlock`: it reads what the session keeps in one synchronous step.
    getNextFiles: (block) =>
      Effect.suspend((): Effect.Effect<NextFiles, UnknownBlock | NoNextFiles> => {
        const slot = slots.find((candidate) => candidate.id === block)
        if (slot === undefined) return Effect.fail(new UnknownBlock({ session: id, block }))
        const held = records.get(slot.index)?.nextFiles
        const { kept, shown } = held ?? {}
        if (kept === undefined || shown?._tag !== "Rendered" || shown.version !== kept.version)
          return Effect.fail(new NoNextFiles({ block }))
        return Effect.succeed({
          version: kept.version,
          folder: kept.output,
          files: kept.read.files,
          total: kept.read.total,
          ...(kept.read.edited.length === 0 ? {} : { edited: kept.read.edited.length }),
        })
      }),

    runBlock: (block, origin, nextRunVersion, answer, nextFilesVersion) =>
      Effect.gen(function* () {
        yield* asksApproval(origin, "RunBlock")
        const forbidsChoice = (slot: Slot) =>
          origin === "agent" && answer !== undefined && personOnly(slot, answer.choice)
            ? Effect.fail(
                new Forbidden({ command: "RunBlock", origin, reason: "personOnlyChoice" }),
              )
            : Effect.void
        const named = yield* byId(block)
        yield* forbidsChoice(named)
        yield* rendersEnd(() => readsRendering(block))
        yield* recheckTenants(named)
        return yield* lock.withPermit(
          Effect.gen(function* () {
            yield* notClosing
            // Read again: the settings may have changed during the wait.
            const asks = yield* asksApproval(origin, "RunBlock")
            const slot = yield* formOrTaskSlot(block)
            yield* forbidsChoice(slot)
            // A form asks no question, so it takes no answer.
            if (slot.node.class === "form")
              return answer === undefined
                ? yield* submit(slot, origin, nextRunVersion)
                : ({ _tag: "Refused", reason: { _tag: "NotOffered", offered: [] } } as const)
            if (Option.isNone(slot.runnable))
              return { _tag: "Refused", reason: { _tag: "Misconfigured" } } as const
            const runnable = slot.runnable.value
            const offered = offeredBy(runnable)
            if (answer !== undefined && !offered.includes(answer.choice))
              return { _tag: "Refused", reason: { _tag: "NotOffered", offered } } as const
            if (answer !== undefined && "ahead" in answer && repliesOnly(slot, answer.choice))
              return { _tag: "Refused", reason: { _tag: "ReplyOnly" } } as const
            const previous = runAt(slot.index)
            if (previous?.state._tag === "Running")
              return { _tag: "Refused", reason: { _tag: "AlreadyRunning" } } as const
            if (inOnePass(() => hiddenAt(slot.index)))
              return { _tag: "Refused", reason: { _tag: "Hidden" } } as const
            if (keptDone(slot, statusOf(slot)))
              return { _tag: "Refused", reason: { _tag: "AlreadyDone" } } as const
            // The version last: another refusal says what to do first.
            const reason =
              notReady(slot) ??
              unsubmittedFor(slot, origin) ??
              reviewFor(slot, origin) ??
              nextRunChanged(slot, nextRunVersion)
            if (reason !== undefined) return { _tag: "Refused", reason } as const
            // As refusals, before the question: the person is never asked about a run that would not start.
            const files = yield* nextFilesFor(slot, origin, nextFilesVersion)
            if (files?._tag === "Changed")
              return { _tag: "Refused", reason: { _tag: "NextFilesChanged" } } as const
            // With no person to see them, an agent's Update writes over only what the block wrote.
            if (origin === "agent" && !asks && files !== undefined && overwritesEdit(files.kept))
              return { _tag: "Refused", reason: { _tag: "OutputChanged" } } as const
            const asked = runAsked(slot, runnable, answer, files?.kept.version)
            // `notReady` refuses an untrusted session's block, so this holds the runner.
            if (trust._tag === "Trusted") {
              const looked = yield* questionMet(slot, runnable, trust.runner)
              const met = looked === "unchecked" ? Option.none<Met>() : looked
              // The block's fault: never asked, and no answer taken for it, so nothing of it runs.
              // An agent's run still waits for the person's approval first, as any other does,
              // which says nothing of an answer.
              if (
                Option.isSome(met) &&
                met.value.question.subject.length > LIMITS.maxQuestionChars
              ) {
                const fails = subjectTooLong(met.value.question.subject.length)
                if (asks) return yield* ask(slot, "run", { ...asked, answer: undefined, fails })
                return yield* start(slot, runnable, undefined, fails, undefined, origin)
              }
              // A reply names a choice of the question the person was shown (`Question.choices`),
              // and of the one met now. One the question shown offered and the question met now
              // doesn't answers a question that changed: the block asks the one it meets. Any other
              // is not offered, a choice only the question met now offers among them: the person
              // never saw it.
              if (
                answer !== undefined &&
                !("ahead" in answer) &&
                Option.isSome(met) &&
                answers(slot, answer, met)
              ) {
                const shown = askingOf(slot.id)?.question.choices.map(({ key }) => key) ?? []
                if (!shown.includes(answer.choice))
                  return {
                    _tag: "Refused",
                    reason: { _tag: "NotOffered", offered: shown },
                  } as const
                if (!met.value.choices.some(({ key }) => key === answer.choice))
                  return yield* askQuestion(slot, met.value, origin, asked)
              }
              if (answer === undefined || !answers(slot, answer, met)) {
                if (Option.isSome(met)) return yield* askQuestion(slot, met.value, origin, asked)
                // A reply the block couldn't check: its question may hold still.
                if (answer !== undefined && looked === "unchecked")
                  return { _tag: "Refused", reason: { _tag: "QuestionUnchecked" } } as const
                // A stale reply, with no question met: it ran against what changed.
                if (answer !== undefined) {
                  yield* withdrawAsking(slot)
                  return { _tag: "Refused", reason: { _tag: "QuestionGone" } } as const
                }
              }
            }
            if (asks) return yield* ask(slot, "run", asked)
            const kept = files === undefined ? undefined : takeKept(slot.index)
            // A run that never started never takes the render: its folder goes now.
            return yield* start(
              slot,
              runnable,
              answer?.choice,
              files === undefined ? failedCheck(slot) : undefined,
              kept === undefined ? undefined : { kept, holds: "nothing" },
              origin,
            ).pipe(
              Effect.onExit((exit) =>
                kept === undefined || Exit.isSuccess(exit)
                  ? Effect.void
                  : Scope.close(kept.scope, Exit.void),
              ),
            )
          }),
        )
      }),

    // It answers once the renders of the fields it entered, and their readers', have ended, with the errors of what they came to.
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
              const entered = enter(held.now, values, origin, sources, parts)
              // Equal values or not: a next run that reads the form renews its version.
              movePlace(slot.index)
              changeForm(slot, held, entered.form, emit)
              return {
                errors: Object.fromEntries(fieldErrors(entered.form, sources)),
                rejected: entered.rejected,
                unreviewed: unreviewedOf(entered.form, sources),
              }
            }, origin)
            const form = formNowAt(slot.index)
            const set = [...Object.keys(values), ...Object.keys(parts)].filter(
              (name) => !(name in result.rejected),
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
            blockRecord.entered = next.size === 0 ? undefined : next
            // Equal values or not: its next run renews its version.
            movePlace(slot.index)
            return { rejected }
            // Only a person enters outputs (`EnterOutputs`).
          }, "person")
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
            changeForm(slot, held, confirmed, emit)
            return fieldViews(confirmed, formSourcesOf(slot.index))
          })
        }),
      ),

    cancelBlock: (block, subject) =>
      lock.withPermit(
        Effect.gen(function* () {
          yield* notClosing
          const slot = yield* taskSlot(block)
          // A question's own Cancel: that question only, never the run an answer to it started.
          if (subject !== undefined)
            return (yield* withdrawAsked(slot, subject)) ? "cancelled" : "notAsked"
          // A run awaiting approval, or asking its question, is not running, so neither meets a run.
          if (yield* withdraw(slot)) return "cancelled"
          if (yield* withdrawAsking(slot)) return "cancelled"
          return (yield* stop(slot, "keep")) ? "cancelled" : "notRunning"
        }),
      ),

    // A form keeps its values: only its submit is undone.
    resetBlock: (block) =>
      lock.withPermit(
        Effect.gen(function* () {
          yield* notClosing
          const slot = yield* formOrTaskSlot(block)
          yield* withdraw(slot)
          yield* withdrawAsking(slot)
          yield* stop(slot, "drop")
          yield* update((emit) => {
            const blockRecord = recordAt(slot.index)
            const { form, run } = blockRecord
            if (form !== undefined && form.submit.state !== "never")
              form.submit = { state: "reset", last: form.submit.last }
            clearNotices(slot, emit)
            // Its view data is read again, from nothing: a read under way is dropped when it ends.
            blockRecord.viewData = undefined
            if (run === undefined) return
            if (outputsOfRun(run) !== undefined) emit({ _tag: "OutputsWithdrawn", block: slot.id })
            // The run goes, not the files it wrote: they are still in the output folder, and the
            // block's next run goes by what it wrote and removes what it wrote, as an Update does.
            if (Option.exists(slot.runnable, ({ node }) => node.block.renderOutput !== undefined))
              blockRecord.wrote = wroteOf(run)
            blockRecord.run = undefined
          })
        }),
      ),

    waitForBlock: (block, timeoutMillis, logOffset, logLimit) =>
      Effect.gen(function* () {
        const slot = yield* byId(block)
        const settled = Effect.scoped(
          Effect.gen(function* () {
            const wake = yield* PubSub.subscribe(changed)
            while (
              statusOf(slot)?._tag === "Running" ||
              requestOf(slot.id) !== undefined ||
              records.get(slot.index)?.nextFiles?.shown._tag === "Rendering"
            )
              yield* PubSub.take(wake)
          }),
        )
        const outcome = yield* Effect.timeoutOption(settled, timeoutMillis)
        // The block as the session holds it now: a reload may have come since it stopped running.
        return {
          block: viewOf(yield* byId(block), logOffset, logLimit),
          timedOut: Option.isNone(outcome),
        }
      }),

    actOnCredential: (block, action, origin) =>
      lock.withPermit(
        Effect.gen(function* () {
          yield* notClosing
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
          if (trust._tag === "Untrusted") return { _tag: "NotAllowed", state: "Blocked" } as const
          const untaken = credentials.refusal(slot.index, action, origin)
          if (untaken !== undefined) return untaken
          // A Ready block's target is not changed under a run that uses its login.
          if (movesReadyTarget(action, credentials.stateOf(slot.index))) {
            const using = usersRunning(slot)
            if (Arr.isReadonlyArrayNonEmpty(using)) return { _tag: "InUse", by: using } as const
          }
          // Its request was made from a form's starting values the agent may not have seen.
          const unsubmitted =
            action._tag === "SignIn" || action._tag === "Confirm"
              ? unsubmittedFor(slot, origin)
              : undefined
          if (unsubmitted !== undefined) return { _tag: "Refused", reason: unsubmitted } as const
          const state = credentials.stateOf(slot.index)
          const approved = asks ? approvedAction(action, state) : undefined
          if (approved === undefined)
            return yield* credentials.act(slot.index, action, trust.runner.openProvider, origin)
          return yield* ask(slot, approved, { _tag: "act", action, state })
        }),
      ),

    // The tenants a run needs are asked about again before the lock: an agent's run the person approves
    // starts as it would if asked for now, and one a tenant now refuses is withdrawn (`holds`).
    resolveApproval: (approval, approve) =>
      Effect.andThen(
        Effect.suspend(() => {
          const held = approve
            ? approvalsAsked().find((candidate) => candidate.approval.approval === approval)
            : undefined
          return held?.asked._tag === "run" ? recheckTenants(held.slot) : Effect.void
        }),
        lock.withPermit(
          Effect.gen(function* () {
            yield* notClosing
            const held = approvalsAsked().find(
              (candidate) => candidate.approval.approval === approval,
            )
            if (held === undefined) return yield* new UnknownApproval({ approval })
            const { slot, asked } = held
            // An Update's output folder is read again, as a person's Update reads it.
            const files =
              approve && asked._tag === "run" && asked.nextFilesVersion !== undefined
                ? yield* nextFilesFor(slot, "person", asked.nextFilesVersion)
                : undefined
            // Changed since: withdrawn, as the step that showed the change withdraws it (`renewedApprovals`).
            if (files?._tag === "Changed") return yield* Effect.asVoid(withdraw(slot))
            // Answered and started in one go: an approval cancelled between would start nothing.
            yield* Effect.uninterruptible(
              Effect.gen(function* () {
                yield* update((emit) => {
                  settle(held)
                  emit({ _tag: "ApprovalResolved", approval, approved: approve })
                })
                if (!approve) return
                // The approval held, so the block starts now as it would have then (`holds`).
                switch (asked._tag) {
                  case "run": {
                    // It writes the next files the person approved, read again just now.
                    const kept = files === undefined ? undefined : takeKept(slot.index)
                    yield* start(
                      slot,
                      asked.runnable,
                      asked.answer?.choice,
                      asked.fails,
                      kept === undefined ? undefined : { kept, holds: "nothing" },
                      // Only an agent's run waits for approval (`asksApproval`): approved, it is still the agent's.
                      "agent",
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
                    // Only an agent's action waits for approval (`asksApproval`).
                    yield* credentials.act(
                      slot.index,
                      asked.action,
                      trust.runner.openProvider,
                      "agent",
                    )
                    return
                }
              }),
            )
          }),
        ),
      ),

    denyApprovals: lock.withPermit(update(denyAll)),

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

    // Once begun, a close ends: one cancelled halfway would leave the session
    // closing, with its `events` streams waiting for a `SessionClosed`.
    closing,
    close: lock.withPermit(
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (closing()) return
          // What agents asked for goes first: the person can no longer answer it.
          yield* update(denyAll)
          closeState = "closing"
          // Every running script is stopped at once, each with its grace. The
          // scope's finalizers run in turn, and each run's waits for its stop.
          // Each keeps what a cancel keeps, which the session's next resume has.
          yield* Effect.forEach(slots, (slot) => stop(slot, "keep"), {
            concurrency: "unbounded",
            discard: true,
          })
          yield* Scope.close(scope, Exit.void)
          yield* update((emit) => emit({ _tag: "SessionClosed" }))
          closeState = "closed"
          yield* saver.close(log.end()).pipe(Effect.catch(logStoreError))
        }),
      ),
    ),
  }

  // The first fields, resumed runs and statuses, so the log alone tells a
  // client every block's state.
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
  // Each change may end the last block running that a held reload waits
  // for. Subscribed now, so no change made before the loop first runs is missed.
  const wake = yield* Scope.provide(scope)(PubSub.subscribe(changed))
  yield* Effect.forkIn(Effect.forever(Effect.andThen(PubSub.take(wake), letThrough)), scope)
  if (options.watch !== undefined)
    yield* Effect.forkIn(
      options.watch(
        session,
        () => heldFiles,
        () => source,
      ),
      scope,
    )
  return session
})
