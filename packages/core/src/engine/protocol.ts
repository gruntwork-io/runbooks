/**
 * The engine protocol: every command a client sends, every event it
 * receives, and every error, defined once. Electron IPC, the in-process CLI
 * and MCP are transports for this one `RpcGroup`.
 *
 * - A command is decoded on arrival; a malformed one fails naming the field.
 * - Faults (an unknown session, a call the block's class does not take) are
 *   typed errors. Expected outcomes (a run refused because the block is
 *   blocked) are closed unions in the success channel.
 * - Who is calling, a person or an agent, comes from the transport through
 *   `CallerMiddleware`, never from the payload.
 * - Every event carries its session, and every block event its block id,
 *   but `ShownChanged`, which names its block by its place in the
 *   document: a display block may have no id.
 * - No secret leaves the engine: sensitive values are `Hidden`, and a
 *   secret a person types travels one way, in.
 * - Settings belong to no session. The engine holds the only copy; a
 *   client reads and watches them, and a person changes them, here.
 */
import { Context, Schema, Struct } from "effect"
import { Rpc, type RpcClient, type RpcClientError, RpcGroup, RpcMiddleware } from "effect/rpc"
import {
  BlockClass,
  BlockId,
  ChoiceEffect,
  LookupFailed,
  MachineEffect,
  MAX_CHOICE_KEY_CHARS,
  RunbookPath,
  ShowCondition,
  TaskLabels,
  TaskFold,
  TaskMessages,
} from "@runbooks/blocks-core/contract"
import {
  Browse,
  ElementTypes,
  FieldValue,
  IconName,
  LengthRule,
  PathKind,
  PlainRule,
  Section,
  Tabs,
} from "@runbooks/blocks-core/form"
import { Blocker, BlockStatus } from "@runbooks/blocks-core/status"
import { CredentialAction, CredentialState, MAX_ROW_NAME } from "../credential/lifecycle.ts"
import { ConfigError, ConfigWarning, Span } from "../document/configError.ts"
import {
  CliInstallError,
  MarkdownNotPreviewed,
  PickPathError,
  PreviewFailed,
  RemoteSourceError,
} from "../errors/index.ts"
import { ContentHash } from "../document/contentHash.ts"
import { envNameProblem } from "../document/envName.ts"
import { TreeNode } from "../document/tree.ts"
import { INVISIBLE_CHARACTER } from "../document/invisible.ts"
import { PlanSummary } from "../domain/plan/summary.ts"
import { RUN_ENV_LIMITS } from "./envLimits.ts"

/**
 * Why main opened no runbook from a URL (`OpenFromUrl`): the window, which
 * reaches the core through this module only, says its message.
 */
export { RemoteSourceError } from "../errors/index.ts"

/**
 * Why main installed no `runbooks` command (`InstallCli`): the window says
 * its message.
 */
export { CliInstallError } from "../errors/index.ts"

/** Why a person's text is not previewed (`PreviewMarkdown`): the window says its message. */
export { MarkdownNotPreviewed, PreviewFailed } from "../errors/index.ts"

/** The window's walk reads its allowlist from the core (`MarkdownPart`). */
export { MarkdownPart } from "../document/tree.ts"

/** A run's plan, as its view has it (`BlockView.plan`): the window draws it by these. */
export {
  hasChanges,
  PlanSummary,
  type PlanAction,
  type PlanAttributeChange,
  type PlanCounts,
  type PlanResourceChange,
  type PlanUnit,
} from "../domain/plan/summary.ts"

/**
 * A block's id, as a summary or view names it, and the status of a block
 * with a lifecycle (`BlockSummary.status`), which a window reads by name:
 * it reaches the block contract through this module only. The machine
 * effects too, whose order the trust prompt lists them in.
 */
export { BlockId, MachineEffect } from "@runbooks/blocks-core/contract"
export { BlockStatus, foldedFindings } from "@runbooks/blocks-core/status"
export { PathKind } from "@runbooks/blocks-core/form"

/**
 * The window makes the URL of a file in a runbook's assets/ folder with the
 * core's rule, the one a block checks a path it takes with, for a walked
 * image and for a block's view (`ViewProps.assetUrl`).
 */
export { assetUrl } from "../document/assetUrl.ts"

/**
 * The window says a block's show condition (`DocumentBlock.showWhen`) in
 * instruction mode with the core's words, as the test CLI does.
 */
export { describeShowCondition } from "../document/showCondition.ts"

/**
 * A field's label, from its name: the window draws it, and the engine's
 * messages about a field name it the same way.
 */
export { fieldLabel } from "./label.ts"

/**
 * A path's place in a folder, as the window shows it in the session's
 * working folder (`session/<label>`) and a form's Browse… enters a path
 * picked there: the core's rule, which a GitClone's summary labels its
 * clone with too.
 */
export { labelInside } from "../relative-path.ts"

/** The icons a task's picture, a sign-in method's tab and a field's tabs name, which the window maps to lucide's. */
export type { IconName } from "@runbooks/blocks-core/form"

/**
 * Whether a name may be a session's (`RenameSession`): the window checks
 * it as the person types, in the engine's words, and the engine again.
 */
export { SESSION_NAME_MAX_LENGTH, sessionNameProblem } from "../domain/sessions/names.ts"

/** The most a target typed at a level that takes one may be: the window's field takes no more. */
export { MAX_TYPED_TARGET } from "../credential/provider.ts"

/**
 * A provider's words cut to a page, as the engine keeps them in a
 * credential block's state: the window cuts what it draws the same way.
 */
export { providerWords } from "../credential/lifecycle.ts"

/**
 * A name of what a login lacks cut as the engine keeps it in a credential
 * block's state, and the most it keeps: the window cuts each name it
 * draws the same way.
 */
export { MAX_UNMET_NAME, signInFixes, unmetName, whyUnreached } from "../credential/lifecycle.ts"

/** Whether a sign-in method may be used: the engine offers it, and the window draws its button. */
export { canSignInWith } from "../credential/lifecycle.ts"

/**
 * The most targets a sign-in form lists at one level, and the most
 * buttons the window draws for the targets of a level it asks after.
 */
export { MAX_FORM_TARGETS } from "../credential/lifecycle.ts"

/**
 * The characters a window marks in a script it draws, by their code points,
 * and never draws: the rule a next run lists them with
 * (`NextRunScript.invisible`), so the window marks each one past the
 * list's `LIMITS.maxInvisibleCharacters` too, and window and engine count
 * alike. A character on its own: a text is read with `charactersIn` and
 * `holdsInvisibleCharacter`, which pass the joiners and tags of a
 * recommended emoji sequence.
 */
export {
  charactersIn,
  holdsInvisibleCharacter,
  INVISIBLE_CHARACTER,
} from "../document/invisible.ts"

/** What a window says after a problem's message when the parser found its likely fix: ` Did you mean "config"?`. */
export { didYouMean } from "../document/configError.ts"

/** How a mark names a code point, the window's and the engine's alike. */
export { codePointName } from "../document/invisible.ts"

/** One line of text, such as a path, with its invisible characters, tabs and line breaks written as marks: for a tooltip or a label. */
export { markedOneLine } from "../document/invisible.ts"

/** One line of text marked as `markedOneLine` marks it, cut to fit a limit: for a tooltip, which names what a runbook or a tool gave. */
export { markedOneLineWithin } from "../document/invisible.ts"
/** Where a configuration error or warning is, and a misconfigured block's error, as the window says them. */
export { blockErrorLine, place } from "../document/place.ts"

/** Text of several lines with its invisible characters written as marks, its tabs and line breaks kept: for a box of several lines' placeholder. */
export { markedInvisible } from "../document/invisible.ts"

/** The marks one text gets, written out or drawn, at most: past them the rest is cut, and the text says so. */
export { MAX_MARKS } from "../document/invisible.ts"

// ---------------------------------------------------------------------------
// Identifiers and limits
// ---------------------------------------------------------------------------

export const SessionId = Schema.NonEmptyString.pipe(Schema.brand("SessionId"))
export type SessionId = typeof SessionId.Type

export const RunId = Schema.NonEmptyString.pipe(Schema.brand("RunId"))
export type RunId = typeof RunId.Type

export const ApprovalId = Schema.NonEmptyString.pipe(Schema.brand("ApprovalId"))
export type ApprovalId = typeof ApprovalId.Type

/**
 * An absolute path. The engine reads a relative one against its own working
 * directory, which no client sees, and the runbook's folder is a root.
 */
export const AbsolutePath = Schema.NonEmptyString.check(
  Schema.isPattern(/^(?:\/|[A-Za-z]:[\\/]|\\\\)/, { expected: "an absolute path" }),
)

/**
 * An event's place in its session's log: from 0 in a new session, and on
 * past the session it resumes in a resumed one. A client resumes with the
 * last one it saw.
 */
export const Sequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const LIMITS = {
  /** Log lines a read returns when it does not say. */
  defaultLogLimit: 200,
  maxLogLimit: 5000,
  /**
   * The characters a log line holds. The engine cuts a longer line where it
   * enters the run's log: it keeps the line's start, and ends it saying how
   * many characters it cut, so a client shows a cut line as it shows any.
   */
  maxLogLineLength: 16_384,
  /** `WaitForBlock` waits at most this long in one call, inside MCP clients' tool timeouts. */
  maxWaitMillis: 120_000,
  defaultWaitMillis: 30_000,
  /** The files a block's view lists for its latest run. */
  maxRunFiles: 10_000,
  /**
   * The characters of what a task's latest run found (`BlockView.findings`),
   * as JSON. The engine keeps none over it, and says so in the run's log.
   */
  maxFindingsChars: 65_536,
  /**
   * The characters of a run's plan summary (`BlockView.plan`), as JSON.
   * Past it, the engine leaves out detail from the last unit back
   * (`fitPlan`). One unit of 1,000 resources of 25 attributes each comes to
   * 436,373 characters with the summary's own limits.
   */
  maxPlanChars: 1_048_576,
  /**
   * The notices a block's view holds at once (`BlockView.notices`), the
   * newest: past it, the oldest goes. The engine posts two kinds, a
   * resumed run's gone, as the session is trusted, and a run's PATH not
   * read again, as the run starts, after it clears the ones the block
   * held: so a block holds one at a time.
   */
  maxNotices: 4,
  /**
   * The characters of a notice's heading and of its message (`NoticeView`),
   * as of a question's texts (`maxQuestionChars`). The engine cuts a longer
   * one, with an ellipsis.
   */
  maxNoticeChars: 4_096,
  /**
   * The characters of each text of a block's question (`QuestionView`):
   * its subject, heading and message. The engine cuts a longer heading or
   * message. It never cuts a subject, which a reply names: a question
   * whose subject is longer is its block's fault, so the run that met it
   * runs nothing of the block's and fails, naming this limit, and no
   * answer is taken for it. 4,096 is Linux's longest path.
   */
  maxQuestionChars: 4_096,
  /** The characters of a choice's key (`ChoiceView.key`, `Answer.choice`): the block contract's own limit. */
  maxChoiceKeyChars: MAX_CHOICE_KEY_CHARS,
  /** The events a session keeps for `Events` to replay. Older ones are dropped. */
  keptEvents: 10_000,
  /**
   * The characters of the events a session keeps, as JSON: past it, as
   * past `keptEvents`, older ones are dropped. 128 full `LogLines` events
   * (`maxLogBatchChars`) fit, or `keptEvents` of about 840 characters (a
   * two-field form's `FieldsChanged` is about 600), so a session holds about
   * 8 million characters of events, not 650 million. The newest is always
   * kept, whatever its size.
   */
  keptEventChars: 8_388_608,
  /**
   * The characters of one `LogLines` event's lines, as JSON: a flush with
   * more goes out as several events, in order. A line is at most
   * `maxLogLineLength`, so each event holds at least one.
   */
  maxLogBatchChars: 65_536,
  /** The events a `ReadEvents` page holds when it does not say, and at most; and an `Events` chunk at most. */
  defaultEventPage: 100,
  maxEventPage: 1_000,
  /**
   * The characters of a `ReadEvents` page's events, as JSON. A page holds
   * the events that fit, and always the first, whose own size its schema
   * bounds.
   */
  maxEventPageChars: 262_144,
  /**
   * The values one `SetValues` enters, and the characters of all of them as
   * JSON: a window's message holds no more (`MAX_PAGE_MESSAGE`), and an
   * agent's is refused past it, naming the limit. `maxValues` is also the
   * most parts one value's template may hold (`FieldView.parts`): a typed
   * value with more is refused, naming it, and a default with more is a
   * configuration error. `maxValuesChars` is also the most all a form's
   * entered values and parts come to together, as JSON, as a saved session
   * keeps them: a `SetValues` past it enters none of what it sent, and
   * each field it named is rejected: with the limit, or its own reason.
   * It bounds the outputs one `EnterOutputs` sends too, and all the values
   * a task holds entered in place of outputs, as JSON, as a saved session
   * keeps them (`SavedEntered`): an `EnterOutputs` past it enters none of
   * what it sent, each rejected `tooLarge`.
   */
  maxValues: 256,
  maxValuesChars: 1_048_576,
  /**
   * The characters a block's `filesOnDisk` holds: each file's path and
   * reason, and each line's text and its line ending, so a diff of empty
   * lines or of files with no lines is bounded too. The engine leaves out
   * every line and file past it, and says it did.
   */
  maxDiffChars: 65_536,
  /**
   * The characters a script file `GetScriptFiles` gives may hold: a script
   * file's bytes (`RUNBOOK_FILE_LIMITS.fileBytes`), which decode to no more
   * characters than that. The engine refuses a file over that when the
   * runbook opens, as a configuration error, and never cuts one.
   */
  maxScriptChars: 1_048_576,
  /**
   * The characters of a block's view data as JSON (`ViewDataView`'s
   * `Read`), as `JSON.stringify` writes it: the bound is on those, not on
   * the text the data holds. JSON writes a quote, a backslash, a line
   * break or a tab as two characters, and any other control character as
   * six, so a block's 256 KB text fits only while its escapes and the rest
   * of its data do too. The engine keeps none over it (`TooLarge`).
   */
  maxViewDataChars: 524_288,
  /**
   * The characters of every block's view data in a session together, each
   * `Read` as JSON as `maxViewDataChars` counts it, in UTF-16 code units as
   * a string's length counts them, not bytes: sixteen blocks at their most.
   * A read whose data would take the session past it is not kept
   * (`SessionFull`), and its block's earlier data goes; no other block's
   * is dropped for it.
   */
  maxSessionViewDataChars: 8_388_608,
  /**
   * How long one read of a block's view data may take, from its start to
   * its result: one that takes longer is stopped (`TookTooLong`). A block
   * bounds its own work tighter where it can.
   */
  viewDataTimeLimitMillis: 10_000,
  /** The least time between the starts of two reads of one block's view data: four a second at most. */
  viewDataEveryMillis: 250,
  /**
   * The characters of a lookup's request (`Lookup`), as `JSON.stringify`
   * writes it: a person's choice of an owner, a repository or a search is
   * a few hundred at most.
   */
  maxLookupRequestChars: 4_096,
  /**
   * The characters of a lookup's reply as JSON, counted as
   * `maxViewDataChars` counts: one longer is not sent (`LookupRefused`,
   * `tooLarge`). 500 repositories listed with their URLs are about 100,000.
   */
  maxLookupReplyChars: 524_288,
  /**
   * How long one lookup may take, from its start to its reply: a call
   * still going is interrupted, which cancels its requests to a host
   * (`LookupRefused`, `tookTooLong`). A host's list of 100 pages, the
   * most the forge clients read, takes about a minute at its slowest.
   */
  lookupTimeLimitMillis: 60_000,
  /**
   * How many lookups one session answers at once: the window asks for an
   * owner's repositories and a repository's refs together, and again as a
   * person types a search, but never more than a few. One past it is
   * refused (`LookupRefused`, `busy`).
   */
  maxLookupsInFlight: 4,
  /**
   * The characters of text a preview takes (`PreviewMarkdown`), in UTF-16
   * code units as a string's length counts them: GitHub's limit on a pull
   * request's body. A longer text is not sent, and its window says it is
   * not previewed. A tree of more than 24 times as many characters as JSON
   * is not drawn either (`MarkdownRefusal`, `tooLarge`).
   */
  maxPreviewMarkdownChars: 65_536,
  /**
   * How long one render of a template that a block shows may take, a file
   * it shows rendered or a field's value: one that takes longer is stopped.
   */
  previewTimeLimitMillis: 2_000,
  /**
   * The most a SetValues or a RunBlock waits for the renders of the
   * fields it needs (`SetValuesResult.rendering`): twice
   * `previewTimeLimitMillis`, a field's time between two moves and one
   * render already running at the move. Renders another call starts
   * meanwhile hold it no longer.
   */
  maxRenderWaitMillis: 4_000,
  /**
   * The invisible characters a script of a task's next run lists
   * (`NextRunScript.invisible`): the first in the script. `invisibleCut`
   * counts the rest.
   */
  maxInvisibleCharacters: 100,
  /**
   * The scripts a task's next run lists (`NextRun.scripts`). Today's blocks
   * give one; four, each listing `maxInvisibleCharacters`, take under a
   * third of `maxNextRunChars`. A block whose props give more is a
   * configuration error when the runbook opens.
   */
  maxNextRunScripts: 4,
  /**
   * The variables a next run's `env` lists, and the parts one variable's
   * value is written in (`EnvVariable.parts`). No limit counted either
   * before; both take `maxValues`'s number, the values one `SetValues`
   * enters. A block whose `env` holds more is a configuration error when
   * the runbook opens.
   */
  maxNextRunEnv: 256,
  maxEnvParts: 256,
  /**
   * The characters of a task's next run as JSON (`NextRun`), as a
   * `LogLines` event's (`maxLogBatchChars`): a quarter of a `ReadEvents`
   * page, and 128 of them fit what a session keeps (`keptEventChars`), as
   * 128 full `LogLines` do. The rest of a `ShownView` has no cap of its
   * own (its `values` may hold four pages, `maxValuesChars`), so the next
   * run alone is bounded to a quarter page. A run's environment
   * may hold far more (`RUN_ENV_LIMITS.totalBytes`, near a MiB), so the
   * view leaves out what passes it: in the order written, each value from
   * the first that would take the next run past it is `Skipped`, and the
   * run still gets it. A block whose next run passes it with every value
   * `Skipped` is a configuration error when the runbook opens.
   */
  maxNextRunChars: 65_536,
  /**
   * The files `GetGeneratedFiles` lists: the first the engine finds in the
   * generated folder, as today's Files panel lists its first 500.
   */
  maxGeneratedFiles: 500,
  /** The bytes of a generated file whose text `GetGeneratedFiles` gives, as today's 512 KB. */
  maxGeneratedFileBytes: 524_288,
  /**
   * The characters of text one `GetGeneratedFiles` gives, all its files
   * together: eight files at their largest. Each file after the texts reach
   * it comes without its text (`GeneratedContent`'s `Skipped`).
   */
  maxGeneratedChars: 4_194_304,
  /**
   * The changed files `GetRepositoryChanges` lists, in path order, as
   * today's Files panel lists at most 500.
   */
  maxRepositoryChanges: 500,
  /**
   * The bytes of a changed file, the committed version or the one on disk,
   * whose lines `GetRepositoryChanges` diffs: as a generated file's.
   */
  maxRepositoryFileBytes: 524_288,
  /**
   * The characters of diff lines one `GetRepositoryChanges` gives, every
   * file's together, as `maxGeneratedChars`. Each file after the lines reach
   * it comes without them (`RepositoryDiff`'s `Skipped`).
   */
  maxRepositoryDiffChars: 4_194_304,
  /**
   * The entries of one folder `GetRepositoryFolder` lists, in name order:
   * today's panel loaded a folder of more than 500 entries only when it
   * was opened.
   */
  maxRepositoryEntries: 1000,
  /**
   * The files the engine takes from a render of a task's output
   * (`TaskBlock.renderOutput` in the block contract), as many as a run's
   * view lists (`maxRunFiles`): a render that gives more fails, its run
   * and its diff, naming the limit.
   */
  maxRenderedFiles: 10_000,
  /**
   * The bytes of all the files a render of a task's output gives
   * (`TaskBlock.renderOutput`), 64 MiB: eight times the most a template's
   * folder may hold (`RUNBOOK_FILE_LIMITS.folderBytes`). A render that
   * gives more is stopped, and fails its run and its diff, naming this
   * limit and the size it reached, so a template that repeats its text
   * fills neither the render's folder nor the output's.
   */
  maxRenderedBytes: 67_108_864,
  /**
   * The resident memory of the CLI that renders a task's output
   * (`TaskBlock.renderOutput`), 1 GiB: the boilerplate CLI holds a file
   * whole while it renders it, 4.5 to 6.4 times its size by how the
   * template builds it. One file of 61 MiB took 277 to 391 MiB over eight
   * template shapes, three to five runs each, and the same text in eight
   * files 76 to 157 MiB, so a render within `maxRenderedBytes` takes about
   * 410 MiB at most, 2.5 times under this. A render that passes
   * it is stopped, and fails its run and its diff, naming this limit and
   * what to change: a template that repeats its text takes 3.7 GB in under
   * a second, before the render's folder is measured (`maxRenderedBytes`)
   * or its time is up (`previewTimeLimitMillis`). Not on Windows, where the
   * spawner reads no process's memory.
   */
  maxRenderMemoryBytes: 1_073_741_824,
  /**
   * The changed files a task's next files list (`NextFiles.files`), in path
   * order, as the Files panel lists a repository's first 500.
   */
  maxNextFiles: 500,
  /**
   * The bytes of a file, the one on disk or the one a render gives, whose
   * lines a task's next files diff: as a generated file's.
   */
  maxNextFileBytes: 524_288,
  /**
   * The lines of one file's diff `GetNextFiles` gives (`NextFileDiff`'s
   * `Lines`): the file's first; `more` counts the rest. A diff lists every
   * line of the file, so a file of empty lines would otherwise give as many
   * lines as `maxNextFileBytes` has bytes. A line is about 30 bytes of JSON
   * and a row of the window's table, so the first 5,000 are a page a person
   * reads.
   */
  maxNextFileLines: 5_000,
  /**
   * The lines of diffs one `GetNextFiles` gives, every file's together,
   * 20,000: about a megabyte of JSON for lines of a typical length. Each
   * file after the lines reach it comes without them (`NextFileDiff`'s
   * `Skipped`), as for `maxNextFilesChars`.
   */
  maxNextFilesLines: 20_000,
  /**
   * The characters of diff lines one `GetNextFiles` gives, every file's
   * together, 1 MiB: each line's text and its ending, so the text a reply
   * holds is bounded as its lines are. Each file after the lines reach it
   * comes without them (`NextFileDiff`'s `Skipped`).
   */
  maxNextFilesChars: 1_048_576,
  /** The saved sessions `ListSavedSessions` gives at most: those used last. */
  maxSavedSessions: 200,
  /**
   * The characters of the folder a launch came from (`LaunchRunbook`'s
   * `launchedFrom`), which the session saves: Linux's longest path, as a
   * settings file's path is bounded. Main sends none for a longer one.
   */
  maxLaunchFolderLength: 4096,
  /**
   * The characters of the remote source `OpenFromUrl` opens: a link or a
   * go-getter source, as long as a launch folder may be.
   */
  maxRemoteSourceLength: 4096,
  /**
   * The files a session's trust names as changed since the person chose to
   * trust its runbook until it changed (`TrustChanges`): the first, in the
   * order it lists them. It counts the rest.
   */
  maxTrustChanges: 20,
  /**
   * A path a session's trust names as changed (`TrustChange.path`), once
   * marked: the engine cuts a longer one to fit, with an ellipsis.
   */
  maxTrustChangePathChars: 1_024,
  /**
   * The characters of a path picked in the OS's dialog (`PickPath`), and of
   * the folder it starts in: Linux's longest path, as a launch folder's.
   * Main answers `PickPathError` for a longer one, naming this limit.
   */
  maxPickedPathLength: 4096,
} as const

/**
 * Which next run of a task a client showed (`NextRun.version`), which a
 * person's Run sends back (`RunBlock`'s `nextRunVersion`). A client
 * compares it for equality and sends it, and reads nothing from it.
 *
 * - The engine draws each version from 128 random bits
 *   (`crypto.getRandomValues`), written as 32 lowercase hex digits. So no
 *   version comes twice, short of a 128-bit chance, after a value goes back
 *   to what it was or after a restart too, with no state kept: it is no
 *   hash and no counter.
 * - It renews whenever what a run would run may have changed: the script
 *   the session holds (a reload, `ReloadFiles`), or a source a value of
 *   its `env` reads. Every `SetValues` that touches a field the block
 *   reads renews it, and so does every output published or withdrawn by a
 *   block it reads, whether the value changed or not. An engine that kept
 *   the version for an equal value would tell an agent that set a guess
 *   into a sensitive field whether the guess was the value.
 * - What it tells: when, and how many times, something the next run reads
 *   changed. A sensitive field a person types in renews it at each
 *   keystroke the window sends, so a client that reads events learns how
 *   many changes there were and when, which for a value typed key by key
 *   is about its length and the rhythm of its typing. It tells nothing of
 *   what the value holds.
 */
export const NextRunVersion = Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/)).pipe(
  Schema.brand("NextRunVersion"),
)
export type NextRunVersion = typeof NextRunVersion.Type

/**
 * Which of a task's next files a client showed (`NextFiles.version`), which
 * a person's Update sends back (`RunBlock`'s `nextFilesVersion`). Drawn as
 * a next run's version is (`NextRunVersion`), from 128 random bits, once
 * for each render and each read of its output folder that differs from the
 * one before: so it tells when the engine rendered or read again, never
 * what a file holds.
 */
export const NextFilesVersion = Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/)).pipe(
  Schema.brand("NextFilesVersion"),
)
export type NextFilesVersion = typeof NextFilesVersion.Type

const LogLimit = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(LIMITS.maxLogLimit),
)
const LogOffset = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

// ---------------------------------------------------------------------------
// Who is calling
// ---------------------------------------------------------------------------

/**
 * The window and the CLI are a person; MCP is an agent. An agent cannot
 * trust a session or answer an approval, and the engine asks the person to
 * approve an agent's run when the setting says so.
 */
export const Origin = Schema.Literals(["person", "agent"])
export type Origin = typeof Origin.Type

export class Caller extends Context.Service<Caller, { readonly origin: Origin }>()(
  "@runbooks/core/engine/Caller",
) {}

/** Each transport's server provides `Caller` from what it knows of the connection. */
export class CallerMiddleware extends RpcMiddleware.Service<
  CallerMiddleware,
  { provides: Caller }
>()("@runbooks/core/engine/CallerMiddleware") {}

// ---------------------------------------------------------------------------
// Views: what a client is shown
// ---------------------------------------------------------------------------

/** A value a client may or may not see. A sensitive one is `Hidden`. */
const Visible = <S extends Schema.Top>(value: S) =>
  Schema.Union([Schema.TaggedStruct("Shown", { value }), Schema.TaggedStruct("Hidden", {})])

export const OutputView = Visible(Schema.String).annotate({ identifier: "OutputView" })
export type OutputView = typeof OutputView.Type

/**
 * Where a part of a field's template is (`ValuePart`): what it comes to
 * now, or the value entered in its place.
 *
 * - `Ready`: what it comes to, as its readers get it: `Hidden` when it
 *   reads a sensitive value.
 * - `Waiting`: it reads output `key` of `block`, which has not run. A
 *   part that reads outputs of more blocks, a function's, names the
 *   first in the order written, and the next once that one runs: a chip
 *   links to one block, and the field's `unresolved` names each.
 * - `Rendering`: the boilerplate renderer has not answered yet.
 * - `Failed`: it never can as things stand (the field's `error` says why).
 * - `Entered`: a person or agent entered `value` in its place, which it,
 *   and each part of the field with its `key`, stands for until the part's
 *   reset (`SetValues.parts`), or a value for the whole field, takes it
 *   out. `Hidden`, and a secret to the field's readers, while the part
 *   may read a secret (`ValuePart`'s `sensitive`): it stands for one.
 */
export const PartState = Schema.Union([
  Schema.TaggedStruct("Ready", { value: Visible(Schema.String) }),
  Schema.TaggedStruct("Waiting", { block: BlockId, key: Schema.String }),
  Schema.TaggedStruct("Rendering", {}),
  Schema.TaggedStruct("Failed", {}),
  Schema.TaggedStruct("Entered", { value: Visible(Schema.String) }),
])
export type PartState = typeof PartState.Type

/**
 * One piece of a field's template, in order: text as it renders (trim
 * markers applied, comments gone, constants as their text), or a part,
 * which a window draws as a chip: a reference to a field or an output, or
 * the whole string when it calls a function or holds a conditional, a
 * loop or a variable, as today's app splits it.
 */
export const ValuePart = Schema.Union([
  Schema.TaggedStruct("Text", { text: Schema.String }),
  Schema.TaggedStruct("Part", {
    /**
     * What a value entered in its place is kept under, as `SetValues.parts`
     * names it: `inputs.<Name>` (and the keys after it) for a field,
     * `outputs.<block>.<key>` for an output, `=<the string as written>` for
     * a whole string. Parts that read the same share it, so a value
     * entered for one stands for each, as today's chips do.
     */
    key: Schema.String,
    /**
     * What the part is: the label of the field it reads, and the keys after
     * it (`Tags.env`); the output it reads, `<block>.<key>`; or, for a
     * function or a whole template with a condition, a loop or a variable,
     * "Based on" the fields it uses, or "Set automatically" for none.
     */
    label: Schema.String,
    /** The part as written, `{{ }}` and all. */
    written: Schema.String,
    /**
     * It may read a secret: a field or output it reads is sensitive, or
     * holds a secret, or is not known yet, as one it waits for or the
     * renderer renders may come to one. What it comes to, and a value
     * entered in its place, are then `Hidden`, the field's value with it,
     * and a window takes one in a box that hides what is typed.
     */
    sensitive: Schema.Boolean,
    state: PartState,
  }),
]).annotate({ identifier: "ValuePart" })
export type ValuePart = typeof ValuePart.Type

/**
 * A field's template in parts, one line for each string in it: the
 * string itself, each of a list's items, or each of a map's entries, its
 * key's pieces then its value's. A string a typed value keeps as typed is
 * one `Text`.
 */
export const ValueLine = Schema.Struct({
  key: Schema.optionalKey(Schema.Array(ValuePart)),
  value: Schema.Array(ValuePart),
}).annotate({ identifier: "ValueLine" })
export type ValueLine = typeof ValueLine.Type

/**
 * A field's validation rule as a client is shown it (`Validation`): a
 * regex rule's pattern as its author wrote it, without its RegExp.
 */
export const ValidationView = Schema.Union([
  PlainRule,
  LengthRule,
  Schema.Struct({
    kind: Schema.Literal("regex"),
    pattern: Schema.String,
    message: Schema.optionalKey(Schema.String),
  }),
]).annotate({ identifier: "ValidationView" })
export type ValidationView = typeof ValidationView.Type

/** A field's value as a client is shown it: `Hidden` while it is sensitive. */
const FieldValueView = Visible(FieldValue).annotate({ identifier: "FieldValueView" })

/**
 * An enum's or a list's options as a client is shown them: as the runbook
 * lists them, or, for options from an output (`OptionsSource`), the
 * output's once its block has run. Absent while they wait for it.
 */
const shownOptions = {
  options: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The text each option is shown as, by value, where any differs from its value. */
  optionLabels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
}

/**
 * What every field's view has, whatever its type. Each `FieldView` member
 * spreads it, so its biggest schemas carry an identifier (`ValueLine`,
 * `ValidationView`, `FieldValueView`): a JSON Schema of a field view holds
 * each once, in its `$defs`, and each member refers to it.
 */
const fieldViewFields = {
  name: Schema.String,
  /**
   * The field's description, which the author writes as markdown, as the
   * tree the window walks: the core parses it (`markdownTree`), as plain
   * markdown, not MDX, and the window only walks it. A root with no
   * children when there is none, and the text alone in a root when it is
   * longer than `MAX_BLOCK_MARKDOWN_CHARS` as written.
   */
  description: TreeNode,
  /** The window shows the description behind an (i) beside the label (`Field.descriptionAsTip`). */
  descriptionAsTip: Schema.optionalKey(Schema.Literal(true)),
  required: Schema.Boolean,
  sensitive: Schema.Boolean,
  /** The section the window groups the field in. */
  section: Schema.optionalKey(Schema.String),
  /**
   * Absent while the field is empty: an optional int left blank has no
   * value, not `""`. A field that holds its linked default (`Field.default`)
   * holds it as written: `resolvedValue` is what it comes to.
   */
  value: Schema.optionalKey(FieldValueView),
  /** The runbook's default. Left out for a sensitive field, and an `inherited` one. */
  default: Schema.optionalKey(FieldValue),
  /**
   * `default` uses other values, with `{{ }}`: while the field holds it as
   * written, `resolvedValue` is what it comes to and `unresolved` what it
   * waits for. False when `default` is left out.
   */
  linkedDefault: Schema.Boolean,
  /**
   * Why the form takes no value typed in it, when it takes none. `locked`:
   * nobody may change it, as the runbook locks it (`x-locked`), or hides it
   * (`x-hidden`) and it shows only for its error. `inherited`: a task's own
   * field that a form its block reads (`inputsId`) has too, where the task
   * inherits them (`TaskBlock.inheritsFields`, Template's): `value` is that
   * form's, which shows the field's error, and the field has no `default`
   * of its own: the other block's value wins, read-only. `view`: the block's own view sets it, in the
   * window (`Field.setBy`), and an agent's `SetValues` on it is rejected. Absent
   * when a person may change it, and an agent too unless `setBy` says
   * otherwise.
   */
  readOnly: Schema.optionalKey(Schema.Literals(["locked", "inherited", "view"])),
  /**
   * `person`: only the person sets it, in the window's form, which draws
   * it as any other field, as for a path on their machine that an agent
   * must not choose (`Field.setBy`). An agent's `SetValues` on it is
   * rejected. Absent when an agent may set it, or the field is read-only.
   */
  setBy: Schema.optionalKey(Schema.Literal("person")),
  /**
   * Why the form can't take what the field gives: it is required and
   * empty, not of its type, or fails a validation; its linked default
   * can't be read; or its typed value reads itself, directly or through
   * fields whose templates read it, which is an error on that value and on
   * each default that reads it, whichever field is read first. A typed
   * value that reads a field with an error stays as typed, as one that
   * can't render does. It is one line: each invisible character, tab and
   * line break in it, the label, option, pattern or author's message it
   * quotes among them, is written as its mark (`markedOneLine`), at most
   * `MAX_MARKS` of them.
   */
  error: Schema.optionalKey(Schema.String),
  validations: Schema.Array(ValidationView),
  /**
   * An agent set or confirmed it, or it is `inherited`, reviewed in the
   * form it comes from. A default nobody looked at is unreviewed.
   */
  reviewed: Schema.Boolean,
  /**
   * What a field that holds a template comes to now, as the form's readers
   * get it: its linked default as written, or a value typed with `{{ }}`
   * in it, which renders as today's app renders one, boilerplate's
   * functions with `shell` off. `value` stays as typed: an agent sees both.
   * Absent while it comes to nothing yet (`unresolved`, or the renderer
   * still renders it), or cannot (`error`), for a typed value that can't
   * render, or comes to text still holding a `{{ }}`, which the readers
   * get as typed, and for a sensitive field's typed value, which is taken
   * as typed.
   */
  resolvedValue: Schema.optionalKey(FieldValueView),
  /**
   * What the field waits for, one message for each block: its template,
   * linked default or typed, or its options, read an output of a block
   * that has not run. While a field waits, the form's readers wait for the
   * form.
   */
  unresolved: Schema.Array(Schema.String),
  /**
   * Each block whose outputs the field's options or its linked default or
   * typed value read, that is from an earlier run now
   * (`BlockView.fromEarlierRun`), in the order they are read: what the
   * field comes to, or lists, may be out of date until each runs again.
   * A part with a value entered in its place reads nothing, so a block
   * stays while some other part still reads it. Absent when none is. The
   * field is still read as it is, and holds nothing back.
   */
  fromEarlierRun: Schema.optionalKey(Schema.NonEmptyArray(BlockId)),
  /**
   * Each block whose output the field's options are, while it has not given
   * it (it has not run, or its run failed or was reset): the field lists no
   * options (`options`, or a list's `items`) until it does, and the window
   * says so in place of the control. `unresolved` says it in words. Absent
   * when the options are listed, when the runbook writes them, and when the
   * output is the field's `error`.
   */
  optionsWaitFor: Schema.optionalKey(Schema.NonEmptyArray(BlockId)),
  /**
   * The template the field holds, in parts, while it holds one a window
   * draws as chips: its linked default as written, or a value typed with
   * `{{ }}` in it that renders. What it comes to (`resolvedValue`) is its
   * text with each part as it stands: what it comes to, or the value
   * entered in its place. Absent for a sensitive field, and for a typed
   * value that renders nothing. At most `LIMITS.maxValues` parts in all,
   * as a value holds no more: each is read, and may be rendered, on its
   * own. A field's renders have one render's time between them
   * (`previewTimeLimitMillis`) until a value or an output moves, or a
   * reload keeps its form; a part whose render that time ran out for is
   * `Failed`, and the field's `error` says so.
   */
  parts: Schema.optionalKey(Schema.Array(ValueLine)),
}

/** A field as a client is shown it, by its type, as `Field` has it: each type carries only what it uses. */
export const FieldView = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("string"),
    ...fieldViewFields,
    /** The window draws it as a box of several lines. */
    multiline: Schema.optionalKey(Schema.Literal(true)),
    /**
     * The window offers Write and Preview of its text, drawn only with
     * `multiline` (`Field.markdown`, `PreviewMarkdown`).
     */
    markdown: Schema.optionalKey(Schema.Literal(true)),
    /** An example of what to type, shown in the empty box (`Field.placeholder`). */
    placeholder: Schema.optionalKey(Schema.String),
    /**
     * The path it takes, which the window offers to pick in the OS's
     * dialog with Browse… (`Field.browse`, `PickPath`). Absent: none.
     */
    browse: Browse,
  }),
  Schema.Struct({ type: Schema.Literals(["int", "float", "bool"]), ...fieldViewFields }),
  Schema.Struct({
    type: Schema.Literal("enum"),
    ...fieldViewFields,
    ...shownOptions,
    /** The window draws the options as tabs, each with its icon (`Field.tabs`). Absent: a drop-down. */
    tabs: Tabs,
  }),
  Schema.Struct({
    type: Schema.Literal("list"),
    ...fieldViewFields,
    /** Absent: any text, typed one item at a time. */
    items: Schema.optionalKey(
      Schema.Union([
        Schema.TaggedStruct("Choices", shownOptions),
        Schema.TaggedStruct("Tuple", { schema: ElementTypes }),
      ]),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("map"),
    ...fieldViewFields,
    /** Each entry's fields, by name. Absent: each entry is one text. */
    schema: Schema.optionalKey(ElementTypes),
    /** What the window calls one entry of `schema`'s, such as "Account". */
    schemaInstanceLabel: Schema.optionalKey(Schema.String),
  }),
]).annotate({ identifier: "FieldView" })
export type FieldView = typeof FieldView.Type

export const LogLine = Schema.Struct({
  stream: Schema.Literals(["stdout", "stderr"]),
  /** At most `LIMITS.maxLogLineLength` characters: a longer line is cut. */
  text: Schema.String.check(Schema.isMaxLength(LIMITS.maxLogLineLength)),
  /**
   * When the engine took the line from the run, or wrote it of the run (an
   * output it dropped, a warning): a window starts the line with it, as
   * today's does.
   */
  at: Schema.DateTimeUtc,
})
export type LogLine = typeof LogLine.Type

/** One page of the latest run's log. */
export const LogPage = Schema.Struct({
  /**
   * The run whose log it is, as `RunBlock` started it and `LogLines` names
   * it: a client that reads a log in pages starts over when it changes, as
   * a new run starts its log over.
   */
  run: RunId,
  offset: LogOffset,
  /** How many lines the run has so far. The next page starts at `offset + lines.length`. */
  total: LogOffset,
  lines: Schema.Array(LogLine),
})
export type LogPage = typeof LogPage.Type

/**
 * The credential actions that wait, when an agent takes them, for approval:
 * those that use or forget a login. ChangeTarget takes the block out of
 * Ready to list a level's targets with it, and Switch to list the targets
 * of a level it signs in at, and the sign-in methods. ChooseTarget waits only while the block
 * holds an identity (a target chosen after sign-in): before sign-in, as
 * GitAuth's provider and host, it chooses where to sign in and uses nothing.
 * An agent chooses only a target the level lists at a level that takes a
 * typed one (`Level.typed`), so the host a login goes to before sign-in is
 * one the block lists, or one the person typed.
 */
export const APPROVED_CREDENTIAL_ACTIONS = [
  "Confirm",
  "SignIn",
  "ChooseTarget",
  "ChangeTarget",
  "Switch",
  "SignInTo",
  "SignOut",
] as const satisfies ReadonlyArray<CredentialAction["_tag"]>

/**
 * The other credential actions, which never wait: they start nothing on
 * the machine and take no login into use. Decline and Cancel give up what
 * was offered. CheckAgain looks for a login again, in the block's sources,
 * or on a Ready block reads the login it already has, as a run would, and
 * keeps it and its target. It changes the block only where the provider
 * lost the login and refuses the values it last had: the block is then
 * signed out, or Expired for a login that ended by expiring. With
 * `targets`, on a signed-out form, it looks at those alone: a login found
 * there waits on Confirm, which is approved. A check that
 * cannot be made, for the network or a tool that cannot serve the block,
 * leaves the block Ready, or Expired if its login has expired. None is in
 * APPROVED_CREDENTIAL_ACTIONS. An action in neither waits, and session.ts's
 * approvedAction does not compile until it is in one.
 */
export const NEVER_WAITING_CREDENTIAL_ACTIONS = [
  "Decline",
  "Cancel",
  "CheckAgain",
] as const satisfies ReadonlyArray<
  Exclude<CredentialAction["_tag"], (typeof APPROVED_CREDENTIAL_ACTIONS)[number]>
>

/**
 * What an agent asked for that waits for the person to approve it in the
 * window, while `Settings.confirmAgentRuns` is on: a task's run, or one of
 * `APPROVED_CREDENTIAL_ACTIONS`. A form's Submit, and
 * `NEVER_WAITING_CREDENTIAL_ACTIONS`, start nothing on the machine and
 * choose no login to use, so none waits. A block has at most one: the same request again gives the same
 * approval, and another credential action replaces it. While a run waits,
 * its block's actions hold `cancel`.
 *
 * It holds what it was asked against: the document (`DocumentView.hash`),
 * the block's run, the values the run reads, or the credential block's
 * state. It goes, with `ApprovalResolved { approved: false }`, once any of
 * those changes or the block can no longer start, once `CancelBlock` or
 * `ResetBlock` withdraws it, once agent access is turned off, and once the
 * session closes. A session saves none, so none is resumed.
 *
 * A task's run's (`RunApproval`) may say what the person approves beyond
 * the run; a credential action's (`CredentialApproval`) is the action
 * alone.
 */
export const RunApproval = Schema.Struct({
  approval: ApprovalId,
  block: BlockId,
  action: Schema.Literal("run"),
  /**
   * For a run of a task that has a next run (`ShownView.nextRun`): the
   * version it was asked against. A change to the next run changes its
   * version and withdraws the approval, as a change to what it was asked
   * against does, so the person approves only what a window draws at this
   * version, and the agent asks again. Absent for a task with none.
   */
  nextRunVersion: Schema.optionalKey(NextRunVersion),
  /**
   * For a run whose RunBlock answered the block's question
   * (`RunBlock.answer`), in reply or sent ahead: the choice, and what it
   * does in its block's words (`Choice.does` in the block contract), so
   * the person approves that. A choice only a person gives is `Forbidden`
   * to an agent, so no approval names one. Absent for a run that answers
   * nothing.
   */
  answer: Schema.optionalKey(Schema.Struct({ choice: Schema.String, does: Schema.String })),
  /**
   * For an Update, a run of a task that renders its output once it ran
   * (`ShownView.nextFiles`): the version of the next files the person
   * approves, which a window draws with the approval, and the run writes.
   * A change to them withdraws the approval, as a change to the next run
   * does. Approving reads the output folder again first: a file there that
   * changed since they were rendered withdraws the approval, and nothing
   * is written; the next files then show the change, at a new version, and
   * the agent asks again. Absent for any other approval.
   */
  nextFilesVersion: Schema.optionalKey(NextFilesVersion),
})

/** A text of an approval's target: a page's line at most (`MAX_ROW_NAME`). */
const TargetText = Schema.String.check(Schema.isMaxLength(MAX_ROW_NAME))

/**
 * What a credential action asks to act on, as the agent named it, so the
 * person approves one thing and not just "sign in to another tenant":
 * SignInTo names the role, and the tenant it goes to as the block's row
 * has it; ChooseTarget the level and the id (null: none), and the
 * target's name when the picker lists it; ChangeTarget the level. Each
 * text is cut to `MAX_ROW_NAME`; a window draws it as text it did not
 * write, each invisible character marked.
 */
export const ApprovalTarget = Schema.Struct({
  level: Schema.optionalKey(TargetText),
  role: Schema.optionalKey(TargetText),
  id: Schema.optionalKey(Schema.NullOr(TargetText)),
  name: Schema.optionalKey(TargetText),
})

export type ApprovalTarget = typeof ApprovalTarget.Type

/** A credential block's action that waits for the person (`Approval`). */
export const CredentialApproval = Schema.Struct({
  approval: ApprovalId,
  block: BlockId,
  action: Schema.Literals(APPROVED_CREDENTIAL_ACTIONS),
  /** What the action acts on, for the actions that name something (`ApprovalTarget`). */
  target: Schema.optionalKey(ApprovalTarget),
})

export const Approval = Schema.Union([RunApproval, CredentialApproval])
export type Approval = typeof Approval.Type

/** What a client may ask of a block now. The engine refuses anything else. */
export const BlockAction = Schema.Literals([
  "run",
  "cancel",
  "reset",
  "setValues",
  "confirmValues",
  "credential",
])
export type BlockAction = typeof BlockAction.Type

/** A text of a block's question (`QuestionView`), at most `LIMITS.maxQuestionChars`. */
const QuestionText = Schema.String.check(Schema.isMaxLength(LIMITS.maxQuestionChars))

/** What an answer, or a Cancel, names its question by: a question's subject, never empty. */
const Subject = QuestionText.check(Schema.isMinLength(1))

/** A text of a notice (`NoticeView`), at most `LIMITS.maxNoticeChars`. */
const NoticeText = Schema.String.check(Schema.isMaxLength(LIMITS.maxNoticeChars))

/**
 * A warning under a block's description (`BlockView.notices`; `Notice` in
 * the block contract), its heading over its message, each of which the
 * engine cuts to `LIMITS.maxNoticeChars`. The engine redacts each, then
 * writes each invisible character as a mark, `[U+202E]`: the heading's
 * tabs and line breaks too, as it is one line; the message keeps them. A
 * client shows them as they are.
 */
const NoticeView = Schema.Struct({ heading: NoticeText, message: NoticeText }).annotate({
  identifier: "NoticeView",
})

/** A choice's key, as a block's question offers it and an answer names it. */
const ChoiceKey = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(LIMITS.maxChoiceKeyChars),
)

/** What a block's question's choices may do beyond the block's effects (`Choice.effects` in the block contract). */
const ChoiceEffects = Schema.NonEmptyArray(ChoiceEffect)

/**
 * One answer a block's question offers (`Choice` in the block contract), in
 * its words: a button, drawn red when `destructive`. An answer names its
 * `key` (`Answer.choice`). Either only the person gives it, and only such
 * a choice may be destructive or have `effects`, or it says what it does,
 * the words an agent's run that names it is approved with.
 */
export const ChoiceView = Schema.Union([
  Schema.Struct({
    key: ChoiceKey,
    label: Schema.String,
    /** Only the person gives it: an agent's answer that names it is Forbidden, `personOnlyChoice`. */
    personOnly: Schema.Literal(true),
    destructive: Schema.optionalKey(Schema.Literal(true)),
    /**
     * What it does beyond its block's effects, as GitClone's Create default
     * branch pushes. Taken only as a reply to the question that offers it:
     * an answer sent ahead that names it is refused `ReplyOnly`.
     */
    effects: Schema.optionalKey(ChoiceEffects),
  }),
  Schema.Struct({
    key: ChoiceKey,
    label: Schema.String,
    /** What it does, in its block's words, whatever the question is about. Never destructive. */
    does: Schema.String,
  }),
]).annotate({ identifier: "ChoiceView" })
export type ChoiceView = typeof ChoiceView.Type

/**
 * What a task asks before its run starts (`TaskBlock.question` in the block
 * contract), in its words, as the block asks it
 * (`BlockSummary.question`): GitClone's, when the folder its clone makes
 * is already there. `subject` is what it is about, such as that folder's
 * absolute path: a reply names it as it is here. Each text is at most
 * `LIMITS.maxQuestionChars`, and a subject is never cut. The engine
 * redacts each, then writes each invisible character as a mark,
 * `[U+202E]`: the subject's, its label's and the heading's tabs and line
 * breaks too, as each is one line; the message keeps them. A client shows
 * them as they are.
 */
export const QuestionView = Schema.Struct({
  subject: QuestionText,
  /**
   * A shorter name for `subject`, which a window shows in its place, the
   * whole `subject` on hover: GitClone's folder in the session's working
   * folder, `session/infra-live`. Cut as `heading` is. Absent: a window
   * shows `subject`.
   */
  subjectLabel: Schema.optionalKey(QuestionText),
  heading: QuestionText,
  /** Plain text. A window draws `subject` above it. */
  message: QuestionText,
  /**
   * What this question offers of its block's choices, in the block's order,
   * each `key` once: a block that asks more than one question offers each
   * its own. A reply naming another is refused `NotOffered`.
   */
  choices: Schema.NonEmptyArray(ChoiceView),
  /**
   * Who asked for the run that met the question. An agent's question is
   * also its approval: the person's answer starts the run the agent asked
   * for, so a window says an agent asked. It goes when agent access is
   * turned off, as an approval does.
   */
  origin: Origin,
})
export type QuestionView = typeof QuestionView.Type

const choice = ChoiceKey.annotate({
  description:
    "The key of one of the choices the block's question offers (get_block's question.choices). An agent's choice that is personOnly is Forbidden; one the block doesn't offer is Refused NotOffered.",
})

/**
 * What a run says to the block's question (`RunBlock.answer`): a reply to
 * the question it asks now, naming its `subject` as a run's
 * `nextRunVersion` names the next run it showed; or an answer sent ahead,
 * `ahead: true`, for whatever the run meets, as the test CLI sends a test
 * step's `answer:`. An ahead answer skips the question and every check a
 * reply gets: it is the sender's own explicit answer, given before
 * anything was seen. So it is spelled out, never what a reply that left
 * out its `subject` means: one with neither fails to decode.
 */
export const Answer = Schema.Union([
  Schema.Struct({
    choice,
    subject: Subject.annotate({
      description:
        "What the question the block asks is about (get_block's question.subject): the answer is to that question only. If the block no longer asks it, the block asks again about what the run meets, or, with nothing to ask, the run is Refused QuestionGone.",
    }),
  }),
  Schema.Struct({
    choice,
    ahead: Schema.Literal(true).annotate({
      description:
        "Answer ahead, with no question asked: for whatever the run meets, unseen. It skips the question and its checks, so send it only as your own explicit answer to any question the block may ask; to answer the question the block asks, send its subject instead.",
    }),
  }),
])
export type Answer = typeof Answer.Type

/** What a block's summary starts with, whatever its class. */
/**
 * `shown`, a union on a block's class, once it has a member for every
 * block class (`BlockClass`). A class without one fails the typecheck
 * here, naming it: a new class gets its own summary, view and place in
 * the document, and then each client's choice by class fails until it
 * handles the class.
 */
const everyClass = <S extends { readonly Type: { readonly class: BlockClass } }>(
  shown: S &
    ([Exclude<BlockClass, S["Type"]["class"]>] extends [never]
      ? unknown
      : { readonly "a block class with no member": Exclude<BlockClass, S["Type"]["class"]> }),
): S => shown

const summaryHead = <C extends BlockClass>(blockClass: C) => ({
  /** Normalized: hyphens become underscores. */
  block: BlockId,
  /** The MDX tag as written, which may be an alias. */
  tag: Schema.String,
  class: Schema.Literal(blockClass),
  /** Its `title`, filled as `ShownView.title` is. */
  title: Schema.optionalKey(Schema.String),
})

/**
 * What a block's summary ends with, whatever its class. Each member of
 * `BlockSummary` and `BlockView` spreads it, so `actions` carries an
 * identifier (`Actions`): a JSON Schema of a summary or a view holds it
 * once, in its `$defs`, and each member refers to it. The rest of what
 * every member has, its head's keys, `hidden` and `markedDone`, is shorter
 * than a reference to it.
 */
const summaryTail = {
  actions: Schema.Array(BlockAction).annotate({ identifier: "Actions" }),
  /**
   * Present while the block is hidden: its `ShownView.hidden`, by its id,
   * so an agent or the test CLI reading one block knows it without the
   * document's places. A hidden task's actions lack `run`. No event
   * carries it: a flip is logged as its place's `ShownChanged`, and a
   * task's actions as its `BlockActionsChanged`.
   */
  hidden: Schema.optionalKey(Schema.Literal(true)),
  /**
   * Present while a person has marked the block done (`MarkDone`), as
   * instruction mode's Mark as done does once they did its step by hand.
   * It is not the block's status, which it leaves as it is: a window in
   * instruction mode counts the step done, and draws it so.
   * `MarkedDoneChanged` says when it comes or goes.
   */
  markedDone: Schema.optionalKey(Schema.Literal(true)),
}

/** Where a form, task or credential block is in its lifecycle. A display block has none. */
const lifecycle = { status: BlockStatus }

const DisplaySummary = Schema.Struct({ ...summaryHead("display"), ...summaryTail })

/**
 * What a form or a task has, and a display or credential block never: it
 * has no fields of its own that hold its run.
 */
const needsInput = {
  /**
   * Present while the block's own fields, empty or invalid, are all that
   * keep it from running, or a form from being submitted: a RunBlock is
   * refused `NeedsInput`, and would start were they filled. Absent while
   * anything else holds it too: its status `Blocked`, a run going, or a
   * task that stays done. It says what a done or failed task's status,
   * which stays its run's, does not. A window offers the run's button, and
   * its press shows the fields' errors and asks nothing, as today's
   * Generate does. A hidden task keeps it, and shows no button.
   */
  runNeedsInput: Schema.optionalKey(
    Schema.Literal(true).annotate({
      // Once in a tool's `$defs`, as a form and a task both carry it.
      identifier: "RunNeedsInput",
      description:
        "Present while the block's own fields, empty or invalid, are all that hold its run, or a form's submit. Its `actions` still lack `run`, and run_block is refused with NeedsInput, naming the fields, until they are filled.",
    }),
  ),
}

const FormSummary = Schema.Struct({
  ...summaryHead("form"),
  ...lifecycle,
  ...needsInput,
  ...summaryTail,
})

const TaskSummary = Schema.Struct({
  ...summaryHead("task"),
  ...lifecycle,
  /** Present while an agent's run of it waits for the person's approval. */
  approval: Schema.optionalKey(RunApproval),
  /**
   * Present while the task waits for the person to answer the question its
   * run asked before it started. A RunBlock whose `answer` names this
   * `subject` and one of its `choices` answers it, and starts the run.
   * CancelBlock withdraws it, and the block is as it was before. It goes
   * too, as an approval does, once the block would no longer start as it
   * was asked: it ran, was reset or reloaded, a value or an output it
   * reads changed, or it is blocked or hidden. An agent's goes when agent
   * access is turned off. While it is here, the block's actions hold
   * `cancel`. A session saves none.
   */
  question: Schema.optionalKey(QuestionView),
  ...needsInput,
  ...summaryTail,
})

const CredentialSummary = Schema.Struct({
  ...summaryHead("credential"),
  ...lifecycle,
  /** Present while an agent's action on it waits for the person's approval. */
  approval: Schema.optionalKey(CredentialApproval),
  ...summaryTail,
})

/**
 * A block of the session, as `SessionView.blocks` lists it: a union on its
 * class, each holding only what a block of that class has. A display
 * block has no status, and only a task has a question.
 */
export const BlockSummary = everyClass(
  Schema.Union([DisplaySummary, FormSummary, TaskSummary, CredentialSummary]),
)
export type BlockSummary = typeof BlockSummary.Type

/** A file a run wrote, changed or removed. */
export const FileChange = Schema.Struct({
  path: AbsolutePath,
  change: Schema.Literals(["created", "modified", "deleted"]),
})
export type FileChange = typeof FileChange.Type

/**
 * One step of an instruction: the contract's `InstructionStep`. A text
 * step's markdown also comes as the tree the window walks, as a field's
 * description does: the core parses it (`markdownTree`), and the window
 * only walks it. `tree` is absent when the markdown nests too deep to
 * draw, or is longer than `MAX_BLOCK_MARKDOWN_CHARS`, and the window then
 * shows the markdown as written.
 */
export const InstructionStep = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("text"),
    markdown: Schema.String,
    tree: Schema.optionalKey(TreeNode),
  }),
  Schema.Struct({ kind: Schema.Literal("code"), language: Schema.String, code: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("link"), label: Schema.String, url: Schema.String }),
])

/** What instruction mode shows in place of running a block: the contract's `Instruction`. */
export const Instruction = Schema.Array(InstructionStep).annotate({ identifier: "Instruction" })
export type Instruction = typeof Instruction.Type

/** One line of a file, without its line ending, in a diff of the text the session holds against the text on disk. */
export const DiffLine = Schema.Struct({
  kind: Schema.Literals(["context", "deletion", "addition"]),
  text: Schema.String,
})
export type DiffLine = typeof DiffLine.Type

const LineNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

/** Changed lines, with a few lines of context around them. */
export const DiffHunk = Schema.Struct({
  /** The line, from 1, the hunk starts at in the text the session holds. */
  heldLine: LineNumber,
  /** The line, from 1, the hunk starts at in the text on disk. */
  diskLine: LineNumber,
  lines: Schema.NonEmptyArray(DiffLine),
})
export type DiffHunk = typeof DiffHunk.Type

/** A file a block names, or one in a folder it names, whose text on disk is not the text the session holds. */
export const FileOnDisk = Schema.Union([
  /**
   * Its text differs. `created`: the session holds none, as for a file new
   * in a folder; `deleted`: there is none on disk; `modified`: both, apart.
   * `hunks` is empty when only line endings or a final newline differ, or
   * when `FilesOnDisk.truncated` left out all of them.
   */
  Schema.TaggedStruct("Changed", {
    path: RunbookPath,
    change: FileChange.fields.change,
    hunks: Schema.Array(DiffHunk),
  }),
  /**
   * The session could not take it as it is: over a limit, outside the
   * runbook's folder, not a file, or not readable, as `reason` says.
   * Taking it gives the block the configuration error opening would.
   */
  Schema.TaggedStruct("Unreadable", { path: RunbookPath, reason: Schema.String }),
])
export type FileOnDisk = typeof FileOnDisk.Type

/** What `LIMITS.maxDiffChars` counts. */
const diffChars = (files: ReadonlyArray<FileOnDisk>): number =>
  files.reduce(
    (total, file) =>
      file._tag === "Changed"
        ? file.hunks.reduce(
            (sum, hunk) => hunk.lines.reduce((chars, line) => chars + line.text.length + 1, sum),
            total + file.path.length,
          )
        : total + file.path.length + file.reason.length,
    0,
  )

/** How the files a block names differ on disk from the text the session holds, and runs. */
export const FilesOnDisk = Schema.Struct({
  /** Over what the session read on disk at each path the block names: what `ReloadFiles` takes. */
  hash: ContentHash,
  /** Each file that differs, in path order. */
  files: Schema.NonEmptyArray(FileOnDisk),
  /** Present when the diff passed `LIMITS.maxDiffChars`: the lines and files after it are left out. */
  truncated: Schema.optionalKey(Schema.Literal(true)),
})
  .check(
    Schema.makeFilter((onDisk: { readonly files: ReadonlyArray<FileOnDisk> }) =>
      diffChars(onDisk.files) <= LIMITS.maxDiffChars
        ? undefined
        : `Expected at most ${LIMITS.maxDiffChars} characters of paths, reasons and lines.`,
    ),
  )
  .annotate({ identifier: "FilesOnDisk" })
export type FilesOnDisk = typeof FilesOnDisk.Type

/** A block's view data's JSON: at most `LIMITS.maxViewDataChars` characters. */
const ViewDataJson = Schema.Json.check(
  Schema.makeFilter((data: Schema.Json) =>
    JSON.stringify(data).length <= LIMITS.maxViewDataChars
      ? undefined
      : `Expected view data of at most ${LIMITS.maxViewDataChars} characters as JSON.`,
  ),
)

/**
 * What a block's latest read for its view gave, encoded with its block's
 * schema, which its view decodes: JSON of at most `LIMITS.maxViewDataChars`
 * characters. An agent's session view and events give it without its
 * `data` (platform-node's mcp/agentViews.ts).
 */
export const ViewDataRead = Schema.TaggedStruct("Read", { data: ViewDataJson })

/**
 * What a display, form or task block reads for its view (`ViewData` in the
 * block contract), as the engine has it now: only in a trusted session, for
 * a block that declares it and has no configuration errors. A reset of the
 * block drops it, and the engine reads it again; a reload keeps it, by the
 * block's id, until the read after it ends. Not saved. Every client is sent
 * it as the block gave it, nothing in it redacted: a block is compiled in,
 * and what it gives is trusted, so it gives no secret (a read gets each
 * sensitive value `<redacted>`). `ShownChanged` says when it changes.
 */
export const ViewDataView = Schema.Union([
  /**
   * A field its templates read is empty, or a block whose outputs they read
   * is not done: it is read once none is.
   */
  Schema.TaggedStruct("Waiting", { by: Schema.NonEmptyArray(Blocker) }),
  /**
   * Its first read since the session was trusted, the block was reset, or
   * it last waited, is under way. A later read keeps what the one before
   * it gave until it ends.
   */
  Schema.TaggedStruct("Reading", {}),
  ViewDataRead,
  /** Its latest read gave more than `LIMITS.maxViewDataChars` characters of JSON, which the engine did not keep. */
  Schema.TaggedStruct("TooLarge", {}),
  /**
   * Its latest read gave data that would take the session's view data,
   * every other block's `Read` and this, past
   * `LIMITS.maxSessionViewDataChars` characters as JSON: the engine kept
   * neither it nor the block's earlier data, and dropped no other block's
   * for it. It stays until the block reads again: when its props or what
   * it reads change, when it is reset, or in a new session. That read is
   * kept if it fits.
   */
  Schema.TaggedStruct("SessionFull", {}),
  /**
   * Its latest read gave what its block's schema cannot encode as JSON: a
   * fault in the block, of which the engine kept nothing.
   */
  Schema.TaggedStruct("Unencodable", {}),
  /**
   * Its latest read died or threw, before or after it made its effect: a
   * fault in the block, of which the engine kept nothing. The session's log
   * says why, redacted, once for each message, for the block's author: no
   * client is sent it.
   */
  Schema.TaggedStruct("ReadFailed", {}),
  /** Its latest read took over `LIMITS.viewDataTimeLimitMillis`, and was stopped. */
  Schema.TaggedStruct("TookTooLong", {}),
]).annotate({ identifier: "ViewDataView" })
export type ViewDataView = typeof ViewDataView.Type

/**
 * `ViewDataView` with what a read gave (`Read`) decoded with its block's
 * schema, `V`: what a block's view gets (blocks/viewMap.ts).
 */
export type ViewDataDecoded<V> =
  | Exclude<ViewDataView, { readonly _tag: "Read" }>
  | { readonly _tag: "Read"; readonly data: V }

/**
 * What a block's view holds beside its summary (`BlockView`), each on the
 * classes that have it. Those more than one class has, and whose schemas
 * are longer than a reference to them, carry an identifier (`Sequence`,
 * `Outputs`, `Sections`, and those their own schemas carry), as
 * `FieldView`'s do: a JSON Schema of a view holds each once.
 */
/**
 * A run's plan, as a task's view has it (`BlockView.plan`): its summary,
 * at most `LIMITS.maxPlanChars` characters of JSON (`fitPlan` in
 * domain/plan/summary.ts). The summary holds no value the plan marks
 * sensitive, nor one that holds such a value: every client is sent it, as
 * the log is.
 */
export const PlanView = Schema.Struct({
  summary: PlanSummary.check(
    Schema.makeFilter((summary: PlanSummary) =>
      JSON.stringify(summary).length <= LIMITS.maxPlanChars
        ? undefined
        : `Expected a plan of at most ${LIMITS.maxPlanChars} characters as JSON.`,
    ),
  ),
  /**
   * Present for a plan a resumed session took back with its run: it
   * describes the infrastructure as it was then. It goes when the block
   * runs again.
   */
  fromEarlierRun: Schema.optionalKey(Schema.Literal(true)),
})
export type PlanView = typeof PlanView.Type

const viewKeys = {
  /**
   * The last event this view reflects, as a session's view has it
   * (`SessionView.sequence`). A view at or after a `SetValuesResult.sequence`
   * shows the values entered, or what changed them since. Absent while the
   * session has logged none.
   */
  sequence: Schema.optionalKey(Sequence.annotate({ identifier: "Sequence" })),
  /**
   * A task's or credential block's instruction, from its props and what it
   * reads now, built before trust as the contract has it. Absent for one
   * whose configuration has errors.
   */
  instruction: Schema.optionalKey(Instruction),
  /**
   * For a task whose block has its own words for its run, for an alias its
   * block's (`TaskBlock.labels` in the block contract), for its props and
   * the values it reads now: what its run button says, before a run and
   * once one has ended (`again`), what its status line says while one
   * goes, the size the button is drawn at (`size`), and the words of the
   * button that sends a reset once a run has ended (`reset`). Absent for a
   * task whose block has none: the window says "Run" and "Running", on a
   * small button, and draws no reset button.
   */
  labels: Schema.optionalKey(TaskLabels),
  log: Schema.optionalKey(LogPage),
  /**
   * The outputs the block publishes, which the blocks that read them read:
   * while it is done; and for a task whose rerun was cancelled after it was
   * done, that done run's (`CancelBlock`, `keptOutputs`). Empty otherwise.
   */
  outputs: Schema.Record(Schema.String, OutputView).annotate({ identifier: "Outputs" }),
  /**
   * Present for a task that declares outputs, whose latest run was
   * cancelled after a done run: it is no longer done, and its `outputs`
   * are that done run's, which the blocks that read them still use. What
   * the cancelled run changed is not known. The window says both under the
   * block's status.
   */
  keptOutputs: Schema.optionalKey(Schema.Literal(true)),
  /**
   * Present for a script task whose `outputs` are those of a run from an
   * earlier session: its resumed session took the run back, or a cancelled
   * rerun of it kept them (`keptOutputs`). Only for a task that read, with
   * `repository`, `envFrom`, a `git-credential` prop or an output template,
   * a block that declares `outsideState`, or a script task that did
   * (`TaskBlock.outsideState`): what it read may have changed since, so its
   * outputs may describe it as it no longer is. It goes when the block's
   * next run ends, whatever its end but a cancel, and with a reset. Nothing
   * waits for it: the outputs are still published, and the blocks that read
   * them still run. A session saves none: a resumed session finds it again
   * from what it took back.
   */
  fromEarlierRun: Schema.optionalKey(Schema.Literal(true)),
  /**
   * A form block's fields, or a task's own form, in the order the window
   * draws them: those in no section first, then each section's.
   */
  fields: Schema.optionalKey(Schema.Array(FieldView)),
  /**
   * The form's sections, in order, for a form that has any: each its name,
   * which its fields give (`FieldView.section`), and whether it starts folded.
   */
  sections: Schema.optionalKey(Schema.Array(Section).annotate({ identifier: "Sections" })),
  /**
   * A credential block's state: absent until its lifecycle starts, and
   * while its detection waits for the block a source names, which its
   * status says.
   */
  credential: Schema.optionalKey(CredentialState),
  /**
   * The credential actions (`ActOnCredential`'s `action._tag`) the block's
   * state takes now: one left out is refused `NotAllowed`, and one listed
   * can still be refused, as `NotOffered` where the block offers no such
   * level, method or target. A view offers an action's button only while
   * it is here, as Check again, which a block that looks in no source
   * (detectCredentials off) takes only from Unavailable and Ready. While
   * detection waits for the block a source names, CheckAgain alone.
   * Absent while it takes none, as before its lifecycle starts: its
   * `actions` lack `credential` then.
   */
  credentialActions: Schema.optionalKey(
    Schema.NonEmptyArray(
      Schema.Literals([...APPROVED_CREDENTIAL_ACTIONS, ...NEVER_WAITING_CREDENTIAL_ACTIONS]),
    ),
  ),
  /**
   * The files the block's latest run wrote, changed or removed: one entry
   * per path, with its latest change, in the order the run first touched
   * each. The first `LIMITS.maxRunFiles` paths only: `filesTruncated` says
   * the run touched more. Absent when it touched none.
   */
  files: Schema.optionalKey(Schema.Array(FileChange).check(Schema.isMaxLength(LIMITS.maxRunFiles))),
  /** Present when the run touched more paths than `files` lists. */
  filesTruncated: Schema.optionalKey(Schema.Literal(true)),
  /**
   * What the block's latest run found, for a task whose block declares it
   * finds something (`TaskBlock.findings` in the block contract): the last
   * the run gave, encoded with its block's schema, which its view decodes.
   * Sent once the run has ended, whatever its end, a failure, a cancel or
   * a time limit too, so the view says what a failed run found. Absent
   * while it runs, for a run that gave none, and for a block that has not
   * run since it was reset or started over. At most
   * `LIMITS.maxFindingsChars` characters of JSON. It holds no sensitive
   * value: every client is sent it, as the log is.
   */
  findings: Schema.optionalKey(
    Schema.Json.check(
      Schema.makeFilter((findings: Schema.Json) =>
        JSON.stringify(findings).length <= LIMITS.maxFindingsChars
          ? undefined
          : `Expected findings of at most ${LIMITS.maxFindingsChars} characters as JSON.`,
      ),
    ),
  ),
  /**
   * What the plans of the block's latest run will change: for a process
   * task whose script wrote OpenTofu or Terraform plans as JSON, or a
   * Terragrunt run report, to `$RUNBOOK_PLAN_DIR`. The engine reads that
   * folder once the script has exited, whatever its exit code, or its time
   * limit has stopped it. Absent while a run runs, for a run that was
   * cancelled, for one that wrote none, and once the block is reset.
   */
  plan: Schema.optionalKey(PlanView),
  /**
   * Present while a file the block names differs on disk from the text the
   * session holds, in a session that watches them (`WatchMode`): the block
   * runs the text the session holds until `ReloadFiles` takes them.
   */
  filesOnDisk: Schema.optionalKey(FilesOnDisk),
  /**
   * What the block reads for its view (`ViewDataView`), as
   * `ShownView.viewData` has it: here for an agent, whose get_block shows
   * it. Absent as there.
   */
  viewData: Schema.optionalKey(ViewDataView),
  /**
   * The warnings under the task's description, oldest first, at most
   * `LIMITS.maxNotices` (`Notice` in the block contract). The engine posts
   * them: what a resumed run's check found gone or changed, in the block's
   * words (`TaskBlock.checkResumed`), gone as it starts the block over (a
   * GitClone's repository, gone from disk), changed keeping the run (its
   * repository, on another branch); and, in the engine's words, that a run's
   * PATH is the one from before, as the run starts (`TaskBlock.freshPath`).
   * They go when the block's next run starts, it is reset, or a reload
   * starts it over. Not saved: the session's next resume shows none.
   * Absent when it has none. `NoticesChanged` says when they change.
   */
  notices: Schema.optionalKey(
    Schema.NonEmptyArray(NoticeView).check(Schema.isMaxLength(LIMITS.maxNotices)),
  ),
}

/**
 * A block as `GetBlock` gives it: its summary (`BlockSummary`), and what
 * its view draws. A union on its class, each holding only what a block of
 * that class has: a run's log, files, findings, labels and notices are a
 * task's; a form's fields a form's or a task's; a sign-in's state a
 * credential block's; view data a display, form or task block's. A
 * display block publishes no outputs.
 */
export const BlockView = everyClass(
  Schema.Union([
    Schema.Struct({
      ...DisplaySummary.fields,
      ...Struct.pick(viewKeys, ["sequence", "filesOnDisk", "viewData"]),
    }),
    Schema.Struct({
      ...FormSummary.fields,
      ...Struct.pick(viewKeys, [
        "sequence",
        "outputs",
        "fields",
        "sections",
        "filesOnDisk",
        "viewData",
      ]),
    }),
    Schema.Struct({
      ...TaskSummary.fields,
      ...Struct.pick(viewKeys, [
        "sequence",
        "instruction",
        "labels",
        "log",
        "outputs",
        "keptOutputs",
        "fromEarlierRun",
        "fields",
        "sections",
        "files",
        "filesTruncated",
        "findings",
        "plan",
        "filesOnDisk",
        "viewData",
        "notices",
      ]),
    }),
    Schema.Struct({
      ...CredentialSummary.fields,
      ...Struct.pick(viewKeys, [
        "sequence",
        "instruction",
        "outputs",
        "credential",
        "credentialActions",
        "filesOnDisk",
      ]),
    }),
  ]),
)
export type BlockView = typeof BlockView.Type

/**
 * A block's markdown props (`DisplayBlock.markdown` in the block contract,
 * or those of the props a block shows: `ShownProps.markdown`), each as the
 * tree the window walks, by prop name, and each markdown text written
 * inside a prop it shows that is not text (`ShownProps.nestedMarkdown`),
 * by the prop's name, a dot and the key its block names
 * (`nestedMarkdownKey`): the
 * core parses it (`markdownTree`), as plain markdown, not MDX, as a
 * field's description and an instruction's text step are, and the
 * window only walks it. A value filled into one is text in the tree,
 * never markdown (the contract's Filling): it adds no link, image or
 * HTML. A prop the block's props leave out has none, and so does one
 * that nests more than `MAX_NESTING` levels deep, or is longer than
 * `MAX_BLOCK_MARKDOWN_CHARS` as written, which the window shows as its
 * text in `props`.
 */
export const MarkdownTrees = Schema.Record(Schema.String, TreeNode)
export type MarkdownTrees = typeof MarkdownTrees.Type

/**
 * Where an invisible character is in a text (`INVISIBLE_CHARACTER`, the
 * rule the repo's own scan uses), as that scan names one:
 * `line:column U+XXXX`. A next run lists each; none is refused.
 */
export const InvisibleCharacter = Schema.Struct({
  /** Its line, from 1, the text split at each `\n`. */
  line: LineNumber,
  /** Its column, from 1, in UTF-16 code units, as an editor counts them. */
  column: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  /** Its code point: U+202E is 0x202E. */
  codePoint: Schema.Int.check(
    Schema.makeFilter((codePoint: number) =>
      codePoint >= 0 &&
      codePoint <= 0x10ffff &&
      INVISIBLE_CHARACTER.test(String.fromCodePoint(codePoint))
        ? undefined
        : "Expected the code point of an invisible character (INVISIBLE_CHARACTER).",
    ),
  ),
})
export type InvisibleCharacter = typeof InvisibleCharacter.Type

/**
 * One script a task's next run runs (`TaskBlock.scripts` in the block
 * contract), as the session holds it: where its text is, and what a window
 * shows of it before it reads the text. The text is the document's
 * (`NextRun.document`): an inline script is its block's prop `source.prop`
 * in `DocumentBlock.props`, and a file's text is `GetScriptFiles`'s. It runs
 * as written: a `{{ }}` in it is text.
 */
export const NextRunScript = Schema.Struct({
  source: Schema.Union([
    /** Written in the block's prop `prop`, as Command's `command`. */
    Schema.TaggedStruct("Prop", { prop: Schema.String }),
    /** The runbook file `path` names, one of `DocumentBlock.scriptFiles`. */
    Schema.TaggedStruct("File", { path: RunbookPath }),
  ]),
  /** What it is written in, as `ScriptFile.language` and the instruction's `code` step say. */
  language: Schema.String,
  /** Its lines, the text split at each `\n`: an empty script has one. */
  lines: LineNumber,
  /**
   * Each invisible character in it, in order: the first
   * `LIMITS.maxInvisibleCharacters`. Empty when it has none. A window
   * counts them from this and `invisibleCut`, and marks every one in the
   * text it draws itself, by the same rule (`INVISIBLE_CHARACTER`).
   */
  invisible: Schema.Array(InvisibleCharacter).check(
    Schema.isMaxLength(LIMITS.maxInvisibleCharacters),
  ),
  /** Present when it has more invisible characters than `invisible` lists: how many more. */
  invisibleCut: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
}).check(
  Schema.makeFilter(
    (script: {
      readonly lines: number
      readonly invisible: ReadonlyArray<InvisibleCharacter>
      readonly invisibleCut?: number
    }) => {
      const { lines, invisible, invisibleCut } = script
      if (invisibleCut !== undefined && invisible.length < LIMITS.maxInvisibleCharacters)
        return `Expected invisibleCut only after ${LIMITS.maxInvisibleCharacters} invisible characters.`
      let before: InvisibleCharacter | undefined
      for (const found of invisible) {
        const inOrder =
          before === undefined ||
          found.line > before.line ||
          (found.line === before.line && found.column > before.column)
        if (!inOrder || found.line > lines)
          return `Expected invisible characters in order, each on one of the script's ${lines} lines.`
        before = found
      }
      return undefined
    },
  ),
)
export type NextRunScript = typeof NextRunScript.Type

/**
 * What a reference in an `env` value names: a field of a form the block
 * reads (`{{ .inputs.<name> }}`; a map field's key follows its name, as
 * `.inputs.tags.env`), or an output of a block (`{{ .outputs.<block>.<key> }}`).
 */
export const ReferenceSource = Schema.Union([
  Schema.TaggedStruct("Input", { path: Schema.NonEmptyArray(Schema.String) }),
  Schema.TaggedStruct("Output", { block: BlockId, key: Schema.String }),
])
export type ReferenceSource = typeof ReferenceSource.Type

/**
 * What a person entered in place of an output (`ReferenceState`'s
 * `Entered`): the text, `Hidden` while it may be sensitive, or `Skipped`
 * as a `Shown` value is past `LIMITS.maxNextRunChars`.
 */
export const EnteredValue = Schema.Union([
  Schema.TaggedStruct("Shown", { value: Schema.String }),
  Schema.TaggedStruct("Hidden", {}),
  Schema.TaggedStruct("Skipped", {}),
])
export type EnteredValue = typeof EnteredValue.Type

/**
 * What a reference in an `env` value reads now: what a run started now
 * would get. A reference to a sensitive value, a sensitive field's or an
 * output its block declares sensitive, is `Hidden` whatever it reads:
 * empty, waiting, missing, skipped, or in a variable too large. Only the
 * other states tell those apart. An output a person entered a value in
 * place of is `Entered` whatever its block gives, its value `Hidden` while
 * it is or may be sensitive (`Entered`).
 */
export const ReferenceState = Schema.Union([
  /**
   * The text a run gets, whole: empty for an optional field that holds
   * none. Whether its variable fits a process is `EnvVariable.tooLarge`'s
   * to say.
   */
  Schema.TaggedStruct("Shown", { value: Schema.String }),
  /**
   * A sensitive value. A run gets it, and the view tells nothing of it:
   * not whether it is empty, waits, is missing or was skipped, nor its
   * length. A run refused for its environment's size tells no size that
   * counts it either (engine/env.ts).
   */
  Schema.TaggedStruct("Hidden", {}),
  /**
   * No value a run can start with yet: a required field that holds none,
   * or an output of a block not done. The block's status says it waits
   * (`Blocked`), naming the form or block.
   */
  Schema.TaggedStruct("Waiting", {}),
  /**
   * Nothing to read where it should be: an output its done block did not
   * give, or a key a map field does not hold. A run now fails before it
   * starts, naming the reference.
   */
  Schema.TaggedStruct("Missing", {}),
  /**
   * Not shown: in the order written, it or a value before it would take
   * the next run past `LIMITS.maxNextRunChars`. A run gets it.
   */
  Schema.TaggedStruct("Skipped", {}),
  /**
   * An output a person entered a value in place of, for this block alone
   * (`EnterOutputs`): a run started now gets `value`, whatever the
   * output's block gives, and the block does not wait for that block to
   * give it. `value` is `Hidden` while the output is sensitive, or is
   * `Waiting` (its block has given no outputs), as it may be a secret,
   * and from when a value is entered while the output is sensitive: one
   * entered for a secret stays one. Otherwise, once its block has given
   * outputs, one without it (`Missing`) or with it not sensitive, `value`
   * shows.
   */
  Schema.TaggedStruct("Entered", { value: EnteredValue }),
])
export type ReferenceState = typeof ReferenceState.Type

/**
 * One part of an `env` value, in order: text the author wrote, which a run
 * gets as written (a `{{ "{{" }}` as `{{`, trims applied), or a reference
 * and what it reads now. Only an output's reference is `Entered`.
 */
export const EnvPart = Schema.Union([
  Schema.TaggedStruct("Text", { text: Schema.NonEmptyString }),
  Schema.TaggedStruct("Reference", { source: ReferenceSource, state: ReferenceState }).check(
    Schema.makeFilter(
      (reference: {
        readonly source: { readonly _tag: string }
        readonly state: { readonly _tag: string }
      }) =>
        reference.state._tag !== "Entered" || reference.source._tag === "Output"
          ? undefined
          : "Expected Entered only on an output's reference.",
    ),
  ),
])
export type EnvPart = typeof EnvPart.Type

/** Whether a reference in `state` shows no value: `Hidden`, or `Entered` with its value `Hidden`. */
export const isHidden = (state: ReferenceState): boolean =>
  state._tag === "Hidden" || (state._tag === "Entered" && state.value._tag === "Hidden")

/**
 * One variable of the block's `env` prop, filled as a run started now would
 * fill it: its value is its parts, joined. No parts is an empty value.
 */
export const EnvVariable = Schema.Struct({
  name: Schema.String.check(
    Schema.makeFilter((name: string) =>
      envNameProblem(name) === undefined
        ? undefined
        : "Expected a variable the block's env may set: letters, digits and _, not a reserved name.",
    ),
  ),
  /** At most `LIMITS.maxEnvParts`. */
  parts: Schema.Array(EnvPart).check(Schema.isMaxLength(LIMITS.maxEnvParts)),
  /**
   * Present when a run would refuse the variable, by the run's own rule
   * (engine/env.ts): `NAME=value` in UTF-8 with its NUL, the value being
   * its text and what it reads now, comes to `tooLarge` bytes, over
   * `RUN_ENV_LIMITS.variableBytes`, the most a process takes for one
   * variable. A run fails before it starts, naming it. Never present on a
   * variable that reads a `Hidden` value, whose size it would tell: a run
   * of one too large fails all the same, naming it, not its size.
   */
  tooLarge: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThan(RUN_ENV_LIMITS.variableBytes)),
  ),
}).check(
  Schema.makeFilter(
    (variable: { readonly parts: ReadonlyArray<EnvPart>; readonly tooLarge?: number }) =>
      variable.tooLarge === undefined ||
      variable.parts.every((part) => part._tag === "Text" || !isHidden(part.state))
        ? undefined
        : "Expected tooLarge only on a variable that reads no Hidden value.",
  ),
)
export type EnvVariable = typeof EnvVariable.Type

/**
 * What a task's next run would run, as it stands now: its scripts as the
 * session holds them, and the variables its `env` gives them, filled. For a
 * task whose block declares scripts (`TaskBlock.scripts` in the block
 * contract) and whose props give one or more, without configuration
 * errors; built before trust, as an instruction is, since building it runs
 * nothing. A window draws it before Run, and a person's Run sends its
 * `version` back (`RunBlock`), so the run is what they read.
 *
 * - Each script's text is the one a run runs: the session read and hashed
 *   it when the runbook opened (`document`) and never reads it again. A
 *   file saved on disk since does not change it: the block's `filesOnDisk`
 *   shows the change until `ReloadFiles` takes it, which changes
 *   `document` and `version`. A script file over
 *   `RUNBOOK_FILE_LIMITS.fileBytes`, or one that is not UTF-8 text, or
 *   holds a NUL, is a configuration error (`badFile`) when the runbook
 *   opens, so a next run never holds a script cut short or one that is
 *   not text.
 * - `env` is the block's `env` prop, in the order written. It is not the
 *   whole environment: the base environment and what `envFrom` sources
 *   give a run are not shown, and are read as the run starts.
 * - It changes as what it reads does: a value entered in a form the block
 *   reads, an output published or withdrawn, a value entered in place of
 *   an output (`EnterOutputs`), a reload. Each gives a new `version`
 *   (`NextRunVersion` says when), and a `ShownChanged`.
 * - It is at most `LIMITS.maxNextRunChars` characters as JSON, of at most
 *   `LIMITS.maxNextRunScripts` scripts and `LIMITS.maxNextRunEnv`
 *   variables. What would pass it is `Skipped`, never cut.
 */
export const NextRun = Schema.Struct({
  version: NextRunVersion,
  /** The hash of the document its scripts are from (`DocumentView.hash`), which a window's text must be from. */
  document: ContentHash,
  /** In its block's order (`TaskBlock.scripts`). */
  scripts: Schema.NonEmptyArray(NextRunScript).check(Schema.isMaxLength(LIMITS.maxNextRunScripts)),
  env: Schema.Array(EnvVariable).check(Schema.isMaxLength(LIMITS.maxNextRunEnv)),
}).check(
  Schema.makeFilter((next: { readonly env: ReadonlyArray<{ readonly name: string }> }) => {
    if (new Set(next.env.map(({ name }) => name)).size !== next.env.length)
      return "Expected each env variable once."
    // Its length only: the error never quotes a value, which may be a secret.
    const chars = JSON.stringify(next).length
    return chars > LIMITS.maxNextRunChars
      ? `Expected a next run of at most ${LIMITS.maxNextRunChars} characters as JSON, got ${chars}.`
      : undefined
  }),
)
export type NextRun = typeof NextRun.Type

/**
 * Where the engine is with what a task's next run would write into its
 * output folder (`TaskBlock.renderOutput` in the block contract): the
 * files it would add, change and remove there, which `GetNextFiles` gives
 * the person. It says nothing of what they hold, nor whether they differ
 * from what is there: a run writes its values in clear, so an agent that
 * set a guess into a sensitive field would learn from either whether the
 * guess was the value.
 */
export const NextFilesState = Schema.Union([
  /** Rendering, since a run of it ended or something it reads changed. */
  Schema.TaggedStruct("Rendering", {}),
  /** Rendered and diffed against its output folder: `GetNextFiles` gives the diff at `version`. */
  Schema.TaggedStruct("Rendered", { version: NextFilesVersion }),
  /** The render failed, as a run would now: the run's message, which holds no value it reads. */
  Schema.TaggedStruct("Failed", { message: Schema.String }),
])
export type NextFilesState = typeof NextFilesState.Type

/**
 * What a block shows, its text filled from what it reads now, as the
 * block contract's Filling says (blocks/core/contract.ts): references,
 * `{{ if }}` with `eq` and `ne`, and a sensitive value as `<redacted>`.
 * The engine fills it; the window has neither the values nor the grammar.
 *
 * - A reference with no value yet stays as written: an output of a block
 *   not done, a field no form the block reads has. An empty field fills
 *   as empty.
 * - A display block whose schema refuses its props once filled, as when
 *   a value leaves a prop empty that may not be, shows them as written.
 *
 * Only a block whose title or description holds a reference has one, or
 * a display block whose props do, or a block whose shown props do
 * (`ShownProps` in the block contract), or one whose view is sent its
 * forms' values (`values`), or one that has a show condition or is
 * written inside a block that has one (`hidden`), or, in a trusted
 * session, one whose view data the engine reads (`viewData`), or a task
 * that runs a script (`nextRun`), or, in a trusted session, a task that
 * renders its output once a run of it ended, a reset after it too (`nextFiles`). Any other block shows them as `DocumentBlock` has
 * them, which never changes while the document doesn't.
 */
export const ShownView = Schema.Struct({
  /**
   * The block's place in `DocumentView.blocks`, since a display block may
   * have no id. A reload's `DocumentChanged` renews every place.
   */
  index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  /**
   * With `description`, its tree, filled (`DocumentBlock.descriptionTree`),
   * each value text in it, never markdown. Absent when it nests too deep
   * to draw, or is longer than `MAX_BLOCK_MARKDOWN_CHARS` as written, and
   * then the window shows `description`, not the block's tree. Absent for
   * a configured display block, whose view draws its own markdown props.
   */
  descriptionTree: Schema.optionalKey(TreeNode),
  /**
   * `DocumentBlock.props`, filled: a display block's every prop, but those
   * it keeps as written (`DisplayBlock.asWritten`), which stay so; another
   * block's shown props (`ShownProps`), each encoded with its own schema:
   * what its view draws in their place. Absent for a block whose props
   * show nothing that reads a value.
   */
  props: Schema.optionalKey(Schema.Json),
  /**
   * With `props`, for a block that names markdown props: their trees,
   * filled (`MarkdownTrees`), which its view draws in place of
   * `DocumentBlock.markdown`'s. Absent when `props` is: props their schema
   * refuses filled show as written, their trees too.
   */
  markdown: Schema.optionalKey(MarkdownTrees),
  /**
   * The values of the forms the block's `inputsId` names, by field name,
   * for a block whose `viewValues(props)` is true (the block contract's
   * DisplayBlock and FormBlock), which its view hands on: a later form's
   * field wins, a sensitive value is `<redacted>` (empty when empty, as a
   * fill shows it), and a field that holds no value is left out. Absent
   * for any other block, and for one that reads no form.
   */
  values: Schema.optionalKey(Schema.Record(Schema.String, FieldValue)),
  /**
   * The block doesn't show now: its show condition (`DocumentBlock.showWhen`)
   * doesn't hold, or a block it is written inside is hidden. A task that
   * runs is never hidden by its own condition, only by a block around it.
   * Hiding changes nothing else: its status, values, outputs and run stay,
   * and a window keeps it, drawn hidden, so it shows as it was. A hidden
   * task can't be started (`Refusal`'s `Hidden`). Absent: it shows.
   */
  hidden: Schema.optionalKey(Schema.Literal(true)),
  /**
   * What the block reads for its view (`ViewDataView`), for a block that
   * declares it, without configuration errors, in a trusted session: before
   * trust a read could run the runbook's code, so there is none.
   */
  viewData: Schema.optionalKey(ViewDataView),
  /**
   * What the task's next run would run (`NextRun`), for a task whose props
   * give it a script, trusted or not. A sensitive value in its `env` is
   * `Hidden`, never `<redacted>` text.
   */
  nextRun: Schema.optionalKey(NextRun),
  /**
   * Where the engine is with what the task's next run would write
   * (`NextFilesState`), for a task that renders its output, in a trusted
   * session, once a run of it has ended, while none runs and nothing
   * keeps it from running: a field it reads empty or invalid, a block it
   * waits for not done. A reset after such a run keeps them: the files the
   * run wrote are still in the output folder, so the block's next run is
   * an Update of them.
   */
  nextFiles: Schema.optionalKey(NextFilesState),
}).check(
  Schema.makeFilter((shown: { readonly props?: unknown; readonly markdown?: unknown }) =>
    shown.markdown === undefined || shown.props !== undefined
      ? undefined
      : "Expected markdown trees only with the props they are of.",
  ),
)
export type ShownView = typeof ShownView.Type

/**
 * A file of a runbook the person chose to trust until it changed, which
 * changed since: by its path relative to the runbook's folder, the
 * runbook itself by its file name. A non-empty list names its element
 * twice, so it carries an identifier: a JSON Schema of a session's trust
 * holds it once, in its `$defs`.
 */
export const TrustChange = Schema.Struct({
  /**
   * The path as one line: each invisible character, tab and line break in
   * it written as its mark (`markedOneLine`), so none reorders the line or
   * hides in it, then cut to `LIMITS.maxTrustChangePathChars` with an
   * ellipsis, never inside a mark.
   */
  path: Schema.NonEmptyString.check(Schema.isMaxLength(LIMITS.maxTrustChangePathChars)),
  /** Named by a block now and not then, changed, or named then and not now. */
  change: Schema.Literals(["added", "changed", "removed"]),
}).annotate({ identifier: "TrustChange" })
export type TrustChange = typeof TrustChange.Type

/** What changed in a runbook since the person chose to trust it until it changed. */
export const TrustChanges = Schema.Union([
  /**
   * `files`, the runbook first if it changed, then the files its blocks
   * name in path order, at most `LIMITS.maxTrustChanges`; `more` counts
   * the rest.
   */
  Schema.TaggedStruct("Named", {
    files: Schema.NonEmptyArray(TrustChange).check(Schema.isMaxLength(LIMITS.maxTrustChanges)),
    more: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  /**
   * The runbook's hash changed and no file's did, as when another version
   * of Runbooks hashed it: Runbooks can't say which file changed.
   */
  Schema.TaggedStruct("Unnamed", {}),
])
export type TrustChanges = typeof TrustChanges.Type

/**
 * `hash` is the one trust is, or would be, granted for: that of the
 * document the session holds now (`DocumentView.hash`). A reload keeps the
 * session's trust, granted now for the new hash, which `TrustChanged`
 * carries. Only a hash a person trusted (`TrustSession`), or chose with
 * `ReloadFiles` over a document they trusted or chose, is saved as
 * trusted: opening the runbook again after the watcher reloaded it asks
 * again, even once a block's files were taken since.
 *
 * A person may also trust a runbook until it changes (`TrustSession`'s
 * `remember`): Runbooks remembers its path and hash, and a session that
 * opens on that path holding that hash is trusted at once, a new one or
 * one an agent opens too.
 */
export const TrustState = Schema.Union([
  Schema.Struct({
    trusted: Schema.Literal(true),
    hash: ContentHash,
    /**
     * Present when the person chose to trust the runbook, as the session
     * holds it, until it changes: the session opened trusted for that
     * choice, or the person trusted it with `remember`.
     */
    remembered: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({
    trusted: Schema.Literal(false),
    hash: ContentHash,
    /**
     * Present when the person chose to trust this runbook until it
     * changed, and it has: what changed since, which the person reads
     * before they trust it again.
     */
    changed: Schema.optionalKey(TrustChanges),
  }),
])
export type TrustState = typeof TrustState.Type

export const SessionSummary = Schema.Struct({
  session: SessionId,
  /**
   * What the person calls the session, as `elegant-elephant`: the engine
   * names each session it starts, a resumed session keeps its name, and no
   * two saved or open sessions share one. `RenameSession` changes it.
   */
  name: Schema.String,
  /** The runbook file. */
  path: Schema.String,
  title: Schema.optionalKey(Schema.String),
  blocks: Schema.Int,
  /** Who sent the `OpenSession` that opened it, as its transport says (`Caller`). */
  openedBy: Origin,
  /**
   * Its runbook is a remote source's clone (`LaunchRunbook`'s `remote`),
   * which the next open of that source clones into another folder: its
   * trust can't be kept until it changes, so the window doesn't offer to,
   * and the engine keeps none (`TrustSession`'s `remember`).
   */
  remote: Schema.optionalKey(Schema.Literal(true)),
})
export type SessionSummary = typeof SessionSummary.Type

/**
 * The session the window shows, of `sessions` as `ListSessions` lists
 * them (in the order they were opened or answered): the last one a person
 * opened, or undefined when a person opened none. An agent's sessions are the
 * agent's: the window doesn't show them, and closing or replacing the
 * shown runbook leaves them open. Today's app had no agent tool that opens
 * a runbook, so its window always showed the person's runbook; this keeps
 * that. Main's Close Runbook and in-place open, and the window's page,
 * each ask it, so they agree on one session.
 */
export const shownSession = (
  sessions: ReadonlyArray<SessionSummary>,
): SessionSummary | undefined => {
  for (let index = sessions.length - 1; index >= 0; index--) {
    const session = sessions[index]!
    if (session.openedBy === "person") return session
  }
  return undefined
}

/**
 * Why part of a saved session was not restored. Each block a problem names
 * starts over in that part; the rest of the session is as it was left.
 */
export const ResumeProblem = Schema.Union([
  /**
   * A Runbooks older than this one saved the runs of `blocks`, in
   * saved-session version `version`. Their form values and credentials were
   * kept, and their runs were not.
   */
  Schema.TaggedStruct("OlderVersion", { version: Schema.Int, blocks: Schema.Array(BlockId) }),
  /** A newer Runbooks saved what `blocks` hold, in saved-session version `version`, which this one does not read. */
  Schema.TaggedStruct("NewerVersion", { version: Schema.Int, blocks: Schema.Array(BlockId) }),
  /**
   * The runbook, or a file it names, changed since the session was saved. A
   * session that was trusted is untrusted until the person trusts it again,
   * and the runs of `blocks`, whose runbook or files changed, were not kept.
   */
  Schema.TaggedStruct("RunbookChanged", { blocks: Schema.Array(BlockId) }),
  /** What `blocks` hold could not be decrypted, as when the system's key changed. */
  Schema.TaggedStruct("Unreadable", { blocks: Schema.Array(BlockId) }),
])
export type ResumeProblem = typeof ResumeProblem.Type

/** The runbook's saved session, which the engine resumed instead of starting one. */
export const Resumed = Schema.Struct({
  /** When the session was last opened or closed before. */
  lastUsed: Schema.DateTimeUtc,
  problems: Schema.Array(ResumeProblem),
  /**
   * When the session was finished (`Finished`), if it was before it was
   * saved: a finished session resumes only when the person picks it
   * (`ResumeSession`), and stays finished.
   */
  finishedAt: Schema.optionalKey(Schema.DateTimeUtc),
})
export type Resumed = typeof Resumed.Type

/**
 * What finished the session: the first of a task that finishes it
 * (`TaskBlock.finishesSession`) to end Done with outcome `success`, or to
 * be marked done by a person (`MarkDone`), whichever came first.
 */
export const Finished = Schema.Struct({
  /** When the run ended, or the person marked the task done. */
  at: Schema.DateTimeUtc,
  block: BlockId,
})
export type Finished = typeof Finished.Type

/**
 * The runbook's most recently used session was finished (`Finished`), so
 * the engine started this one in its place, and did not resume that one.
 */
export const PreviousFinished = Schema.Struct({
  /** When that session finished. */
  at: Schema.DateTimeUtc,
  /** That session's name (`SessionSummary.name`). */
  name: Schema.String,
})
export type PreviousFinished = typeof PreviousFinished.Type

/**
 * Why a session that reloads its runbook when it is saved holds the
 * runbook it had, not the one on disk. Each clears when the session takes
 * the runbook on disk (`DocumentChanged`), or the runbook on disk is the
 * one it holds again.
 */
export const ReloadHeld = Schema.Union([
  /** Nothing reloads while a block runs: these are running. It reloads once none is. */
  Schema.TaggedStruct("Running", { blocks: Schema.NonEmptyArray(BlockId) }),
  /** The runbook on disk has an error that refuses it, as `OpenResult.Invalid` says. */
  Schema.TaggedStruct("Invalid", {
    errors: Schema.NonEmptyArray(ConfigError),
    warnings: Schema.Array(ConfigWarning),
  }),
  /** The runbook on disk could not be read, as `RunbookUnreadable` says. */
  Schema.TaggedStruct("Unreadable", { message: Schema.String }),
])
export type ReloadHeld = typeof ReloadHeld.Type

/**
 * Why a session in a mode that watches (`notice`, `runbook`,
 * `runbookAndFiles`) watches nothing on disk: the system refused a watch,
 * as Linux does past its limit on file watches. From then on, saving the
 * runbook or a file it names shows nothing: no block says its files
 * changed, and nothing reloads. It lasts until the session closes.
 * `message` says why, and what to do.
 */
export const Unwatched = Schema.Struct({ message: Schema.String })
export type Unwatched = typeof Unwatched.Type

/**
 * Why the session is not saved now: the sessions database refused a save.
 * The session saves what was refused again at its next change, and once
 * more as it closes. Until a save succeeds, opening the runbook again
 * brings the session back as it was last saved, and closing the app, if
 * that last save fails too, loses what changed since. `message` says why.
 * It clears once a save succeeds, or once nothing refused needs a save. A
 * new name the database refuses, as one another Runbooks took, is not one:
 * the session keeps the name it saved, and the rest is saved.
 */
export const NotSaved = Schema.Struct({ message: Schema.String })
export type NotSaved = typeof NotSaved.Type

export const SessionView = Schema.Struct({
  // Who opened it, and whether its runbook is remote, are the list's to say, not the view's.
  ...Struct.omit(SessionSummary.fields, ["openedBy", "remote"]),
  /**
   * The last event this view reflects, for a client to pass `Events` as
   * `after`: it then gets every change after the view and none it holds.
   * Absent while neither the session nor one it resumes has logged an
   * event, so `Events` starts at the first.
   */
  sequence: Schema.optionalKey(Sequence),
  trust: TrustState,
  blocks: Schema.Array(BlockSummary),
  /**
   * What each block that reads values in its shown text shows now, in
   * document order. Each `ShownChanged` then replaces its block's.
   */
  shown: Schema.Array(ShownView),
  warnings: Schema.Array(ConfigWarning),
  /** Present when the engine resumed the runbook's saved session. */
  resumed: Schema.optionalKey(Resumed),
  /** Present when the engine started this session because the runbook's last one was finished. */
  previousFinished: Schema.optionalKey(PreviousFinished),
  /** Present while the session holds back a reload of its runbook: why. */
  reloadHeld: Schema.optionalKey(ReloadHeld),
  /** Present once the session watches nothing its watch mode watches: why. */
  unwatched: Schema.optionalKey(Unwatched),
  /** Present while the sessions database refuses what the session saves: why. */
  notSaved: Schema.optionalKey(NotSaved),
  /** Present once a run or a mark finished the session (`SessionFinished`): which block's, and when. */
  finished: Schema.optionalKey(Finished),
})
export type SessionView = typeof SessionView.Type

/** A page of the runbook, as its block names one (`DisplayBlock.page`). */
export const Page = Schema.Struct({
  /** Lower case: the window capitalizes it to start a sentence. */
  noun: Schema.String,
})
export type Page = typeof Page.Type

/**
 * A block's place in `DocumentView.blocks`. Every member of `DocumentBlock`
 * has one, and a nested form its task's too, so it carries an identifier:
 * a JSON Schema of the document holds it once, in its `$defs`.
 */
const Index = Schema.Int.annotate({ identifier: "Index" })

/**
 * What a window is shown of every block in the document, whatever its
 * class or configuration. Of these, only the schemas longer than a
 * reference to them carry an identifier (`Index`, `Span`).
 */
const placedBlock = {
  /** Its place in `DocumentView.blocks`. The tree's `block` node for it holds the same index. */
  index: Index,
  /** The MDX tag as written, which may be an alias. */
  tag: Schema.String,
  /** The registry block the tag resolves to. */
  block: Schema.String,
  /** Normalized, as `BlockSummary.block`. Absent only for a display block written without one. */
  id: Schema.optionalKey(BlockId),
  /**
   * The id as the author wrote it, where it differs from `id`: hyphens kept
   * (`check-git` for `check_git`). The window shows and copies the id as
   * written. Absent: `id` is as written.
   */
  idAsWritten: Schema.optionalKey(Schema.String),
  /** Where the block is written in the runbook. */
  span: Span.annotate({ identifier: "Span" }),
  /**
   * Shared props the block's frame shows: its header, and whether it folds
   * once done. The title and description are as written: one that reads
   * values shows filled (`SessionView.shown`).
   */
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  /**
   * The description, which the author writes as markdown, as the tree the
   * window walks (`markdownTree`), as a field's description is: absent
   * with no description, and when it nests too deep to draw or is longer
   * than `MAX_BLOCK_MARKDOWN_CHARS`, which the window shows as its text.
   * Absent for a configured display block, which draws no description
   * under a header: its view draws its own markdown props (`markdown`).
   */
  descriptionTree: Schema.optionalKey(TreeNode),
  autoCollapse: Schema.optionalKey(Schema.Boolean),
}

/**
 * For a page of the runbook, its block's page (`DisplayBlock.page`): the
 * block is a page block written at the top of the runbook. A misconfigured
 * one is a page too, as its block and where it is written make it, not its
 * props: an untitled one is named by its noun and its number, and an
 * author who fixes its title renumbers no page. Absent for every other
 * display block, a page block written inside another (`nestedPage`) among
 * them. Only a display block has the key.
 */
const pageKey = { page: Schema.optionalKey(Page.annotate({ identifier: "Page" })) }

/**
 * For a task whose block names one, for an alias its block's
 * (`TaskBlock.icon`): the picture its frame draws while it hasn't run, a
 * misconfigured one's too, as what is wrong is its props, not its block.
 * Absent for a task whose block names none. Only a task has the key.
 */
const iconKey = { icon: Schema.optionalKey(IconName) }

/**
 * The keys a configured block carries beside every block's, for the
 * classes that have each (`DocumentBlock`).
 */
const configuredKeys = {
  /**
   * For a form that is a task's own, written in the task's markdown
   * children: the task's index. The window draws it inside the task, with
   * no header and no Submit, since the task's run is what uses its values.
   * Such a form is no progress step: its task is.
   */
  nestedIn: Index,
  /**
   * For a task whose run finishes the session, for an alias its block's
   * (`TaskBlock.finishesSession`): a run makes it a done step only by a
   * clean success, which is what finishes the session. A person's mark
   * finishes it too (`MarkDone`).
   */
  finishesSession: Schema.optionalKey(Schema.Literal(true)),
  /**
   * For a task whose block folds parts of its frame, for an alias its
   * block's (`TaskBlock.folds`): its form and its run button, once a run
   * is done with a pass and findings, and through a run started from
   * there, its outputs, from the start, and its log, which a run doesn't
   * open, with the room of what a run adds held until it does. Absent: none.
   */
  folds: Schema.optionalKey(Schema.NonEmptyArray(TaskFold)),
  /**
   * For a task that names its messages, for an alias its block's
   * (`TaskBlock.messages`): which of its props says how its run stands,
   * by status. Their text is in `props`, or filled in `ShownView.props`,
   * and their trees in `markdown`.
   */
  messages: Schema.optionalKey(TaskMessages),
  /**
   * For a task whose question's choices do more than its block's effects,
   * for an alias its block's (`Choice.effects` in the block contract): each
   * such choice's label and effects, in the block's order, which the trust
   * prompt lists as what the block may do if the person chooses it. Absent:
   * none does.
   */
  choiceEffects: Schema.optionalKey(
    Schema.NonEmptyArray(Schema.Struct({ label: Schema.String, effects: ChoiceEffects })),
  ),
  /**
   * For a block that declares view data, for an alias its block's: what a
   * read of it may do, in the trust prompt's words after "may"
   * (`ViewData.does` in the block contract). The engine reads it only in a
   * trusted session (`ShownView.viewData`), so the block waits for trust, a
   * display one too, and the trust prompt lists it.
   */
  viewDataDoes: Schema.optionalKey(Schema.String),
  /**
   * The block's own props, encoded with its own schema after alias locks:
   * what the author wrote. Sent whole for a display block, and for a task
   * with no form of its own. Any other block's props can hold a default
   * the engine hides (a sensitive field's, a secret sign-in field's), so
   * its view draws from `BlockView.fields` or `BlockView.credential`
   * instead, and is sent only the props its block shows (`ShownProps` in
   * the block contract), picked, when the author wrote one. A block whose
   * shown props read values draws `ShownView.props`.
   */
  props: Schema.optionalKey(Schema.Json),
  /**
   * For a block that names markdown props, a display block's or those it
   * shows, their trees as written (`MarkdownTrees`), which its view
   * draws, or `ShownView`'s when its props read values. Only with
   * `props`, which hold their text.
   */
  markdown: Schema.optionalKey(MarkdownTrees.annotate({ identifier: "MarkdownTrees" })),
  /**
   * The files a task runs as scripts (the `File` sources of its block's
   * `scripts(props)`), in its block's order: names only, never their text,
   * which `GetScriptFiles` reads. Absent for a task with none. An inline
   * script, such as Command's `command`, is in `props`.
   */
  scriptFiles: Schema.optionalKey(Schema.Array(RunbookPath)),
  /**
   * When it shows (`ShowCondition`): a display block's, from its props, or
   * a task's `showWhenBlock`. Whether it holds now is `ShownView.hidden`.
   * In instruction mode nothing runs, so a window shows every block, the
   * condition said above it (`describeShowCondition`). Absent: always.
   */
  showWhen: Schema.optionalKey(ShowCondition.annotate({ identifier: "ShowCondition" })),
}

/**
 * What its block declares it may do to the machine, for an alias its
 * block's: what trusting the session lets it do, which the trust prompt
 * lists. A display or form block declares nothing (`effects: []` in the
 * block contract).
 */
const effectsKey = { effects: Schema.Array(MachineEffect).annotate({ identifier: "Effects" }) }
const noEffects = { effects: Schema.Tuple([]) }

/**
 * An id comes as written only beside an id it differs from. Every block of
 * the document may have one, whatever its class, so it is checked on the
 * union, not left to a member.
 */
const asWrittenProblem = (block: { readonly id?: BlockId; readonly idAsWritten?: string }) =>
  block.idAsWritten !== undefined && (block.id === undefined || block.idAsWritten === block.id)
    ? "Expected idAsWritten only beside an id it differs from."
    : undefined

/**
 * Whether it is a progress step: a form, task or credential block, but a
 * task's own form (`nestedIn`). A display block never is, nor is a
 * misconfigured one.
 */
const stepKey = <B extends boolean>(step: B) => ({ step: Schema.Literal(step) })

/** A misconfigured block's errors, which both its members have, so they carry an identifier. */
const errorsKey = {
  errors: Schema.NonEmptyArray(ConfigError).annotate({ identifier: "ConfigErrors" }),
}

/** A configured block's `markdown` is of its `props`. */
const markdownWithProps = Schema.makeFilter(
  (block: { readonly props?: Schema.Json; readonly markdown?: MarkdownTrees }) =>
    block.markdown !== undefined && block.props === undefined
      ? "Expected markdown trees only with the props they are of."
      : undefined,
)

/**
 * A block of the document as a window draws it: configured, by its class,
 * each class with only the keys it carries; or misconfigured, with its
 * errors in place of a view.
 */
export const DocumentBlock = everyClass(
  Schema.Union([
    Schema.TaggedStruct("Configured", {
      ...placedBlock,
      class: Schema.Literal("display"),
      ...pageKey,
      ...stepKey(false),
      ...noEffects,
      ...Struct.pick(configuredKeys, ["viewDataDoes", "props", "markdown", "showWhen"]),
    }).check(markdownWithProps),
    Schema.TaggedStruct("Configured", {
      ...placedBlock,
      class: Schema.Literal("form"),
      ...stepKey(true),
      ...noEffects,
      ...Struct.pick(configuredKeys, ["viewDataDoes", "props", "markdown"]),
    }).check(markdownWithProps),
    Schema.TaggedStruct("Configured", {
      ...placedBlock,
      class: Schema.Literal("form"),
      ...stepKey(false),
      ...noEffects,
      ...Struct.pick(configuredKeys, ["nestedIn", "viewDataDoes", "props", "markdown"]),
    }).check(markdownWithProps),
    Schema.TaggedStruct("Configured", {
      ...placedBlock,
      class: Schema.Literal("task"),
      ...iconKey,
      ...stepKey(true),
      ...effectsKey,
      ...Struct.pick(configuredKeys, [
        "finishesSession",
        "folds",
        "messages",
        "choiceEffects",
        "viewDataDoes",
        "props",
        "markdown",
        "scriptFiles",
        "showWhen",
      ]),
    }).check(markdownWithProps),
    Schema.TaggedStruct("Configured", {
      ...placedBlock,
      class: Schema.Literal("credential"),
      ...stepKey(true),
      ...effectsKey,
      ...Struct.pick(configuredKeys, ["props", "markdown"]),
    }).check(markdownWithProps),
    /**
     * The block's configuration has errors: the parser's, then those the
     * engine found when the session opened, as a form it could not read. Its
     * status is `Misconfigured`, and a window shows these in place of its view.
     */
    Schema.TaggedStruct("Misconfigured", {
      ...placedBlock,
      class: Schema.Literal("display"),
      ...pageKey,
      ...errorsKey,
    }),
    Schema.TaggedStruct("Misconfigured", {
      ...placedBlock,
      class: Schema.Literal("task"),
      ...iconKey,
      ...errorsKey,
    }),
    Schema.TaggedStruct("Misconfigured", {
      ...placedBlock,
      class: Schema.Literals(["form", "credential"]),
      ...errorsKey,
    }),
  ]).check(Schema.makeFilter(asWrittenProblem)),
)
export type DocumentBlock = typeof DocumentBlock.Type

/**
 * The session's runbook as a window renders it. It changes only when the
 * session reloads the runbook (`DocumentChanged`): it holds what the person
 * trusts, as written. What a block shows filled is the session's
 * (`SessionView.shown`).
 */
export const DocumentView = Schema.Struct({
  /**
   * The hash of what it holds: the runbook, and each file a block names.
   * The one a window that draws it sends `TrustSession`.
   */
  hash: ContentHash,
  /** The front matter's title. */
  title: Schema.optionalKey(Schema.String),
  /**
   * The mdast root, as JSON. Each block is a `{ type: "block", index }`
   * node, holding its markdown children for a block that takes them.
   */
  tree: TreeNode,
  /** Every block, in document order: `blocks[i].index` is `i`. */
  blocks: Schema.Array(DocumentBlock),
  warnings: Schema.Array(ConfigWarning),
})
export type DocumentView = typeof DocumentView.Type

// ---------------------------------------------------------------------------
// Results: expected outcomes, as closed unions
// ---------------------------------------------------------------------------

/** The runbook opened in a session (`OpenResult`): the session as it is now. */
export const Opened = Schema.TaggedStruct("Opened", { session: SessionView })

export const OpenResult = Schema.Union([
  Opened,
  /**
   * The runbook has an error that refuses it (`RunbookErrorCode`): it does
   * not parse, would run code, uses a block this version lacks, or needs
   * another version. `errors` holds the first `MAX_ERRORS` errors found,
   * those that refuse it among them, and one that counts the rest. Nothing
   * was started.
   * A runbook whose errors are all in blocks opens, those blocks `Misconfigured`.
   */
  Schema.TaggedStruct("Invalid", {
    errors: Schema.NonEmptyArray(ConfigError),
    warnings: Schema.Array(ConfigWarning),
  }),
])
export type OpenResult = typeof OpenResult.Type

export const TrustResult = Schema.Union([
  Schema.TaggedStruct("Trusted", {}),
  /** The runbook or a file it names changed since the person saw it. Nothing was trusted. */
  Schema.TaggedStruct("HashChanged", { current: ContentHash }),
])
export type TrustResult = typeof TrustResult.Type

/**
 * What keeps the block from starting, as its `Blocked` status says. An
 * agent's run also waits for each form it reads that is not yet
 * Submitted, whose readers get its starting values: `WaitingFor { block:
 * <the form>, capability: "values" }`, which the block's status, the same
 * for everyone, does not show. So does an agent's SignIn or Confirm of a
 * credential block (`ActResult`'s `Refused`).
 */
const BlockedRefusal = Schema.TaggedStruct("Blocked", { by: Schema.NonEmptyArray(Blocker) })

export const Refusal = Schema.Union([
  BlockedRefusal,
  /** The block's own fields are empty or invalid. */
  Schema.TaggedStruct("NeedsInput", { fields: Schema.Array(Schema.String) }),
  /** An agent has not set or confirmed every field of a form the block reads. */
  Schema.TaggedStruct("NeedsReview", {
    form: BlockId,
    fields: Schema.Array(FieldView),
    unreviewed: Schema.NonEmptyArray(Schema.String),
  }),
  Schema.TaggedStruct("AlreadyRunning", {}),
  /**
   * The task passed, and a run of it after a pass does nothing more
   * (`TaskBlock.staysDone`, as a Finish with no final check): it runs again
   * once reset.
   */
  Schema.TaggedStruct("AlreadyDone", {}),
  /** The block's configuration has errors (its document node's `errors`), so it never runs. */
  Schema.TaggedStruct("Misconfigured", {}),
  /**
   * The task is hidden now (`ShownView.hidden`), so it doesn't start until
   * it shows: its show condition doesn't hold, or a block it is written
   * inside is hidden.
   */
  Schema.TaggedStruct("Hidden", {}),
  /**
   * The run sent a `nextRunVersion` that is not the version of the block's
   * next run now (`ShownView.nextRun`): its script or a value its `env`
   * reads changed since the client showed it, or the block has no next
   * run. Nothing started. Its `nextRun` shows what a run would run now.
   * Checked once nothing else refuses the run, and before an agent's run
   * is asked approval.
   */
  Schema.TaggedStruct("NextRunChanged", {}),
  /**
   * The run replied to the block's question (`Answer.subject`) when the
   * run would meet no question now: what it was about changed, as a
   * GitClone's folder that is gone. Nothing started, and the block's
   * question, if it had one, goes. Run it again: it asks whatever the run
   * meets then.
   */
  Schema.TaggedStruct("QuestionGone", {}),
  /**
   * The run replied to the block's question (`Answer.subject`), and the
   * block's check didn't say in time whether the question still holds.
   * Nothing started, and the block's question stays: answer it again.
   */
  Schema.TaggedStruct("QuestionUnchecked", {}),
  /**
   * The run's answer names a choice the block's question doesn't offer:
   * one the block offers none of, or, in a reply, one the question it asks
   * doesn't. `offered` lists the keys it does, empty for a block that asks
   * none. Nothing started, and the block's question, if it has one, stays.
   */
  Schema.TaggedStruct("NotOffered", { offered: Schema.Array(Schema.String) }),
  /**
   * The run's answer, sent ahead (`ahead: true`), names a choice that does
   * more than its block's effects (`ChoiceView.effects`), as GitClone's
   * Create default branch pushes: such a choice is taken only as a reply to
   * the question that offers it, which the person saw. Nothing started.
   */
  Schema.TaggedStruct("ReplyOnly", {}),
  /**
   * The run sent a `nextFilesVersion` that is not the version of the
   * block's next files now (`NextFiles.version`): something it reads
   * changed since, or the files in its output folder did, which the engine
   * reads again first, or the block has no next files. Nothing was written.
   * Its `nextFiles` shows the next files as they are now, a file a person
   * changed among them, as what the run would write over. Checked as
   * `NextRunChanged` is. An agent's Update that sends no version is
   * checked against the version shown, and refused so while the block
   * shows none rendered (`Rendering`, `Failed`): `WaitForBlock` waits out a
   * render.
   */
  Schema.TaggedStruct("NextFilesChanged", {}),
  /**
   * An agent's Update, a run of a task that renders its output once it
   * ran, while `Settings.confirmAgentRuns` is off: a file it would write
   * over or remove in its output folder is not as the block's last run
   * wrote it. A person changed it since, or that run didn't write it, or
   * Runbooks can't tell, as after a run that was stopped. Nothing was
   * written: only a person writes over a change, once their window shows
   * it among the block's next files, and they can Update there. It names
   * no file and holds nothing of one. With `confirmAgentRuns` on, the
   * person approves the next files they see instead
   * (`Approval.nextFilesVersion`).
   */
  Schema.TaggedStruct("OutputChanged", {}),
])
export type Refusal = typeof Refusal.Type

export const RunResult = Schema.Union([
  Schema.TaggedStruct("Started", { run: RunId }),
  /** A form was submitted: it is done, with no run to follow. */
  Schema.TaggedStruct("Submitted", {}),
  /**
   * An agent's run, while `Settings.confirmAgentRuns` is on: the person is
   * asked to approve it in the window (`Approval`), and it starts if they do.
   * Asked only once nothing refuses it.
   */
  Schema.TaggedStruct("AwaitingApproval", { approval: ApprovalId }),
  Schema.TaggedStruct("Refused", { reason: Refusal }),
  /**
   * Nothing started: the run meets the block's question, about `subject`,
   * and the RunBlock didn't answer it (`answer`), or replied to a question
   * the block no longer asks: one about another subject, or one cancelled,
   * reset, or answered by another client. The block asks the person
   * (`BlockSummary.question`). Answered only once nothing refuses the run,
   * and before an agent's run is asked approval.
   */
  Schema.TaggedStruct("Asked", { subject: QuestionText }),
])
export type RunResult = typeof RunResult.Type

/**
 * Where a credential block is when it does not take an action. A closed set:
 * each `CredentialState` tag, then two for a block with no state.
 *
 * - A credential state's tag: the block is in that state, and that state
 *   does not take the action.
 * - `Blocked`: its lifecycle has not started, because the session is not
 *   trusted or a block it waits for is not done; or its detection waits for
 *   the block one of its sources names, and it takes only CheckAgain.
 * - `Misconfigured`: its configuration has errors (its document node's
 *   `errors`), so it has no lifecycle and takes no action.
 */
const NotAllowedState = Schema.Literals([
  ...CredentialState.members.map((state) => state.fields._tag.schema.literal),
  "Blocked",
  "Misconfigured",
])

export const ActResult = Schema.Union([
  Schema.TaggedStruct("Accepted", {}),
  /**
   * An agent's action of `APPROVED_CREDENTIAL_ACTIONS`, while
   * `Settings.confirmAgentRuns` is on: the person is asked to approve it in
   * the window (`Approval`), and it is taken if they do. Asked only once the
   * block's state takes it and offers what it names.
   */
  Schema.TaggedStruct("AwaitingApproval", { approval: ApprovalId }),
  Schema.TaggedStruct("NotAllowed", { state: NotAllowedState }),
  /**
   * The action names a sign-in method, a level or a target the block does
   * not offer now, in its field `field`. Nothing changed. A null `id` is no
   * target, at a level that is not optional. A Ready block holds no list of
   * a level's targets, so for an `id` it offers none: it lists the level to
   * choose the id, and when the provider cannot, as AWS cannot for keys,
   * whose account and role are fixed, the answer is `ListingFailed` and the
   * block stays Ready.
   */
  Schema.TaggedStruct("NotOffered", {
    field: Schema.Literals(["method", "level", "id", "role"]),
    /**
     * What the action named in `field`: its first 1,024 characters, each
     * invisible one marked, and "…" if there was more. Null for an `id`
     * typed at a level that takes one, which `message` is set for: the text
     * is not echoed, as it may be a token pasted by mistake.
     */
    value: Schema.NullOr(Schema.String),
    offered: Schema.Array(Schema.String),
    /**
     * Why an `id` typed at a level that takes one (`typed`) is not offered:
     * the provider's own words, or what the text breaks. Absent for any
     * other refusal. A level whose targets could not be listed is
     * `ListingFailed`, not this.
     */
    message: Schema.optionalKey(Schema.String),
  }),
  /**
   * A ChangeTarget, or a ChooseTarget on a Ready block, that could not list
   * the targets at `level`: the provider failed, or did not answer. The
   * block stays as it was. `message` is the provider's words, redacted of
   * secrets, cut to a page and with each invisible character marked, as
   * any of its words in a state.
   */
  Schema.TaggedStruct("ListingFailed", { level: Schema.String, message: Schema.String }),
  /**
   * A ChangeTarget, a ChooseTarget on a Ready block, or a SignInTo, while a
   * run that uses the block's login is running (`by`, the runs in the
   * runbook's order): the target the login selects is not moved under a
   * run. A first choice, before the block is Ready, is not refused so. Asked
   * once the block's state takes the action and offers what it names,
   * before an approval, and again once the provider has answered a call the
   * action waited for, for a run that started meanwhile. Nothing changed;
   * take it again once they end.
   */
  Schema.TaggedStruct("InUse", { by: Schema.NonEmptyArray(BlockId) }),
  /**
   * An agent's SignIn or Confirm while a form the block's `inputsId` names
   * is not yet Submitted: its request was made from the form's starting
   * values. `reason` names the first such form, as RunBlock's refusal of an
   * agent's run does, in the same shape. Asked once the block's state takes
   * the action and offers what it names, before an approval. A person's
   * action, and an agent's of any other kind, is not refused so.
   */
  Schema.TaggedStruct("Refused", { reason: BlockedRefusal }),
])
export type ActResult = typeof ActResult.Type

export const SetValuesResult = Schema.Struct({
  /**
   * Field errors after the values were entered, by field name, once the
   * renders it waited for ended: a field still `rendering` has none yet.
   */
  errors: Schema.Record(Schema.String, Schema.String),
  /**
   * Values not entered, and why, by field name: an unknown or read-only
   * field, or a part a field's template does not have.
   */
  rejected: Schema.Record(Schema.String, Schema.String),
  /** Fields an agent has still not set or confirmed. */
  unreviewed: Schema.Array(Schema.String),
  /**
   * The form's fields the renderer still rendered when it answered:
   * renders it did not wait for, and those past
   * `LIMITS.maxRenderWaitMillis`. What each comes to, and any error, come
   * in a later `FieldsChanged`. Absent when none renders.
   */
  rendering: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * The last event the session had logged once the values were entered: the
   * last they logged, or, when they changed nothing, the last before them.
   * Absent while the session has logged none.
   */
  sequence: Schema.optionalKey(Sequence),
})
export type SetValuesResult = typeof SetValuesResult.Type

/**
 * What `EnterOutputs` did not enter, each output by the block and key its
 * reference names, and why: `notRead`, the block's `env` reads no such
 * output; `tooLarge`, what the block holds entered would come to more than
 * `LIMITS.maxValuesChars` characters as JSON, so nothing the call sent is
 * entered.
 */
export const EnterOutputsResult = Schema.Struct({
  rejected: Schema.Array(
    Schema.Struct({
      block: BlockId,
      key: Schema.String,
      reason: Schema.Literals(["notRead", "tooLarge"]),
    }),
  ),
})
export type EnterOutputsResult = typeof EnterOutputsResult.Type

/**
 * What CancelBlock did: `cancelled` what it names, or, with nothing to
 * cancel, `notRunning`; or, sent for a question about a subject
 * (`CancelBlock.subject`), `notAsked`: the block asks no question about
 * that subject now, and nothing changed.
 */
export const CancelResult = Schema.Literals(["cancelled", "notRunning", "notAsked"])
export type CancelResult = typeof CancelResult.Type

/** A session the engine saved, as the Sessions dialog lists it. */
export const SavedSessionSummary = Schema.Struct({
  session: SessionId,
  /** What the person calls it (`SessionSummary.name`). */
  name: Schema.String,
  /** Its runbook's path. */
  path: Schema.String,
  createdAt: Schema.DateTimeUtc,
  /** When it was last opened or closed. */
  usedAt: Schema.DateTimeUtc,
  /** When a run or a mark finished it (`Finished`), if one did. */
  finishedAt: Schema.optionalKey(Schema.DateTimeUtc),
  /** Whether it is open now. */
  open: Schema.Boolean,
  /** Whether its runbook's file is there: one that is not can't be opened. */
  runbookFound: Schema.Boolean,
})
export type SavedSessionSummary = typeof SavedSessionSummary.Type

export const SavedSessions = Schema.Struct({
  /** The most recently used first, at most `LIMITS.maxSavedSessions`. */
  sessions: Schema.Array(SavedSessionSummary),
  /** Whether more are saved than `sessions` lists. */
  more: Schema.Boolean,
})
export type SavedSessions = typeof SavedSessions.Type

export const ResumeResult = Schema.Union([
  ...OpenResult.members,
  /**
   * An agent has the session open (`SessionSummary.openedBy`), so the
   * person's window does not take it over: nothing opened or closed.
   */
  Schema.TaggedStruct("SessionOpen", {}),
])
export type ResumeResult = typeof ResumeResult.Type

export const DeleteResult = Schema.Union([
  /** Its saved state is gone, and its folder is in the system's trash. */
  Schema.TaggedStruct("Deleted", {}),
  /**
   * It is open, or another command is opening it or deleting it now, so
   * nothing was deleted: close it, or switch to another, first. One being
   * opened is open once that command ends, and so is answered as one open.
   */
  Schema.TaggedStruct("SessionOpen", {}),
  /** Its folder could not be moved to the trash, as `message` says, so nothing was deleted. */
  Schema.TaggedStruct("NotTrashed", { message: Schema.String }),
])
export type DeleteResult = typeof DeleteResult.Type

export const LaunchResult = Schema.Union([
  ...OpenResult.members,
  /**
   * A launch that names no runbook found no session to resume: none was
   * launched from its folder, or none is saved, or the one that was has no
   * runbook file now, or another command is opening, replacing, closing or
   * deleting it now: a launch has no session shown to try again from, so
   * it answers this rather than `SessionBusy`. The window shows its welcome
   * screen, as today's does. So it does when the sessions database can't
   * say, which the engine's log says, rather than `SessionsUnreadable`: a
   * launch has nothing to resume either way, and the person opens a runbook
   * from the welcome screen as from any other.
   */
  Schema.TaggedStruct("NothingToResume", {}),
])
export type LaunchResult = typeof LaunchResult.Type

export const RenameResult = Schema.Union([
  /** The session is called `name` now, as `SessionRenamed` says. */
  Schema.TaggedStruct("Renamed", { name: Schema.String }),
  /**
   * The name is not one a session may have (`sessionNameProblem`):
   * `problem` says why, as a sentence to show the person who typed it.
   */
  Schema.TaggedStruct("NameInvalid", { problem: Schema.String }),
  /** Another saved or open session has the name. */
  Schema.TaggedStruct("NameTaken", {}),
])
export type RenameResult = typeof RenameResult.Type

export const ReloadFilesResult = Schema.Union([
  /**
   * The block took the files at the hash it showed: it runs them from now
   * on, starting over if it had run. `DocumentChanged` says the session's
   * document took them. A trusted session stays trusted, now for the new
   * hash, which `TrustChanged` carries. It is saved trusted for it when a
   * person trusted or chose the document it replaced, not when the
   * watcher reloaded that document: the person read the block's files,
   * not the runbook's edits.
   */
  Schema.TaggedStruct("Reloaded", {}),
  /**
   * The block shows no `filesOnDisk`, or shows them at another hash: the
   * files changed again since the client read the block. Nothing changed;
   * reading the block again shows what is on disk now.
   */
  Schema.TaggedStruct("NotShown", {}),
  /** Nothing reloads while a block runs: these are running. Nothing changed. */
  Schema.TaggedStruct("Running", { blocks: Schema.NonEmptyArray(BlockId) }),
])
export type ReloadFilesResult = typeof ReloadFilesResult.Type

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/**
 * The bounds of `Settings.hiddenInRunbooks`: the most runbooks it keeps, the
 * most keys for one runbook, a key's longest, and the longest runbook path.
 * At its bounds, with every other setting at its longest, the settings stay
 * within the settings file's size for paths in ASCII. Paths and keys of
 * other characters take more bytes, so a hide (`HideInRunbook`) forgets the
 * runbooks hidden in longest ago until the file fits.
 */
export const HIDDEN_LIMITS = { runbooks: 16, keys: 16, keyLength: 64, runbookPath: 1024 } as const

/** A name a display block hides itself under, within its runbook. */
export const HiddenKey = Schema.NonEmptyString.check(Schema.isMaxLength(HIDDEN_LIMITS.keyLength))

const HiddenInRunbooks = Schema.Array(
  Schema.Struct({
    runbook: AbsolutePath.check(Schema.isMaxLength(HIDDEN_LIMITS.runbookPath)),
    /** The key hidden last first. */
    keys: Schema.NonEmptyArray(HiddenKey).check(Schema.isMaxLength(HIDDEN_LIMITS.keys)),
  }),
).check(Schema.isMaxLength(HIDDEN_LIMITS.runbooks))

/**
 * An HTTP or HTTPS proxy, as `http://proxy.example.com:3128`. It may hold no
 * user name or password: every client is shown the settings, and the
 * settings file is not a secret store.
 */
const ProxyUrl = Schema.NonEmptyString.check(
  Schema.isMaxLength(2048),
  Schema.makeFilter((text: string) => {
    if (!URL.canParse(text)) return "Expected a URL, as http://proxy.example.com:3128."
    const url = new URL(text)
    if (url.protocol !== "http:" && url.protocol !== "https:")
      return "Expected an http:// or https:// proxy URL."
    if (url.username !== "" || url.password !== "")
      return "A proxy URL may not hold a user name or password."
    if (url.pathname !== "/" || url.search !== "" || url.hash !== "")
      return "Expected a proxy URL with no path, query or fragment."
    return undefined
  }),
)

/**
 * Every setting, as it applies now: the one a person chose, or its
 * default. The engine holds the only copy. The window, the CLI and MCP read
 * them here, and none keeps one of its own.
 */
export const Settings = Schema.Struct({
  /** The window's colors. */
  theme: Schema.Literals(["light", "dark", "system"]),
  /**
   * The window shows each step's command to copy and run, and the engine
   * runs nothing, for a person and an agent alike: it refuses what
   * `takenInInstructionMode` says with `InstructionModeOn`. It starts
   * no sign-in detection, role check, next-files render or check of a
   * resumed run while the mode is on; each starts once it is off. What was
   * already going goes on.
   */
  instructionMode: Schema.Boolean,
  /** The runbook column's width in pixels, as the person dragged it. Null: the layout's own. */
  runbookWidth: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
  /** On opening a runbook, the window asks what to do with files it generated before. */
  askAboutGeneratedFiles: Schema.Boolean,
  /**
   * A certificate file, PEM or DER, to trust beside the system's, for a
   * network that inspects TLS. A credential provider gets its certificates
   * as main read them (`SystemTrust.caBundleFile`) when it opens.
   */
  caBundleFile: Schema.NullOr(AbsolutePath.check(Schema.isMaxLength(4096))),
  /** The proxy a credential provider connects through. It gets it when it opens. */
  proxy: Schema.NullOr(ProxyUrl),
  /** Agents may drive the app over MCP. */
  agentAccess: Schema.Boolean,
  /**
   * The person approves each run an agent starts, and each credential
   * action an agent takes that uses or forgets a login (`Approval`).
   */
  confirmAgentRuns: Schema.Boolean,
  /**
   * What the person asked a runbook's display blocks not to show again, as
   * "Don't show me this again" asks: by runbook file, the runbook hidden in
   * last first, each with the keys hidden in it. A key hides only in its
   * own runbook. An agent's settings list none: the paths name the
   * runbooks a person opened, and where they keep them.
   */
  hiddenInRunbooks: HiddenInRunbooks,
})
export type Settings = typeof Settings.Type

/** Some settings and their new values. A setting left out keeps the value it has. */
export const SettingsChange = Settings.mapFields(Struct.map(Schema.optionalKey))
export type SettingsChange = typeof SettingsChange.Type

/** The settings file could not be read, or not copied aside. Defaults apply, and a change is refused, so the file stays as it is. */
const Unreadable = Schema.TaggedStruct("Unreadable", { reason: Schema.String })

/**
 * A newer Runbooks wrote the settings file, with settings version
 * `version`. The settings this version knows apply. A change is refused:
 * saving it would lose the ones this version does not know.
 */
const Newer = Schema.TaggedStruct("Newer", { version: Schema.Int })

/** Why the settings shown are not all, or not only, what the settings file holds. */
export const SettingsProblem = Schema.Union([
  Unreadable,
  Newer,
  /**
   * The file is not settings this version reads (`reason`). Defaults apply.
   * It was copied to `keptAt`, and the next change replaces it.
   */
  Schema.TaggedStruct("KeptAside", { reason: Schema.String, keptAt: Schema.String }),
  /**
   * The file's value for `setting` is not one this version takes
   * (`message`), so its default applies. The file keeps the value until a
   * change sets the setting.
   */
  Schema.TaggedStruct("InvalidSetting", { setting: Schema.String, message: Schema.String }),
  /** The file holds `setting`, which this version does not know. Nothing reads it, and the file keeps it. */
  Schema.TaggedStruct("UnknownSetting", { setting: Schema.String }),
])
export type SettingsProblem = typeof SettingsProblem.Type

export const SettingsView = Schema.Struct({
  settings: Settings,
  /** The settings file. */
  file: Schema.String,
  problems: Schema.Array(SettingsProblem),
})
export type SettingsView = typeof SettingsView.Type

export const ChangeSettingsResult = Schema.Union([
  Schema.TaggedStruct("Changed", { settings: SettingsView }),
  /** The settings file cannot be replaced without losing what it holds. Nothing changed. */
  Schema.TaggedStruct("ReadOnly", { problem: Schema.Union([Unreadable, Newer]) }),
])
export type ChangeSettingsResult = typeof ChangeSettingsResult.Type

/**
 * Where agents reach the app over HTTP: its MCP listener, which listens
 * while `Settings.agentAccess` is on. An engine with no listener, as the
 * CLI's, is never listening.
 */
export const AgentListenerView = Schema.Union([
  /** Nothing listens: agent access is off, or the listener has not started yet. */
  Schema.TaggedStruct("NotListening", {}),
  /**
   * Agents reach the app at `url`, with the headers in `headersFile`, the
   * bearer token among them, which a client's `headersHelper` reads.
   */
  Schema.TaggedStruct("Listening", { url: Schema.String, headersFile: Schema.String }),
  /** Agent access is on, but the listener could not start (`reason`): another program holds the port. */
  Schema.TaggedStruct("CannotListen", { reason: Schema.String }),
])
export type AgentListenerView = typeof AgentListenerView.Type

/**
 * The commands that change something, which the window names as what an
 * agent last did (`AgentAction`): MCP's tools for them are the ones not
 * read only (platform-node's contract test checks both). Named here, before
 * the protocol they are in, so the protocol's type does not depend on itself.
 */
export const AGENT_ACTIONS = [
  "OpenSession",
  "CloseSession",
  "SetValues",
  "ConfirmValues",
  "RunBlock",
  "CancelBlock",
  "ResetBlock",
  "ActOnCredential",
] as const

/**
 * What an agent last did that changes something, and the engine took: the
 * command, and the block it named (null for one that names none). Nothing
 * else the agent sent: not a path, a value or an action.
 */
export const AgentAction = Schema.Struct({
  command: Schema.Literals(AGENT_ACTIONS),
  block: Schema.NullOr(BlockId),
})
export type AgentAction = typeof AgentAction.Type

/**
 * Agent access as the app serves it: where agents reach it (`listener`),
 * and `agent`, while an agent sent a command in the last two minutes, with
 * what it last did (`lastAction`), null before it did anything. `agent` is
 * null when none has sent one for two minutes.
 */
export const AgentAccessState = Schema.Struct({
  listener: AgentListenerView,
  agent: Schema.NullOr(Schema.Struct({ lastAction: Schema.NullOr(AgentAction) })),
})
export type AgentAccessState = typeof AgentAccessState.Type

// ---------------------------------------------------------------------------
// Faults
// ---------------------------------------------------------------------------

export class UnknownSession extends Schema.TaggedError<UnknownSession>()("UnknownSession", {
  session: Schema.String,
}) {}

/**
 * Another command is opening or closing the session `session`, or a reset
 * or a switch is replacing it, now: the command that got this opened and
 * closed nothing. Once the other command ends, the session is open, or
 * closed and saved, so the same command sent again gets an answer of its
 * own.
 */
export class SessionBusy extends Schema.TaggedError<SessionBusy>()("SessionBusy", {
  session: SessionId,
}) {}

export class UnknownBlock extends Schema.TaggedError<UnknownBlock>()("UnknownBlock", {
  session: SessionId,
  block: Schema.String,
}) {}

/** `Events` was asked for the events after a sequence the session has not logged yet. */
export class UnknownSequence extends Schema.TaggedError<UnknownSequence>()("UnknownSequence", {
  session: SessionId,
  after: Sequence,
  /** The sequence the session logs next. */
  next: Sequence,
}) {}

/** The command does not apply to the block's class: running a display block, signing in to a task. */
export class WrongClass extends Schema.TaggedError<WrongClass>()("WrongClass", {
  block: BlockId,
  class: BlockClass,
  expected: Schema.Array(BlockClass),
}) {}

/** Why an agent may not send a command, for a client to branch on. */
export const ForbiddenReason = Schema.Literals([
  /** Every command, while agent access is off (`AgentAccessMiddleware`). */
  "agentAccessOff",
  /** A command in `PERSON_ONLY`. */
  "personOnly",
  /** `OpenSession` with a watch mode that reloads the runbook, keeping its trust. */
  "watchReloads",
  /** `CloseSession` of a session a person opened: an agent closes only one an agent opened. */
  "openedByPerson",
  /** `RunBlock` with an answer whose choice only a person gives (`ChoiceView`'s `personOnly`). */
  "personOnlyChoice",
])
export type ForbiddenReason = typeof ForbiddenReason.Type

/** The caller's origin may not send this command; `reason` says why. */
export class Forbidden extends Schema.TaggedError<Forbidden>()("Forbidden", {
  command: Schema.String,
  origin: Origin,
  reason: ForbiddenReason,
}) {}

/**
 * Instruction mode (`Settings.instructionMode`) is on, so the engine refuses
 * `command`, from a person and an agent alike: it runs nothing, and a
 * sign-in block takes no action. `takenInInstructionMode` says which
 * commands it refuses. Nothing started or changed, and the person turns the
 * mode off for the command to go through.
 */
export class InstructionModeOn extends Schema.TaggedError<InstructionModeOn>()(
  "InstructionModeOn",
  { command: Schema.String },
) {}

export class RunbookUnreadable extends Schema.TaggedError<RunbookUnreadable>()(
  "RunbookUnreadable",
  { path: Schema.String, message: Schema.String },
) {}

export class UnknownApproval extends Schema.TaggedError<UnknownApproval>()("UnknownApproval", {
  approval: Schema.String,
}) {}

/** The settings file could not be written. Nothing changed. */
export class SettingsNotSaved extends Schema.TaggedError<SettingsNotSaved>()("SettingsNotSaved", {
  file: Schema.String,
  message: Schema.String,
}) {}

const SessionError = UnknownSession
const BlockError = Schema.Union([UnknownSession, UnknownBlock])
const ClassError = Schema.Union([UnknownSession, UnknownBlock, WrongClass])
/**
 * `ClassError`, and `InstructionModeOn` for a command that instruction mode
 * refuses (`takenInInstructionMode`).
 */
const RefusedInInstructionModeError = Schema.Union([
  UnknownSession,
  UnknownBlock,
  WrongClass,
  InstructionModeOn,
])
/**
 * `ClassError`, `InstructionModeOn`, and `Forbidden` for an agent's command
 * while agent access is off, which the session checks again as it takes it:
 * one sent as access goes off, after `AgentAccessMiddleware` let it through,
 * starts nothing.
 */
const StartError = Schema.Union([
  UnknownSession,
  UnknownBlock,
  WrongClass,
  Forbidden,
  InstructionModeOn,
])

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/**
 * What a block shows changed, as a value or an output its text reads
 * did: `shown` replaces its block's `SessionView.shown`. It names the
 * block by its place, since a display block may have no id.
 */
export const ShownChanged = Schema.TaggedStruct("ShownChanged", { shown: ShownView })

export const EngineEvent = Schema.Union([
  /** The session's trust, or the hash it is for, changed. */
  Schema.TaggedStruct("TrustChanged", { trust: TrustState }),
  /**
   * The session took its runbook as it is on disk now: watch mode reloaded
   * it, or `ReloadFiles` took files a block names. Only the watcher, in a
   * watch mode the person chose at open, and a person choosing "Reload
   * script" reload a session. `GetDocument` and `GetSession` give it as it
   * is now; `hash` is the new document's.
   *
   * - A block whose id, block, props and files' hashes are as they were
   *   keeps its run or submit, with its log and outputs. Its props here
   *   leave out the shared ones it only shows, `title` and `description`,
   *   and its own it declares cosmetic (the block contract's `cosmetic`),
   *   such as its own `title`. Any other block starts over, and a block
   *   the runbook no longer has goes.
   *   A form keeps the values of the fields it still has, and a credential
   *   block its login, as in a resumed session.
   * - A trusted session stays trusted, now for the new hash, which
   *   `TrustChanged` carries. An untrusted one stays untrusted.
   * - The new hash is saved as trusted only when a person chose it
   *   (`ReloadFiles`) over a document they trusted or chose. After the
   *   watcher reloads, the session stays trusted while it is open, and
   *   what is saved keeps the hash the person trusted, through any
   *   `ReloadFiles` after: opening the runbook again asks again, as
   *   `RunbookChanged`. What blocks keep is saved against the new hash.
   */
  Schema.TaggedStruct("DocumentChanged", { hash: ContentHash }),
  /** `SessionView.reloadHeld` changed: `held` is what it is now, absent when no reload is held. */
  Schema.TaggedStruct("ReloadHeldChanged", { held: Schema.optionalKey(ReloadHeld) }),
  /**
   * The session stopped watching, as `SessionView.unwatched` now says. It
   * comes once, and nothing clears it while the session is open.
   */
  Schema.TaggedStruct("Unwatched", { message: Schema.String }),
  /**
   * `SessionView.notSaved` changed: `notSaved` is what it is now, absent
   * once a save succeeds again. It comes when the session's first save
   * after a successful one fails, when why changes, and when a save
   * succeeds after one failed; none comes once the session closes.
   */
  Schema.TaggedStruct("NotSavedChanged", { notSaved: Schema.optionalKey(NotSaved) }),
  Schema.TaggedStruct("BlockStatusChanged", { block: BlockId, status: BlockStatus }),
  /**
   * The block's actions changed while its status stayed as it was: what a
   * client that read its view (`BlockSummary.actions`) offers is no longer
   * what the session takes. A done or failed task can't run while a block
   * it waits for runs, or an `exclusive` block, and can again once that
   * block ends; a task hidden or shown again loses or gains `run`, and one
   * an agent's run awaits approval for, or that asks a question before its
   * run (`question`), gains `cancel`. It comes too when
   * `BlockSummary.runNeedsInput` comes or goes while the actions stay, as
   * a done task's whose field is empty once a block it waits for is not
   * done. A change that moves the status too comes as that
   * `BlockStatusChanged` alone, after which the view has the actions.
   */
  Schema.TaggedStruct("BlockActionsChanged", {
    block: BlockId,
    actions: Schema.Array(BlockAction),
  }),
  /**
   * Batched: the engine sends lines as they arrive, at most a few batches
   * a second, each of at most `LIMITS.maxLogBatchChars`.
   */
  Schema.TaggedStruct("LogLines", {
    block: BlockId,
    run: RunId,
    offset: LogOffset,
    lines: Schema.Array(LogLine),
  }),
  Schema.TaggedStruct("OutputsPublished", {
    block: BlockId,
    outputs: Schema.Record(Schema.String, OutputView),
  }),
  Schema.TaggedStruct("OutputsWithdrawn", { block: BlockId }),
  Schema.TaggedStruct("FieldsChanged", { block: BlockId, fields: Schema.Array(FieldView) }),
  ShownChanged,
  /** What a run just touched. The block's view keeps the run's list. */
  Schema.TaggedStruct("FilesChanged", { block: BlockId, files: Schema.Array(FileChange) }),
  /** The block's `filesOnDisk` changed, came or went: its view has it. */
  Schema.TaggedStruct("FilesOnDiskChanged", { block: BlockId }),
  /**
   * The block's notices changed (`BlockView.notices`): one was posted, or
   * they went. Its view has them. A reload that starts the block over
   * says so with its `DocumentChanged` alone.
   */
  Schema.TaggedStruct("NoticesChanged", { block: BlockId }),
  /**
   * The credential block's lifecycle moved, as lifecycle.ts `TRANSITIONS`
   * allows; its first move is to Detecting.
   */
  Schema.TaggedStruct("CredentialChanged", { block: BlockId, state: CredentialState }),
  /**
   * The credential block's lifecycle stopped, to start over: the request
   * its props make changed, or something blocks it again (the block
   * contract's CredentialBlock). It has no state now, its outputs went, and
   * its next `CredentialChanged` is to Detecting, a new lifecycle's first
   * move. A reload's `DocumentChanged` says as much of every block it
   * starts over.
   */
  Schema.TaggedStruct("CredentialStartedOver", { block: BlockId }),
  Schema.TaggedStruct("ApprovalRequested", { approval: Approval }),
  Schema.TaggedStruct("ApprovalResolved", { approval: ApprovalId, approved: Schema.Boolean }),
  /**
   * The block's question (`BlockSummary.question`) came, changed, or,
   * absent here, went: answered with a run, withdrawn with CancelBlock, or
   * no longer holding. It changes when a run meets another subject, or the
   * same one for another asker (`origin`), as an agent's run meets the
   * person's question.
   */
  Schema.TaggedStruct("QuestionChanged", {
    block: BlockId,
    question: Schema.optionalKey(QuestionView),
  }),
  Schema.TaggedStruct("Warning", { warning: ConfigWarning }),
  /**
   * A person marked the block done, or took the mark off
   * (`BlockSummary.markedDone`, `MarkDone`): `markedDone` is what it is
   * now, absent once the mark went, as a reset takes it too. The block's
   * status moves with neither.
   */
  Schema.TaggedStruct("MarkedDoneChanged", {
    block: BlockId,
    markedDone: Schema.optionalKey(Schema.Literal(true)),
  }),
  /**
   * A run of `block`, or a person marking it done, finished the session
   * (`Finished`), in the step that logs its `BlockStatusChanged` to Done,
   * or its `MarkedDoneChanged`: `SessionView.finished` says so from now
   * on. It comes once: no later run, mark, reset or reload finishes the
   * session again or undoes it. The session stays open, and its blocks
   * still run, but it is not resumed: the runbook's next open starts a new
   * session (`SessionView.previousFinished`).
   */
  Schema.TaggedStruct("SessionFinished", { block: BlockId }),
  /** The session is called `name` now (`RenameSession`). */
  Schema.TaggedStruct("SessionRenamed", { name: Schema.String }),
  Schema.TaggedStruct("SessionClosed", {}),
])
export type EngineEvent = typeof EngineEvent.Type

export const EventEnvelope = Schema.Struct({
  session: SessionId,
  /**
   * Rises by one with each event. A resumed session goes on past every
   * sequence the session it resumes logged, so an `after` from before still
   * holds.
   */
  sequence: Sequence,
  at: Schema.DateTimeUtc,
  event: EngineEvent,
})
export type EventEnvelope = typeof EventEnvelope.Type

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

const session = { session: SessionId }
const block = { session: SessionId, block: BlockId }

/**
 * What a session watches on disk, for its lifetime. A closed set.
 *
 * - `off`: nothing. `runbooks test` opens a runbook so.
 * - `notice`: the files its blocks name. A block whose files change on disk
 *   runs the text the session holds, and says how they changed, until
 *   `ReloadFiles` takes them. The app opens a runbook so without `--watch`.
 * - `runbook`: those, and the runbook. Each time the runbook is saved, the
 *   session reloads it, and each file a block names keeps the text the
 *   session holds (`--watch --disable-live-file-reload`).
 * - `runbookAndFiles`: as `runbook`, but a reload reads each file the
 *   runbook names again too (`--watch`).
 *
 * `runbook` and `runbookAndFiles` reload the session's runbook, and a
 * reload keeps its trust while the session is open (`DocumentChanged`),
 * so only a person chooses one: an agent's `OpenSession` that names one
 * is `Forbidden`.
 *
 * A watch the system refuses ends the session's watching, in every mode
 * that watches: `SessionView.unwatched` says so (`Unwatched`).
 */
export const WatchMode = Schema.Literals(["off", "notice", "runbook", "runbookAndFiles"])
export type WatchMode = typeof WatchMode.Type

export class OpenSession extends Rpc.make("OpenSession", {
  /**
   * The runbook the person chose. Its folder is the session's `runbook`
   * root. `watch`, absent, is `off`.
   */
  payload: { path: AbsolutePath, watch: Schema.optionalKey(WatchMode) },
  success: OpenResult,
  error: Schema.Union([RunbookUnreadable, Forbidden]),
}) {}

/**
 * Closes the session for every client: denies the approvals it holds, stops
 * its runs and ends its events. A person closes any session; an agent only
 * one an agent opened, so it cannot close the person's window or what a
 * person opened for it (`openedByPerson`).
 */
export class CloseSession extends Rpc.make("CloseSession", {
  payload: session,
  error: Schema.Union([UnknownSession, Forbidden]),
}) {}

/**
 * The sessions open in the engine, in the order it opened them, but for a
 * session a launch answers (`LaunchRunbook`), which moves last: the last
 * is the one opened or answered last. `OpenSession` of a runbook that is
 * already open opens another session of it, which comes last.
 */
export class ListSessions extends Rpc.make("ListSessions", {
  success: Schema.Array(SessionSummary),
}) {}

export class GetSession extends Rpc.make("GetSession", {
  payload: session,
  success: SessionView,
  error: SessionError,
}) {}

/**
 * The session's runbook as a window renders it: its markdown, and each
 * block's place, props and configuration errors. It is as large as the
 * runbook and changes only when the session reloads it, so a client asks
 * again only after `DocumentChanged`, where `GetSession` is asked after
 * every change.
 */
export class GetDocument extends Rpc.make("GetDocument", {
  payload: session,
  success: DocumentView,
  error: SessionError,
}) {}

/**
 * Person only. `hash` is the one the person was shown: the `DocumentView.hash`
 * of what the window draws. With `remember`, Runbooks also trusts the
 * runbook until it changes: each session that opens on its path while it
 * holds `hash` is trusted at once (`TrustState`'s `remembered`). Without
 * it, only this session is trusted. A database that refuses to remember
 * leaves the session trusted, its trust not `remembered`, and so does a
 * session on a remote runbook (`SessionSummary`'s `remote`), as its next
 * open is of another clone.
 */
export class TrustSession extends Rpc.make("TrustSession", {
  payload: { ...session, hash: ContentHash, remember: Schema.optionalKey(Schema.Boolean) },
  success: TrustResult,
  error: Schema.Union([UnknownSession, Forbidden]),
}) {}

/**
 * The engine's sessions database could not forget the runbook's trust:
 * `message` says what it could not do, and why. Nothing was forgotten, and
 * the next session that opens on the runbook as the person trusted it is
 * trusted still.
 */
export class TrustNotForgotten extends Schema.TaggedError<TrustNotForgotten>()(
  "TrustNotForgotten",
  { message: Schema.String },
) {}

/**
 * Person only. Forgets that the person trusts the open session's runbook
 * until it changes (`TrustSession`'s `remember`), and the trust each of its
 * saved sessions holds, so the next session that opens on it asks. Its open
 * sessions stay trusted while they are open, no longer `remembered`.
 * `TrustNotForgotten` when the database refuses, and nothing is forgotten.
 */
export class ForgetTrust extends Rpc.make("ForgetTrust", {
  payload: session,
  error: Schema.Union([UnknownSession, Forbidden, TrustNotForgotten]),
}) {}

/**
 * The engine's sessions database could not answer, so the engine can't say
 * which sessions are saved: `message` says what it could not do, and why.
 * The command opened, closed and deleted nothing.
 */
export class SessionsUnreadable extends Schema.TaggedError<SessionsUnreadable>()(
  "SessionsUnreadable",
  { message: Schema.String },
) {}

/**
 * Person only. The sessions the engine saved, open or not, the most
 * recently used first, at most `LIMITS.maxSavedSessions`.
 * `SessionsUnreadable` when the database can't list them.
 */
export class ListSavedSessions extends Rpc.make("ListSavedSessions", {
  success: SavedSessions,
  error: Schema.Union([Forbidden, SessionsUnreadable]),
}) {}

/**
 * Person only. Opens the saved session `session`, as `OpenSession` resumes
 * one, finished or not, in place of the open session `replacing`, which
 * closes once it has opened and stays saved, in `replacing`'s watch mode
 * (`off` with none). A session a person has open already answers its
 * view, and closes `replacing`; one an agent has open answers
 * `SessionOpen`, and closes nothing. Opening it counts as using it: it is
 * the one its runbook resumes next, unless it is finished.
 * `SessionsUnreadable` when the database can't read it, and nothing closes.
 * `UnknownSession` for `session` when it is not saved, or is being deleted
 * now, and for `replacing` when it is not open. `SessionBusy` for either
 * when another command is opening it, or a reset or a switch is replacing
 * it, now, and for `session` when another command is closing it now: one
 * being replaced or closed closes once that command ends. Either way
 * nothing opens or closes.
 */
export class ResumeSession extends Rpc.make("ResumeSession", {
  payload: { ...session, replacing: Schema.optionalKey(SessionId) },
  success: ResumeResult,
  error: Schema.Union([
    UnknownSession,
    SessionBusy,
    RunbookUnreadable,
    Forbidden,
    SessionsUnreadable,
  ]),
}) {}

/**
 * Person only. Starts a new session of the open session's runbook in its
 * place: its blocks as new, an empty folder, no trust. The session closes
 * once the new one has opened, in its watch mode, and stays saved, so the
 * person can switch back to it (`ResumeSession`). The new one takes the
 * folder its launch came from (`LaunchRunbook`'s `launchedFrom`), so a
 * launch there with no runbook resumes it. `UnknownSession` when the
 * session is not open, and `SessionBusy` when another reset or switch is
 * replacing it now: either way nothing opens or closes.
 */
export class ResetSession extends Rpc.make("ResetSession", {
  payload: session,
  success: OpenResult,
  error: Schema.Union([UnknownSession, SessionBusy, RunbookUnreadable, Forbidden]),
}) {}

/**
 * Person only. Deletes a saved session that is not open: its folder goes to
 * the system's trash, its credential provider state is deleted, and so is
 * what it saved. A folder that can't be moved keeps the session.
 * `SessionsUnreadable` when the database can't find it, and nothing is
 * deleted: `UnknownSession` says only that it is not saved.
 */
export class DeleteSavedSession extends Rpc.make("DeleteSavedSession", {
  payload: session,
  success: DeleteResult,
  error: Schema.Union([UnknownSession, Forbidden, SessionsUnreadable]),
}) {}

/**
 * Person only. What a launch of the app opens, for the person who launched
 * it, in `watch` (absent, `off`).
 *
 * - With `path`, that runbook, as `OpenSession` opens it, but for a session
 *   a person has open of it already, with the runbook as the file holds it
 *   now: that session answers, as it is, in `Opened`, and `ListSessions`
 *   lists it last, so the window shows it, and none opens. It is the last
 *   listed of the person's sessions on the runbook that no run or mark finished
 *   (`SessionView.finished`), that is not closing or being replaced, and
 *   whose document hash (`DocumentHash.combined`: the runbook and the files
 *   its blocks name) is the file's. A file changed since a session read it,
 *   or another file written over its path, is none of theirs: the runbook
 *   opens in another session, which reads the file as it is and is trusted
 *   only as any open of that content is, and the launch reloads and trusts
 *   none. A file that can't be read, or parses with errors, opens as
 *   `OpenSession` does, which says why. A session an agent has open is not
 *   the window's to take over (as `ResumeSession`'s `SessionOpen`), so the
 *   runbook opens in another session beside it. An answered session keeps
 *   its watch mode, whatever `watch` says, and its `launchedFrom`; the
 *   session a launch opens or resumes records `launchedFrom`, the folder
 *   the person launched the app from, or keeps the one it had when there is
 *   none (the dock, a shortcut, the home folder, File > Open Runbook...).
 * - Without `path`, the session most recently used of those launched from
 *   `launchedFrom`, or of all saved sessions when there is none: resumed as
 *   it was, or, when a run or a mark finished it, its runbook opened as `OpenSession`
 *   opens it. One the person has open already answers its view, as it is
 *   and where `ListSessions` lists it, unless a reset or a switch is
 *   replacing it, or another command is closing it, now; one an agent has
 *   open is not the window's to take over (as `ResumeSession`'s
 *   `SessionOpen`), so its runbook opens as `OpenSession` opens it, in
 *   another session.
 *   `NothingToResume` when there is none to resume.
 * - `launchedFrom` is at most `LIMITS.maxLaunchFolderLength` characters.
 * - `remote`: `path` is in a clone main made of the remote source it
 *   holds (File > Open from URL…, or a launch that names a URL), at most
 *   `LIMITS.maxRemoteSourceLength` characters. Main sends it through
 *   `redactSourceCredentials`: an http(s) URL and a scheme-less
 *   `user:password@host` lose their whole userinfo, an ssh:// URL keeps its
 *   user and loses its password, an scp-style `git@host:` address keeps its
 *   user, and an `sshkey` parameter loses its value. A `token` parameter and
 *   a `#fragment` are still in it. The clone is in a folder of its own that
 *   main removes as it starts and quits. Each session the engine opens on
 *   that runbook while it runs is remote (`SessionSummary`'s `remote`). The
 *   session a launch answers is one on a clone of that source, whichever
 *   clone it is, whose document is the one the new clone holds. Without
 *   `path`, it is ignored.
 */
export class LaunchRunbook extends Rpc.make("LaunchRunbook", {
  payload: {
    path: Schema.optionalKey(AbsolutePath),
    remote: Schema.optionalKey(
      Schema.String.check(Schema.isMaxLength(LIMITS.maxRemoteSourceLength)),
    ),
    launchedFrom: Schema.optionalKey(
      AbsolutePath.check(Schema.isMaxLength(LIMITS.maxLaunchFolderLength)),
    ),
    watch: Schema.optionalKey(WatchMode),
  },
  success: LaunchResult,
  error: Schema.Union([RunbookUnreadable, Forbidden]),
}) {}

export const SessionFolder = Schema.Struct({
  /**
   * The open session's own folder, named after its id: where its scripts
   * start, where its files are written and its repositories cloned. A
   * remote runbook's session has one too, apart from the clone its runbook
   * is read from.
   */
  folder: AbsolutePath,
})
export type SessionFolder = typeof SessionFolder.Type

/**
 * Person only. The open session's folder, which the window's Copy session
 * directory copies. No client but the window asks for it, so MCP has no
 * tool for it, and an agent's tools stay the baseline's.
 */
export class GetSessionFolder extends Rpc.make("GetSessionFolder", {
  payload: session,
  success: SessionFolder,
  error: Schema.Union([UnknownSession, Forbidden]),
}) {}

/**
 * Person only. Gives the session `name`, as the session's own: a resumed
 * session keeps it, and no other session may take it while this one is
 * saved or open. Its own name again is `Renamed`, and changes nothing.
 */
export class RenameSession extends Rpc.make("RenameSession", {
  payload: { ...session, name: Schema.String },
  success: RenameResult,
  error: Schema.Union([UnknownSession, Forbidden]),
}) {}

/**
 * Every event after `after`, then each new one as it happens. Ends when the
 * session closes, at once for an `after` of its `SessionClosed`. `after` is
 * a sequence the session has logged: a later one is `UnknownSequence`. The
 * session keeps its last `LIMITS.keptEvents` events, within
 * `LIMITS.keptEventChars` characters, so an older `after` (or none) starts
 * from the oldest it keeps, and the jump in `sequence` shows what was
 * dropped.
 */
export class Events extends Rpc.make("Events", {
  payload: { ...session, after: Schema.optionalKey(Sequence) },
  success: EventEnvelope,
  error: Schema.Union([UnknownSession, UnknownSequence]),
  stream: true,
}) {}

/** One page of a session's events. */
export const EventPage = Schema.Struct({
  /** In sequence order, with the same jumps `Events` shows for dropped events. */
  events: Schema.Array(EventEnvelope).check(Schema.isMaxLength(LIMITS.maxEventPage)),
  /**
   * The `after` that reads the page after this one: the last event's
   * sequence, or the `after` asked with when the page is empty. Absent when
   * neither is.
   */
  next: Schema.optionalKey(Sequence),
})
export type EventPage = typeof EventPage.Type

/**
 * The events `Events` gives, one page per call, for a client that holds no
 * stream open, as an MCP tool answers once. It answers at once with the
 * events after `after`, at most `limit` and `LIMITS.maxEventPageChars` of
 * them; when there are none yet, it waits up to `timeoutMillis` for the
 * next, and answers an empty page if none comes. After `SessionClosed` none
 * comes, so it answers at once. `after` is as `Events` takes it.
 */
export class ReadEvents extends Rpc.make("ReadEvents", {
  payload: {
    ...session,
    after: Schema.optionalKey(Sequence),
    limit: Schema.optionalKey(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(1),
        Schema.isLessThanOrEqualTo(LIMITS.maxEventPage),
      ),
    ),
    timeoutMillis: Schema.optionalKey(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(0),
        Schema.isLessThanOrEqualTo(LIMITS.maxWaitMillis),
      ),
    ),
  },
  success: EventPage,
  error: Schema.Union([UnknownSession, UnknownSequence]),
}) {}

export class GetBlock extends Rpc.make("GetBlock", {
  payload: {
    ...block,
    logOffset: Schema.optionalKey(LogOffset),
    logLimit: Schema.optionalKey(LogLimit),
  },
  success: BlockView,
  error: BlockError,
}) {}

/** A file a block runs as a script, as the session holds it. */
export const ScriptFile = Schema.Struct({
  path: RunbookPath,
  /**
   * What it is written in, as its block says (`TaskBlock.scriptLanguage`):
   * the `language` instruction mode's `code` step gives the same script.
   * Command's is the interpreter it runs the script with, from its shebang.
   */
  language: Schema.String,
  /**
   * The author's bytes as the session holds them: the text a run of the
   * block runs, never rendered with values. A `{{ }}` in it is text, and a
   * value reaches the script only through its environment. A file saved on
   * disk since the session read it is not here; the block's `filesOnDisk`
   * shows it, until `ReloadFiles` takes it. At most `LIMITS.maxScriptChars`.
   */
  text: Schema.String.check(Schema.isMaxLength(LIMITS.maxScriptChars)),
})
export type ScriptFile = typeof ScriptFile.Type

export const ScriptFiles = Schema.Struct({
  /**
   * The hash of the document the files are from (`DocumentView.hash`).
   * It covers each file a block names, so one hash holds one text of each
   * file, and a client drops a read whose hash is not the one it draws.
   */
  document: ContentHash,
  /** As `DocumentBlock.scriptFiles` names them, in its order. Empty for a block with none. */
  files: Schema.Array(ScriptFile),
})
export type ScriptFiles = typeof ScriptFiles.Type

/**
 * The text of the files a block runs as scripts, as the session holds them
 * now: what its run would run, which a window shows when the person asks
 * to see the source. A person and an agent may both read them, as they may
 * `GetBlock`. A misconfigured block, which never runs, has none.
 */
export class GetScriptFiles extends Rpc.make("GetScriptFiles", {
  payload: block,
  success: ScriptFiles,
  error: BlockError,
}) {}

/** One part of a path: not empty, not `.` or `..`, and no `/` in it. */
const PATH_PART = String.raw`(?!\.\.?(?:/|$))[^/]+`

/** A file's path in the generated folder, its parts joined with `/` on every system. */
export const GeneratedPath = Schema.NonEmptyString.check(
  Schema.isPattern(new RegExp(`^${PATH_PART}(?:/${PATH_PART})*$`), {
    expected: "a path inside the generated folder, its parts joined with /",
  }),
)

/** What `GetGeneratedFiles` gives of a file's bytes. */
export const GeneratedContent = Schema.Union([
  /** Its text, read as UTF-8. */
  Schema.TaggedStruct("Text", {
    text: Schema.String.check(Schema.isMaxLength(LIMITS.maxGeneratedFileBytes)),
  }),
  /** A NUL byte in it: it is not text. */
  Schema.TaggedStruct("Binary", {}),
  /** Over `LIMITS.maxGeneratedFileBytes`. */
  Schema.TaggedStruct("TooLarge", {}),
  /** Its text would take the answer's texts past `LIMITS.maxGeneratedChars`. */
  Schema.TaggedStruct("Skipped", {}),
  /** It could not be read, as when it went after it was listed: `reason` says why. */
  Schema.TaggedStruct("Unreadable", { reason: Schema.String }),
])
export type GeneratedContent = typeof GeneratedContent.Type

/**
 * What the engine read of a generated file, hashed: the SHA-256 of its
 * text, read as UTF-8, in lowercase hex. Two files that differ only in
 * bytes that are not UTF-8 may hash the same.
 */
export const GeneratedHash = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{64}$/, { expected: "a SHA-256 hash in lowercase hex" }),
)
export type GeneratedHash = typeof GeneratedHash.Type

const lineNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const lineCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/**
 * Which lines of a generated file changed since the person last reviewed
 * it, numbered as the file is now, from 1.
 */
export const ReviewLines = Schema.Struct({
  /** Lines added or changed. */
  additions: lineCount,
  /** Lines removed or changed, as they were. */
  deletions: lineCount,
  /** Each run of lines added or changed, in order: `from` to `to`, both in it. */
  changed: Schema.Array(Schema.Struct({ from: lineNumber, to: lineNumber })),
  /**
   * Each line that removed lines stood just before, in order: one past the
   * last line when they ended the file. Not one whose line is changed:
   * that line shows the change.
   */
  removedBefore: Schema.Array(lineNumber),
})
export type ReviewLines = typeof ReviewLines.Type

/** How a generated file changed since the person last reviewed it (`ReviewGeneratedFiles`). */
export const GeneratedReview = Schema.Union([
  /** They have not reviewed it since it appeared. */
  Schema.TaggedStruct("Added", {}),
  /**
   * It changed since they reviewed it. `lines` is absent when the engine
   * can't say which: it doesn't know what the file was, or the file isn't
   * text now or wasn't then.
   */
  Schema.TaggedStruct("Modified", { lines: Schema.optionalKey(ReviewLines) }),
])
export type GeneratedReview = typeof GeneratedReview.Type

export const GeneratedFile = Schema.Struct({
  path: GeneratedPath,
  /** Its size on disk, in bytes, as the engine listed it. */
  size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  content: GeneratedContent,
  /**
   * The hash of what the engine read of it (`GeneratedHash`): absent when
   * it is too large to read, or could not be read. `ReviewGeneratedFiles`
   * names the file as it was by this.
   */
  hash: Schema.optionalKey(GeneratedHash),
  /** How it changed since the person last reviewed it: absent when it didn't. */
  review: Schema.optionalKey(GeneratedReview),
})
export type GeneratedFile = typeof GeneratedFile.Type

/** What `LIMITS.maxGeneratedChars` counts. */
const generatedChars = (files: ReadonlyArray<GeneratedFile>): number =>
  files.reduce(
    (total, { content }) => total + (content._tag === "Text" ? content.text.length : 0),
    0,
  )

/**
 * The session's generated folder as the engine read it: where Template,
 * TemplateInline and a run's `$GENERATED_FILES` write, which the Files
 * panel shows.
 */
export const GeneratedFiles = Schema.Struct({
  /** The folder, absolute. It may not be there yet: then `files` is empty. */
  folder: AbsolutePath,
  /**
   * Each regular file in it and its folders, in path order: no folder, no
   * symbolic link, which the engine does not follow, and nothing in a
   * folder git reads as `.git`. At most `LIMITS.maxGeneratedFiles`, the
   * first the engine found.
   */
  files: Schema.Array(GeneratedFile).check(Schema.isMaxLength(LIMITS.maxGeneratedFiles)),
  /**
   * Present when the folder may hold files `files` does not list: more than
   * `LIMITS.maxGeneratedFiles`, or past the entries the engine looks at in
   * one read.
   */
  truncated: Schema.optionalKey(Schema.Literal(true)),
}).check(
  Schema.makeFilter((generated: { readonly files: ReadonlyArray<GeneratedFile> }) =>
    generatedChars(generated.files) <= LIMITS.maxGeneratedChars
      ? undefined
      : `Expected at most ${LIMITS.maxGeneratedChars} characters of text.`,
  ),
)
export type GeneratedFiles = typeof GeneratedFiles.Type

/** The generated folder, or a folder in it, could not be listed: `message` says which, and why. */
export class GeneratedFolderUnreadable extends Schema.TaggedError<GeneratedFolderUnreadable>()(
  "GeneratedFolderUnreadable",
  { folder: Schema.String, message: Schema.String },
) {}

/**
 * Person only. The files in the session's generated folder now, with their
 * text: what the window's Files panel shows. A file there may hold a value
 * a run wrote into it, a sensitive one too, which no protocol read
 * redacts, so an agent's is `Forbidden` and MCP has no tool for it.
 */
export class GetGeneratedFiles extends Rpc.make("GetGeneratedFiles", {
  payload: session,
  success: GeneratedFiles,
  error: Schema.Union([UnknownSession, Forbidden, GeneratedFolderUnreadable]),
}) {}

/**
 * A generated file the person reviewed, as `GetGeneratedFiles` gave it:
 * its hash then, absent when it gave none.
 */
export const ReviewedFile = Schema.Struct({
  path: GeneratedPath,
  hash: Schema.optionalKey(GeneratedHash),
})
export type ReviewedFile = typeof ReviewedFile.Type

/**
 * Person only, as `GetGeneratedFiles`. The person reviewed each of `files`
 * as the window showed it: `GetGeneratedFiles` gives it no `review` until
 * it changes again. A file whose hash is not the one the engine last gave
 * for it changed since, and keeps its `review`; so does one the engine
 * has not given. A file the engine gave no hash is reviewed by its path:
 * it goes unmarked while it has none, and is `Modified`, with no lines,
 * once the engine gives it one.
 */
export class ReviewGeneratedFiles extends Rpc.make("ReviewGeneratedFiles", {
  payload: {
    session: SessionId,
    files: Schema.Array(ReviewedFile).check(Schema.isMaxLength(LIMITS.maxGeneratedFiles)),
  },
  success: Schema.Void,
  error: Schema.Union([UnknownSession, Forbidden]),
}) {}

/**
 * A repository a block's latest run registered: a task that provides
 * `repository`, as GitClone does, once its run is done.
 */
export const Repository = Schema.Struct({
  block: BlockId,
  /** The repository's top folder, absolute: a folder in the session's working folder. */
  folder: AbsolutePath,
})
export type Repository = typeof Repository.Type

/**
 * Person only, as the Files panel's other reads. The repositories the
 * session's blocks registered, in the runbook's order: each block's whose
 * latest run is done and registered one, but those it keeps out of the
 * panel (`TaskBlock.listsRepository`), which stay registered for the blocks
 * that name them. A block that is reset, or runs again, has none until its
 * run is done.
 */
export class GetRepositories extends Rpc.make("GetRepositories", {
  payload: session,
  success: Schema.Array(Repository),
  error: Schema.Union([UnknownSession, Forbidden]),
}) {}

/** A file's path in a repository, from its top folder, its parts joined with `/`. */
export const RepositoryPath = Schema.NonEmptyString.check(
  Schema.isPattern(new RegExp(`^${PATH_PART}(?:/${PATH_PART})*$`), {
    expected: "a path inside the repository, its parts joined with /",
  }),
)

/** What `GetRepositoryChanges` gives of a changed file's lines. */
export const RepositoryDiff = Schema.Union([
  /**
   * Every line of the committed version and of the version on disk, in
   * order, each without its line ending: `context` in both, `deletion`
   * only in the committed one, `addition` only on disk. Empty when only
   * line endings or a final newline differ.
   */
  Schema.TaggedStruct("Lines", { lines: Schema.Array(DiffLine) }),
  /** A NUL byte in either version, or git counts it as binary. */
  Schema.TaggedStruct("Binary", {}),
  /** Either version is over `LIMITS.maxRepositoryFileBytes`. */
  Schema.TaggedStruct("TooLarge", {}),
  /** Its lines would take the answer's past `LIMITS.maxRepositoryDiffChars`. */
  Schema.TaggedStruct("Skipped", {}),
  /** It could not be read, as when it went after git listed it: `reason` says why. */
  Schema.TaggedStruct("Unreadable", { reason: Schema.String }),
])
export type RepositoryDiff = typeof RepositoryDiff.Type

const LineCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/**
 * A file whose version on disk is not the committed one (`HEAD`), or that
 * git neither tracks nor ignores. `change` is against the commit: `created`
 * for a file it doesn't hold, `deleted` for one gone from disk.
 */
export const RepositoryChange = Schema.Struct({
  path: RepositoryPath,
  change: FileChange.fields.change,
  /**
   * The lines added and deleted: its `Lines` diff's, or else git's count,
   * and 0 for a file neither counts (binary, or one git doesn't track whose
   * lines aren't read).
   */
  additions: LineCount,
  deletions: LineCount,
  diff: RepositoryDiff,
})
export type RepositoryChange = typeof RepositoryChange.Type

/** What `LIMITS.maxRepositoryDiffChars` counts. */
const repositoryDiffChars = (files: ReadonlyArray<RepositoryChange>): number =>
  files.reduce(
    (total, { diff }) =>
      diff._tag === "Lines"
        ? diff.lines.reduce((chars, line) => chars + line.text.length + 1, total)
        : total,
    0,
  )

/** A repository's changed files, as git and the engine read them, which the Files panel shows. */
export const RepositoryChanges = Schema.Struct({
  folder: AbsolutePath,
  /** In path order, the first `LIMITS.maxRepositoryChanges`. */
  files: Schema.Array(RepositoryChange).check(Schema.isMaxLength(LIMITS.maxRepositoryChanges)),
  /** How many files changed: more than `files` lists when past the limit. */
  total: LineCount,
}).check(
  Schema.makeFilter(
    (changes: { readonly files: ReadonlyArray<RepositoryChange>; readonly total: number }) =>
      changes.total < changes.files.length
        ? `Expected a total of at least the ${changes.files.length} files listed.`
        : repositoryDiffChars(changes.files) <= LIMITS.maxRepositoryDiffChars
          ? undefined
          : `Expected at most ${LIMITS.maxRepositoryDiffChars} characters of diff lines.`,
  ),
)
export type RepositoryChanges = typeof RepositoryChanges.Type

/**
 * The block has no repository: there is no such block, or its latest run
 * hasn't registered one (it hasn't run or isn't done, or was reset).
 */
export class NoRepository extends Schema.TaggedError<NoRepository>()("NoRepository", {
  session: SessionId,
  block: Schema.String,
}) {}

/** git could not list the repository's changes: `message` says why. */
export class RepositoryUnreadable extends Schema.TaggedError<RepositoryUnreadable>()(
  "RepositoryUnreadable",
  { folder: Schema.String, message: Schema.String },
) {}

/**
 * Person only, as `GetGeneratedFiles`: a repository's files may hold a
 * value a run wrote into them, which no protocol read redacts. The block's
 * repository's changed files now, each with its line diff against the
 * committed version: what the Files panel's Changed files shows.
 */
export class GetRepositoryChanges extends Rpc.make("GetRepositoryChanges", {
  payload: block,
  success: RepositoryChanges,
  error: Schema.Union([UnknownSession, Forbidden, NoRepository, RepositoryUnreadable]),
}) {}

/** A file's path in a task's output folder, its parts joined with `/` on every system. */
export const OutputPath = Schema.NonEmptyString.check(
  Schema.isPattern(new RegExp(`^${PATH_PART}(?:/${PATH_PART})*$`), {
    expected: "a path inside the output folder, its parts joined with /",
  }),
)

/** What `GetNextFiles` gives of a file's lines, as a repository's changed file's (`RepositoryDiff`). */
export const NextFileDiff = Schema.Union([
  /**
   * Every line of the file on disk and of the one the run would write, in
   * order, each without its line ending: `context` in both, `deletion`
   * only on disk, `addition` only in what the run writes. Every line is
   * `context` when only line endings or a final newline differ.
   */
  Schema.TaggedStruct("Lines", {
    lines: Schema.Array(DiffLine).check(Schema.isMaxLength(LIMITS.maxNextFileLines)),
    /**
     * How many lines of the file's diff come after those listed, for a
     * diff of more than `LIMITS.maxNextFileLines` lines: absent when it
     * lists them all. The file's `additions` and `deletions` count them.
     */
    more: Schema.optionalKey(LineCount),
  }),
  /**
   * A NUL character in either, or bytes that are not UTF-8: compared by its
   * hash, it differs, and Update writes it byte for byte.
   */
  Schema.TaggedStruct("Binary", {}),
  /** Either is over `LIMITS.maxNextFileBytes`: compared by its hash, it differs. */
  Schema.TaggedStruct("TooLarge", {}),
  /** Its lines would take the answer's past `LIMITS.maxNextFilesLines` or `LIMITS.maxNextFilesChars`. */
  Schema.TaggedStruct("Skipped", {}),
  /** The file on disk could not be read: `reason` says why. */
  Schema.TaggedStruct("Unreadable", { reason: Schema.String }),
])
export type NextFileDiff = typeof NextFileDiff.Type

/**
 * A file the task's next run would add (`created`), change (`modified`)
 * or remove (`deleted`) in its output folder, against what is there now.
 * A file it removes is one its run before wrote, that the render no
 * longer gives.
 */
export const NextFile = Schema.Struct({
  path: OutputPath,
  change: FileChange.fields.change,
  /** The lines added and deleted: its `Lines` diff's, else 0. */
  additions: LineCount,
  deletions: LineCount,
  diff: NextFileDiff,
})
export type NextFile = typeof NextFile.Type

/** What `LIMITS.maxNextFilesChars` counts. */
const nextFilesChars = (files: ReadonlyArray<NextFile>): number =>
  files.reduce(
    (total, { diff }) =>
      diff._tag === "Lines"
        ? diff.lines.reduce((chars, line) => chars + line.text.length + 1, total)
        : total,
    0,
  )

/** What `LIMITS.maxNextFilesLines` counts. */
const nextFilesLines = (files: ReadonlyArray<NextFile>): number =>
  files.reduce((total, { diff }) => (diff._tag === "Lines" ? total + diff.lines.length : total), 0)

/**
 * What a task's next run would write into its output folder, and remove
 * there, against what the engine last read there: the person reads it
 * before Update writes it, and names it by `version` (`RunBlock`'s
 * `nextFilesVersion`).
 */
export const NextFiles = Schema.Struct({
  version: NextFilesVersion,
  /** The output folder, absolute. */
  folder: AbsolutePath,
  /**
   * Each file the run would add, change or remove, in path order: the
   * first `LIMITS.maxNextFiles`. Empty when it would change nothing: every
   * file it writes is there as it would write it, and it removes none.
   */
  files: Schema.Array(NextFile).check(Schema.isMaxLength(LIMITS.maxNextFiles)),
  /** How many files it would change: more than `files` lists past the limit. */
  total: LineCount,
}).check(
  Schema.makeFilter((next: { readonly files: ReadonlyArray<NextFile>; readonly total: number }) =>
    next.total < next.files.length
      ? `Expected a total of at least the ${next.files.length} files listed.`
      : nextFilesLines(next.files) > LIMITS.maxNextFilesLines
        ? `Expected at most ${LIMITS.maxNextFilesLines} diff lines.`
        : nextFilesChars(next.files) > LIMITS.maxNextFilesChars
          ? `Expected at most ${LIMITS.maxNextFilesChars} characters of diff lines.`
          : undefined,
  ),
)
export type NextFiles = typeof NextFiles.Type

/**
 * The block shows no next files to give (`ShownView.nextFiles` is not
 * `Rendered`): it renders no output, has not run yet, runs, can't run now,
 * or is rendering, or its render failed.
 */
export class NoNextFiles extends Schema.TaggedError<NoNextFiles>()("NoNextFiles", {
  block: BlockId,
}) {}

/**
 * Person only, as `GetGeneratedFiles`: what a run writes may hold a value
 * in clear, which no protocol read redacts. A task's next files
 * (`NextFiles`), as the engine last rendered and diffed them
 * (`ShownView.nextFiles`).
 */
export class GetNextFiles extends Rpc.make("GetNextFiles", {
  payload: block,
  success: NextFiles,
  error: Schema.Union([UnknownSession, UnknownBlock, Forbidden, NoNextFiles]),
}) {}

/** What the Files panel says of a repository's checkout, as today's metadata bar. */
export const RepositoryInfo = Schema.Struct({
  /** The repository's top folder, absolute. */
  folder: AbsolutePath,
  /** The branch checked out, or the tag; `HEAD` when detached. */
  ref: Schema.String,
  refType: Schema.Literals(["branch", "tag", "detached"]),
  /** The commit checked out, absent when git gives none. */
  commit: Schema.optionalKey(Schema.String),
  /**
   * `origin`'s URL, absent when there is none. An http(s) URL comes
   * without its user name and password, which may be a token; an SSH
   * URL keeps its user (`git@`), part of the address.
   */
  remoteUrl: Schema.optionalKey(Schema.String),
})
export type RepositoryInfo = typeof RepositoryInfo.Type

/**
 * Person only, as the Files panel's other reads. What the block's
 * repository has checked out, and its `origin`: what the Repository
 * context's header shows, and the repository dropdown tells apart. A
 * repository with no commit yet gives the branch HEAD names, and no
 * commit.
 */
export class GetRepositoryInfo extends Rpc.make("GetRepositoryInfo", {
  payload: block,
  success: RepositoryInfo,
  error: Schema.Union([UnknownSession, Forbidden, NoRepository, RepositoryUnreadable]),
}) {}

/** One part of a repository path: a file's or a folder's name. */
const RepositoryName = Schema.NonEmptyString.check(
  Schema.isPattern(new RegExp(`^${PATH_PART}$`), { expected: "a name, with no / in it" }),
)

/** A file or a folder in a repository's folder, as `GetRepositoryFolder` lists it. */
export const RepositoryEntry = Schema.Struct({
  name: RepositoryName,
  /** A symbolic link is a `file`, as the engine does not follow one to list it. */
  kind: Schema.Literals(["file", "folder"]),
  /** git ignores it: today's panel shows it dimmed. */
  ignored: Schema.optionalKey(Schema.Literal(true)),
})
export type RepositoryEntry = typeof RepositoryEntry.Type

/** One folder of a repository, as the engine listed it. */
export const RepositoryFolder = Schema.Struct({
  /** The repository's top folder, absolute. */
  folder: AbsolutePath,
  /** The folder listed, from the top; absent for the top. */
  path: Schema.optionalKey(RepositoryPath),
  /**
   * Its entries in code unit order of their names, the first
   * `LIMITS.maxRepositoryEntries`, with no `.git`: git's own files are
   * not the repository's.
   */
  entries: Schema.Array(RepositoryEntry).check(Schema.isMaxLength(LIMITS.maxRepositoryEntries)),
  /** Present when the folder holds more entries than `entries` lists. */
  truncated: Schema.optionalKey(Schema.Literal(true)),
})
export type RepositoryFolder = typeof RepositoryFolder.Type

/**
 * Person only, as the Files panel's other reads. One folder of the
 * block's repository, the top when `path` is absent: what the All files
 * tab's tree shows, a folder at a time as the person opens it. A folder
 * that is gone, or leads outside the repository, is `RepositoryUnreadable`.
 */
export class GetRepositoryFolder extends Rpc.make("GetRepositoryFolder", {
  payload: { ...block, path: Schema.optionalKey(RepositoryPath) },
  success: RepositoryFolder,
  error: Schema.Union([UnknownSession, Forbidden, NoRepository, RepositoryUnreadable]),
}) {}

/** What `GetRepositoryFile` gives of a file's bytes, as a generated file's. */
export const RepositoryFileContent = Schema.Union([
  /** Its text, read as UTF-8. */
  Schema.TaggedStruct("Text", {
    text: Schema.String.check(Schema.isMaxLength(LIMITS.maxRepositoryFileBytes)),
  }),
  /** A NUL byte in it: it is not text. */
  Schema.TaggedStruct("Binary", {}),
  /** Over `LIMITS.maxRepositoryFileBytes`. */
  Schema.TaggedStruct("TooLarge", {}),
  /**
   * It could not be read, or isn't read: it is gone, a folder, git's own,
   * or a link that leads outside the repository. `reason` says which.
   */
  Schema.TaggedStruct("Unreadable", { reason: Schema.String }),
])
export type RepositoryFileContent = typeof RepositoryFileContent.Type

export const RepositoryFile = Schema.Struct({
  path: RepositoryPath,
  /** Its size on disk, in bytes: 0 when it could not be read. */
  size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  content: RepositoryFileContent,
})
export type RepositoryFile = typeof RepositoryFile.Type

/**
 * Person only: a repository's file may hold a value a run wrote into it,
 * which no protocol read redacts. One file of the block's repository
 * now, with its text: what the All files tab shows of the file picked.
 */
export class GetRepositoryFile extends Rpc.make("GetRepositoryFile", {
  payload: { ...block, path: RepositoryPath },
  success: RepositoryFile,
  error: Schema.Union([UnknownSession, Forbidden, NoRepository]),
}) {}

/** Why a lookup was refused before, or while, its block answered. A closed set; a client branches on it. */
export const LookupRefusal = Schema.Literals([
  /** The session is not trusted: a lookup reads the machine, as a run does. */
  "notTrusted",
  /** The block is no task that declares a lookup (`TaskBlock.lookup`). */
  "noLookup",
  /** The block has configuration errors, so it never runs and looks nothing up. */
  "notConfigured",
  /** The credential block the task names isn't signed in, or can't give its credential now. */
  "notSignedIn",
  /** `LIMITS.maxLookupsInFlight` lookups of the session are under way. */
  "busy",
  /** The request is no request the block's lookup takes. */
  "badRequest",
  /** The reply is over `LIMITS.maxLookupReplyChars` characters as JSON, which the engine does not send. */
  "tooLarge",
  /** The lookup took over `LIMITS.lookupTimeLimitMillis` and was stopped. */
  "tookTooLong",
])
export type LookupRefusal = typeof LookupRefusal.Type

/** A lookup the engine refused: `reason` for a client to branch on, `message` for the person, in words that name the block. */
export class LookupRefused extends Schema.TaggedError<LookupRefused>()("LookupRefused", {
  block: BlockId,
  reason: LookupRefusal,
  message: Schema.String,
}) {}

const LookupRequestJson = Schema.Json.check(
  Schema.makeFilter((request: Schema.Json) =>
    JSON.stringify(request).length <= LIMITS.maxLookupRequestChars
      ? undefined
      : `Expected a request of at most ${LIMITS.maxLookupRequestChars} characters as JSON.`,
  ),
)

/** A lookup's reply: JSON of at most `LIMITS.maxLookupReplyChars` characters. */
const LookupReplyJson = Schema.Json.check(
  Schema.makeFilter((reply: Schema.Json) =>
    JSON.stringify(reply).length <= LIMITS.maxLookupReplyChars
      ? undefined
      : `Expected a reply of at most ${LIMITS.maxLookupReplyChars} characters as JSON.`,
  ),
)

/**
 * Person only. Asks the task `block` something while its form is open
 * (`TaskBlock.lookup`): what GitClone's repository browsers ask, which
 * repositories the signed-in account can see. `request` is JSON its
 * block's schema decodes, and the reply JSON its schema encodes, which
 * the window decodes with the same one; the engine reads neither. The
 * block gets the git credential its `git-credential` prop names, once
 * that block is signed in, and the window never does: a reply holds
 * what the block lists, no secret. It gets the repository its
 * `repository` prop names, once the block that made it is done: the
 * engine reads it, never the request.
 *
 * A person's click in the window asks, and an agent is `Forbidden` and
 * MCP has no tool for it: what an account can see is the person's to
 * choose from, and an agent that needs a value sets it with `SetValues`.
 * Only in a trusted session, and bounded: at most
 * `LIMITS.maxLookupsInFlight` in a session at once, each stopped after
 * `LIMITS.lookupTimeLimitMillis`, with at most
 * `LIMITS.maxLookupRequestChars` characters of request and
 * `LIMITS.maxLookupReplyChars` of reply. Interrupted, as when the
 * person types another search, the call and its requests to a host stop.
 *
 * - `InstructionModeOn` while instruction mode is on: it asks no block.
 * - `LookupRefused` when the engine asked the block nothing or stopped
 *   it: `reason` says which.
 * - `LookupFailed` when the block could not answer: `message` says why,
 *   as the host's own words, with no token in them.
 */
export class Lookup extends Rpc.make("Lookup", {
  payload: { ...block, request: LookupRequestJson },
  success: LookupReplyJson,
  error: Schema.Union([
    UnknownSession,
    UnknownBlock,
    Forbidden,
    InstructionModeOn,
    LookupRefused,
    LookupFailed,
  ]),
}) {}

/**
 * Person only. Reads `text`, which the person is writing, such as a pull
 * request's description (`FieldView.markdown`), as the markdown the window
 * draws for a Preview: the tree the window's walk draws, which the core
 * parses so the window has no parser (`previewTree`). A tag comes back as
 * an html part, which the walk draws as text, and an image and a link as
 * the walk limits them. The text is not saved, kept or logged, and the
 * engine reads no value of the session for it: what a preview shows is
 * what the window sent.
 *
 * An agent is `Forbidden` and MCP has no tool for it: an agent reads the
 * text it set, and what is drawn from it is the person's to look at.
 * Bounded: at most `LIMITS.maxPreviewMarkdownChars` characters of text.
 * The app's engine reads it off its own thread (`PreviewParser`), one
 * text at a time, and stops a text that takes over 2 seconds to read.
 *
 * - `MarkdownNotPreviewed` when the text is one the engine does not
 *   parse or draw, or, in the app, one that took too long to read
 *   (`tooSlow`): `reason` says which.
 * - `PreviewFailed` when what reads the text failed, not for anything in
 *   the text (`PreviewParser`): `message` says how.
 */
export class PreviewMarkdown extends Rpc.make("PreviewMarkdown", {
  payload: { text: Schema.String.check(Schema.isMaxLength(LIMITS.maxPreviewMarkdownChars)) },
  success: TreeNode,
  error: Schema.Union([Forbidden, MarkdownNotPreviewed, PreviewFailed]),
}) {}

/**
 * At most `LIMITS.maxValues` values, of at most `LIMITS.maxValuesChars`
 * characters as JSON. The error names the limit, never a value, which may
 * be a secret.
 */
const Values = Schema.Record(Schema.String, FieldValue).check(
  Schema.makeFilter((values: Readonly<Record<string, unknown>>) => {
    const count = Object.keys(values).length
    if (count > LIMITS.maxValues)
      return `Expected at most ${LIMITS.maxValues} values, got ${count}.`
    const chars = JSON.stringify(values).length
    return chars > LIMITS.maxValuesChars
      ? `Expected values of at most ${LIMITS.maxValuesChars} characters as JSON, got ${chars}.`
      : undefined
  }),
)

/**
 * Values entered in place of parts of fields' templates
 * (`FieldView.parts`), by field name, each part by its `key`; `null` takes
 * the value entered out, so the part stands for what it comes to again.
 * At most `LIMITS.maxValues` parts, of at most `LIMITS.maxValuesChars`
 * characters as JSON.
 */
const PartValues = Schema.Record(
  Schema.String,
  Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.NullOr(Schema.String) })),
).check(
  Schema.makeFilter((parts: Readonly<Record<string, ReadonlyArray<unknown>>>) => {
    const count = Object.values(parts).reduce((sum, entered) => sum + entered.length, 0)
    if (count > LIMITS.maxValues) return `Expected at most ${LIMITS.maxValues} parts, got ${count}.`
    const chars = JSON.stringify(parts).length
    return chars > LIMITS.maxValuesChars
      ? `Expected parts of at most ${LIMITS.maxValuesChars} characters as JSON, got ${chars}.`
      : undefined
  }),
)

/**
 * Enters values in a form, or a task's own form, as if typed. Counts as
 * reviewed for an agent. A value for a field takes out any value entered
 * in place of one of its parts; `parts` enters one there
 * (`FieldView.parts`), after `values`. It answers once the renders of the
 * fields it entered, and of the form's fields that read them, have ended
 * (`FieldView.resolvedValue`), with the errors of what they came to, or
 * after `LIMITS.maxRenderWaitMillis`, whichever comes first: never later
 * for renders another call starts.
 */
export class SetValues extends Rpc.make("SetValues", {
  payload: { ...block, values: Values, parts: Schema.optionalKey(PartValues) },
  success: SetValuesResult,
  error: ClassError,
}) {}

/**
 * Values entered in place of outputs a task's `env` reads, each by the
 * block and key its reference names (`ReferenceSource`'s `Output`); `null`
 * takes the value out, so the reference reads the output again. At most
 * `LIMITS.maxValues` outputs, of at most `LIMITS.maxValuesChars`
 * characters as JSON, as `SetValues` takes values.
 */
const OutputValues = Schema.Array(
  Schema.Struct({ block: BlockId, key: Schema.String, value: Schema.NullOr(Schema.String) }),
).check(
  Schema.makeFilter((outputs: ReadonlyArray<unknown>) => {
    if (outputs.length > LIMITS.maxValues)
      return `Expected at most ${LIMITS.maxValues} outputs, got ${outputs.length}.`
    const chars = JSON.stringify(outputs).length
    return chars > LIMITS.maxValuesChars
      ? `Expected outputs of at most ${LIMITS.maxValuesChars} characters as JSON, got ${chars}.`
      : undefined
  }),
)

/**
 * Person only. Enters values in place of outputs the task's `env` reads,
 * for this block alone, so a person can run it when the block that gives
 * one cannot run on their machine: its next run shows each `Entered`, a
 * run gets the value, and the block does not wait for an output's block
 * once each output it reads of that block has one. A block it names in
 * `dependsOn` or `envFrom` it still waits for. A value is `Hidden` while
 * its output's block has given no outputs (`Waiting`), as it may be a
 * secret, but not once the block gave outputs without it (`Missing`), and
 * one entered for an output that is sensitive then is sensitive for good.
 *
 * Each value stays until `null` takes it out: the output's block running
 * or being reset, this block's run or reset, and a reload that keeps the
 * reference leave it, and the session saves it, so a resumed session has
 * it. One the `env` no longer reads is kept, and read again once the `env`
 * does.
 */
export class EnterOutputs extends Rpc.make("EnterOutputs", {
  payload: { ...block, outputs: OutputValues },
  success: EnterOutputsResult,
  error: Schema.Union([UnknownSession, UnknownBlock, WrongClass, Forbidden]),
}) {}

/**
 * Person only. Marks a block done, or takes the mark off (`done: false`),
 * as instruction mode's Mark as done does once the person did its step by
 * hand (`BlockSummary.markedDone`). It runs nothing, and the block's
 * status stays as it is. A block of any class takes it. Marking done a
 * task that finishes the session (`TaskBlock.finishesSession`) finishes
 * it, as a clean run does, if nothing has (`SessionFinished`); taking the
 * mark off leaves it finished.
 *
 * The mark stays until `done: false` takes it off, ResetBlock resets the
 * block, or a reload leaves its id out of the runbook. A reload that
 * starts the block over keeps it. The session saves it, so a resumed
 * session has it, and a new one (`ResetSession`) has none. Asking for
 * what the block holds already changes nothing, and logs nothing.
 */
export class MarkDone extends Rpc.make("MarkDone", {
  payload: { ...block, done: Schema.Boolean },
  error: Schema.Union([UnknownSession, UnknownBlock, Forbidden]),
}) {}

/** An agent accepts a form's values as shown, defaults included. */
export class ConfirmValues extends Rpc.make("ConfirmValues", {
  payload: block,
  success: Schema.Array(FieldView),
  error: ClassError,
}) {}

/**
 * Runs a task or submits a form: the block's main button. With
 * `nextRunVersion`, the run starts only if the block's next run is still
 * the one the client showed (`NextRun.version`), and is refused
 * `NextRunChanged` if not. A window sends it for every block it draws a
 * next run for. Without it, as from the test CLI or an agent that sends
 * none, the run runs what the block's next run is when it starts. While a
 * form it reads, or its own, has a field the renderer still renders, it
 * waits for that to end, `LIMITS.maxRenderWaitMillis` at most. Past it, a
 * task is refused as `Blocked` by a form it reads that still renders, and
 * a form is submitted as it is: the blocks that read it wait for it. With
 * `nextFilesVersion`, the run starts only if the block's next files are
 * still the ones the client showed (`NextFiles.version`), its output
 * folder read again and found as they have it, and then writes the render
 * they were diffed from; it is refused `NextFilesChanged` if not. Without
 * it, a person's run writes what the block renders as it starts.
 *
 * An agent's Update, a run of a task that renders its output once it ran,
 * writes only next files a person could see. Without `nextFilesVersion`,
 * it names the version shown. While `Settings.confirmAgentRuns` is on, the
 * person approves them (`Approval.nextFilesVersion`). While it is off, it
 * is refused `OutputChanged` unless every file it would write over or
 * remove is as the block's last run wrote it.
 *
 * While instruction mode is on, whoever sends it, it is refused
 * `InstructionModeOn` before anything else is read or started: no form
 * is submitted, no run asks for approval (`AwaitingApproval`), and nothing
 * is written.
 */
export class RunBlock extends Rpc.make("RunBlock", {
  payload: {
    ...block,
    nextRunVersion: Schema.optionalKey(NextRunVersion),
    /**
     * For a task that asks a question before its run (`TaskBlock.question`
     * in the block contract): one of the choices it offers (`Answer`).
     * With a `subject`, it replies to the block's question about that
     * subject, and only while the block asks it and the run would meet it
     * now; otherwise the block asks again (`RunResult.Asked`), or, with
     * nothing to ask, the run is refused `QuestionGone`. With `ahead: true`
     * in place of a `subject`, it is sent ahead, with no question and none
     * of its checks, and done only if the run meets what the question is
     * about: the sender's own explicit answer, as a test step's `answer:`
     * is. Without `answer`, a run that meets the question starts nothing
     * (`RunResult.Asked`). A choice the block doesn't offer is refused
     * `NotOffered`; an agent's choice only a person gives is `Forbidden`
     * (`personOnlyChoice`); a choice with `effects` sent ahead is refused
     * `ReplyOnly`.
     */
    answer: Schema.optionalKey(
      Answer.annotate({
        description:
          "An answer to the question the block asks before its run (get_block's question): a reply naming its subject, or one sent ahead.",
      }),
    ),
    nextFilesVersion: Schema.optionalKey(NextFilesVersion),
  },
  success: RunResult,
  error: StartError,
}) {}

/**
 * Stops a task's run, and answers once what it started has ended or had its
 * grace. A run awaiting approval is withdrawn: `cancelled`. So is the
 * block's question, which leaves the block as it was: `cancelled`; with
 * `subject`, only that question goes. A stopped run
 * fails with `TaskCancelled`: the block is no longer done, whatever it was
 * before, and its view has the cancelled run's log, files and findings. A
 * run that replaced a done one keeps that run's outputs published
 * (`OutputsPublished`), so the blocks that only read them can run with
 * them; a block that names it in `dependsOn` or `envFrom` waits for a run
 * that ends well. Refused `InstructionModeOn` while instruction mode is on,
 * so a run that was going when it turned on goes on until the person turns
 * it off.
 */
export class CancelBlock extends Rpc.make("CancelBlock", {
  payload: {
    ...block,
    /**
     * The subject of the question the client withdraws
     * (`BlockSummary.question.subject`), as a reply names it: then it
     * withdraws that question only, and nothing else. When the block asks
     * no question about that subject now, as once another client answered
     * it and the run started, nothing changes: `notAsked`. A window's
     * Cancel on the question sends it, so a Cancel pressed on a question
     * that went never stops the run that took its place.
     */
    subject: Schema.optionalKey(
      Subject.annotate({
        description:
          "Withdraw only the block's question about this subject (get_block's question.subject), and nothing else: notAsked if the block no longer asks it.",
      }),
    ),
  },
  success: CancelResult,
  error: RefusedInInstructionModeError,
}) {}

/**
 * Back to idle: start over, create another. Withdraws the block's outputs,
 * a run awaiting approval, and its question, and takes off a person's
 * mark that it is done (`MarkDone`). Refused `InstructionModeOn` while
 * instruction mode is on.
 */
export class ResetBlock extends Rpc.make("ResetBlock", {
  payload: block,
  error: RefusedInInstructionModeError,
}) {}

/**
 * Person only. Takes the files a block names as its `filesOnDisk` shows
 * them at `hash`: the "Reload script" a person chooses after reading how
 * they changed. It takes the bytes the block showed, as the session read
 * them, and never reads them again: a file saved since is not taken, and
 * the block shows it, at another hash, once the session reads it. The
 * session takes them as it takes a reloaded runbook (`DocumentChanged`),
 * keeping its trust for the new hash, so an agent, which may have written
 * them, cannot. It saves that hash as trusted when a person trusted or
 * chose the document it replaces (`ReloadFilesResult.Reloaded`).
 */
export class ReloadFiles extends Rpc.make("ReloadFiles", {
  payload: { ...block, hash: ContentHash },
  success: ReloadFilesResult,
  error: Schema.Union([UnknownSession, UnknownBlock, Forbidden]),
}) {}

/**
 * Returns once the block is not running, awaiting approval, waiting for
 * the person to answer its question (`BlockSummary.question`) or
 * rendering its next files (`ShownView.nextFiles`), or after
 * `timeoutMillis`.
 */
export class WaitForBlock extends Rpc.make("WaitForBlock", {
  payload: {
    ...block,
    timeoutMillis: Schema.optionalKey(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(1),
        Schema.isLessThanOrEqualTo(LIMITS.maxWaitMillis),
      ),
    ),
    logOffset: Schema.optionalKey(LogOffset),
    logLimit: Schema.optionalKey(LogLimit),
  },
  success: Schema.Struct({ block: BlockView, timedOut: Schema.Boolean }),
  error: BlockError,
}) {}

/** Every block's outputs so far, by block id. Sensitive ones are `Hidden`. */
export class GetOutputs extends Rpc.make("GetOutputs", {
  payload: session,
  success: Schema.Record(Schema.String, Schema.Record(Schema.String, OutputView)),
  error: SessionError,
}) {}

/**
 * Moves a credential block as a person or agent asks: every action of
 * `CredentialAction`, a sign-in's Cancel and CheckAgain among them. While
 * instruction mode is on, whoever sends it, it is refused
 * `InstructionModeOn` before anything else is read or started: it asks for
 * no approval, and the block stays as it is.
 */
export class ActOnCredential extends Rpc.make("ActOnCredential", {
  payload: { ...block, action: CredentialAction },
  success: ActResult,
  error: StartError,
}) {}

/**
 * Person only. Approving starts what the agent asked for, as it would have
 * started then; denying starts nothing. Either way the session logs
 * `ApprovalResolved` and the block's `approval` goes. An approval the
 * session does not hold pending, resolved or never asked, is
 * `UnknownApproval`. Approving an Update (`Approval.nextFilesVersion`)
 * whose output folder changed since its next files were rendered starts
 * nothing: the approval is withdrawn, `ApprovalResolved { approved: false
 * }`, as when anything else it was asked against changes. While
 * instruction mode is on, approving is refused `InstructionModeOn`, whatever
 * the approval: turning the mode on denies each the engine holds, and an
 * agent's request is refused as it is sent, so none waits. Denying is taken.
 */
export class ResolveApproval extends Rpc.make("ResolveApproval", {
  payload: { ...session, approval: ApprovalId, approve: Schema.Boolean },
  error: Schema.Union([UnknownSession, UnknownApproval, Forbidden, InstructionModeOn]),
}) {}

export class GetSettings extends Rpc.make("GetSettings", {
  success: SettingsView,
}) {}

/**
 * Person only. Sets each setting `changes` names, and no other. A setting
 * the protocol does not have fails the decode, naming it, as does a value
 * the setting does not take.
 */
export class ChangeSettings extends Rpc.make("ChangeSettings", {
  payload: { changes: SettingsChange },
  success: ChangeSettingsResult,
  error: Schema.Union([Forbidden, SettingsNotSaved]),
}).annotate(Rpc.ParseOptions, { onExcessProperty: "error", errors: "all" }) {}

/**
 * Person only. Keeps `key` hidden in the runbook `session` has open, as a
 * note's "Don't show me this again" asks: merged into the settings the
 * engine holds, so of two windows hiding at once neither undoes the
 * other. Past the most `hiddenInRunbooks` or the settings file keeps, the
 * runbooks hidden in longest ago are forgotten, never this hide.
 * `SettingsNotSaved` says why a hide was not kept.
 */
export class HideInRunbook extends Rpc.make("HideInRunbook", {
  payload: { session: SessionId, key: HiddenKey },
  success: ChangeSettingsResult,
  error: Schema.Union([Forbidden, UnknownSession, SettingsNotSaved]),
}) {}

/**
 * The settings now, then again after each change. A reader that falls
 * behind gets the latest, not each one. Ends when the engine stops.
 */
export class WatchSettings extends Rpc.make("WatchSettings", {
  success: SettingsView,
  stream: true,
}) {}

/** One certificate of the custom CA file, as the Custom CA Certificate dialog shows it. */
export const CaCertificateSummary = Schema.Struct({
  /** The subject's common name, or the whole subject when it has none. */
  subject: Schema.String,
  /** The issuer's common name, or the whole issuer when it has none. */
  issuer: Schema.String,
  /** ISO 8601. */
  validFrom: Schema.String,
  /** ISO 8601. */
  validTo: Schema.String,
  /** SHA-256, as colon-separated hex (`openssl x509 -fingerprint -sha256`). */
  fingerprint256: Schema.String,
  /** Whether its basic constraints make it a CA certificate. */
  isCa: Schema.Boolean,
})
export type CaCertificateSummary = typeof CaCertificateSummary.Type

/**
 * The custom CA setting (`Settings.caBundleFile`), as Runbooks trusts it:
 * the file as it was read when the setting last changed, or when Runbooks
 * started. A file changed or removed since keeps those certificates
 * trusted until the setting changes again or Runbooks restarts.
 */
export const CustomCaView = Schema.Struct({
  /** The certificate file, when one is set. */
  path: Schema.optionalKey(Schema.String),
  /** The file's certificates, all of which Runbooks trusts. Empty when `error` is set. */
  certificates: Schema.Array(CaCertificateSummary),
  /** Why the file's certificates aren't trusted: it was gone, unreadable, or had none. */
  error: Schema.optionalKey(Schema.String),
})
export type CustomCaView = typeof CustomCaView.Type

/**
 * Person only. The custom CA Runbooks trusts (`CustomCaView`): the file
 * the setting names, as the app's main read it. Asked as the setting
 * changes, it waits for main's read of the file the setting names now, 5
 * seconds at most, then answers what main trusts; an engine with no main
 * reads the file now. Its certificates, or why it gives none. An agent
 * reads the setting itself with `GetSettings`.
 */
export class GetCustomCa extends Rpc.make("GetCustomCa", {
  success: CustomCaView,
  error: Forbidden,
}) {}

/**
 * Person only. Agent access now (`AgentAccessState`): where agents reach
 * the app, and whether an agent is acting. Then again after each change,
 * an agent's command among them, and when two minutes pass without one. A
 * reader that falls behind gets the latest, not each one. Ends when the
 * engine stops. An agent's is `Forbidden`, `personOnly`, whatever the
 * settings say; MCP has no tool for it, as for every stream.
 */
export class WatchAgentListener extends Rpc.make("WatchAgentListener", {
  success: AgentAccessState,
  error: Forbidden,
  stream: true,
}) {}

/**
 * Whether the app's main reads PATH again from the login shell, as it does
 * each time the window comes to the front and before a run whose block
 * asks (`TaskBlock.freshPath`): what the window's notice says.
 */
export const LoginPathState = Schema.Union([
  /** No read has failed since the last one that ended well, or none has failed. */
  Schema.TaggedStruct("Read", {}),
  /**
   * The reads fail, and main keeps PATH as it was. One failure lasts from
   * a read that fails, after one that ended well or as the first, until a
   * read ends well; main counts them from 1 (`failure`), so the window
   * tells a read that fails again, in the same failure, from a new one.
   * `message` says why the latest read failed, in the words the notice
   * under a block whose run waited for it gives (`BlockView.notices`).
   */
  Schema.TaggedStruct("NotRead", {
    failure: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    message: Schema.String,
  }),
])
export type LoginPathState = typeof LoginPathState.Type

/**
 * Person only. Whether main's reads of PATH fail (`LoginPathState`): now,
 * then again after each change. A read that fails the same way as the one
 * before it changes nothing. An engine whose entry point reads no PATH
 * again, as the CLI's, says `Read` and nothing more. Ends when the engine
 * stops.
 */
export class WatchLoginPath extends Rpc.make("WatchLoginPath", {
  success: LoginPathState,
  error: Forbidden,
  stream: true,
}) {}

/**
 * The docs site (docs/astro.config.mjs's `site`) and the issue tracker:
 * what main's Help > Learn More and Report Issue open, and the command
 * palette's Open documentation and Report an issue, one link each for
 * both. Each is written as openInBrowser passes it to the OS
 * (`URL.parse(...).href`, which adds the root's slash). Today's menu and
 * palette (electron/main/menu.ts) open the old docs.gruntwork.io/runbooks.
 */
export const DOCS_URL = "https://runbooks.gruntwork.io/"
export const ISSUES_URL = "https://github.com/gruntwork-io/runbooks/issues"

/**
 * What the window does when a menu item, a shortcut main holds or the
 * command palette asks: each id names one action the page runs. The menu
 * and the palette name them alike, so an item and a palette entry for the
 * same action are one id. Main sends one (`SendWindowCommand`), and the
 * page runs each it hears (`WatchWindowCommands`). An id no part of the
 * page runs yet does nothing there.
 */
export const WINDOW_COMMANDS = [
  "find",
  "findNext",
  "findPrevious",
  "commandPalette",
  "openFromUrl",
  "switchSession",
  "renameSession",
  "resetSession",
  "preferences",
  "customCa",
] as const
export const WindowCommand = Schema.Literals(WINDOW_COMMANDS)
export type WindowCommand = typeof WindowCommand.Type

/** One window command, as `WatchWindowCommands` streams it. */
export const WindowCommandSent = Schema.Struct({ command: WindowCommand })
export type WindowCommandSent = typeof WindowCommandSent.Type

/**
 * Person only. Asks the window to run `command`: every
 * `WatchWindowCommands` open now hears it once. With none open, as while
 * the page reloads, nobody hears it, and nothing keeps it for later.
 */
export class SendWindowCommand extends Rpc.make("SendWindowCommand", {
  payload: { command: WindowCommand },
  error: Forbidden,
}) {}

/**
 * Person only. Each window command sent from now on, in the order sent.
 * A reader that falls behind keeps the latest `WINDOW_COMMANDS_HELD` it
 * has not read. Ends when the engine stops.
 */
export class WatchWindowCommands extends Rpc.make("WatchWindowCommands", {
  success: WindowCommandSent,
  error: Forbidden,
  stream: true,
}) {}

/** How many window commands a reader that falls behind keeps, the latest. */
export const WINDOW_COMMANDS_HELD = 16

/**
 * What main does when the page asks, each id one action main runs: the
 * one its menu item runs, where it has one. The window's Choose File…
 * buttons and the command palette's rows are the page's way to them, as
 * it can show no dialog of the OS's and reach no file. The page sends one
 * (`SendAppCommand`), and main runs each it hears (`WatchAppCommands`).
 * Main shows how it went as it does for its menu item: in a dialog of its
 * own, by reloading the page, or by a setting it changed. The welcome
 * screen's Install command line tool asks with `InstallCli` instead, which
 * answers why main couldn't install, for the window to say. `closeRunbook`
 * is the window's Close Runbook, from its Header menu and its palette:
 * main closes the shown session (`shownSession`) as File > Close Runbook
 * does, so every Close Runbook closes the one session the engine says is
 * shown, and reloads the page.
 */
export const APP_COMMANDS = [
  "openRunbook",
  "installCli",
  "uninstallCli",
  "chooseCustomCa",
  "closeRunbook",
] as const
export const AppCommand = Schema.Literals(APP_COMMANDS)
export type AppCommand = typeof AppCommand.Type

/** One app command, as `WatchAppCommands` streams it. */
export const AppCommandSent = Schema.Struct({ command: AppCommand })
export type AppCommandSent = typeof AppCommandSent.Type

/**
 * Person only. Asks main to run `command`: every `WatchAppCommands` open
 * now hears it once. With none open, nobody hears it, and nothing keeps it
 * for later.
 */
export class SendAppCommand extends Rpc.make("SendAppCommand", {
  payload: { command: AppCommand },
  error: Forbidden,
}) {}

/**
 * Person only. Each app command sent from now on, in the order sent. A
 * reader that falls behind keeps the latest `APP_COMMANDS_HELD` it has not
 * read. Ends when the engine stops.
 */
export class WatchAppCommands extends Rpc.make("WatchAppCommands", {
  success: AppCommandSent,
  error: Forbidden,
  stream: true,
}) {}

/** How many app commands a reader that falls behind keeps, the latest. */
export const APP_COMMANDS_HELD = 16

/**
 * Person only. Opens the runbook the remote source `source` names (a
 * GitHub or GitLab link, or a go-getter source), as File > Open from URL…
 * does: main clones it, and opens the runbook it names there in place of
 * the runbook the window shows, as File > Open Runbook… opens a file, then
 * shows it. It answers once the clone is done and the runbook waits to
 * open: what keeps it from opening after that goes where a launch's goes.
 * Main serves it (`RemoteRunbooks`), and an engine with no app's main, as
 * the CLI's, answers `RemoteSourceError` for every source.
 *
 * - `RemoteSourceError` when the source doesn't parse, its repository
 *   can't be cloned, or it names no runbook: `url` is the source without
 *   its credentials, and `message` says what to do.
 * - Interrupted, as when the person cancels, the clone stops and nothing
 *   opens.
 */
export class OpenFromUrl extends Rpc.make("OpenFromUrl", {
  payload: { source: Schema.String.check(Schema.isMaxLength(LIMITS.maxRemoteSourceLength)) },
  error: Schema.Union([RemoteSourceError, Forbidden]),
}) {}

/**
 * Person only. Installs the `runbooks` command for the welcome screen's
 * Install command line tool: main installs it as its menu item does, one
 * install or uninstall at a time with the item's, and says it installed
 * it, or found it installed, in its own dialog, as the item does. It
 * answers once main is done, and why main couldn't install it is its
 * answer, for the window to say, where the item says it in an error box.
 * Main serves it (`CliInstaller`), and an engine with no app's main, as
 * the CLI's, answers `CliInstallError` every time.
 *
 * - Succeeds once the command is installed, or was, or the person
 *   cancelled the administrator prompt, which nothing reports.
 * - `CliInstallError` when it isn't: `message` says why, as that a
 *   development build can't install it, or that main is already
 *   installing or uninstalling it.
 * - Interrupted, main's install runs on, and only its answer is lost.
 */
export class InstallCli extends Rpc.make("InstallCli", {
  error: Schema.Union([CliInstallError, Forbidden]),
}) {}

/** A path `PickPath` takes or gives: absolute, of at most `LIMITS.maxPickedPathLength` characters. */
const PickedPathText = AbsolutePath.check(Schema.isMaxLength(LIMITS.maxPickedPathLength))

/** What came of a person's pick (`PickPath`): the path picked, or that they cancelled. */
export const PickedPath = Schema.Union([
  Schema.TaggedStruct("Picked", { path: PickedPathText }),
  Schema.TaggedStruct("Cancelled", {}),
]).annotate({ identifier: "PickedPath" })
export type PickedPath = typeof PickedPath.Type

/**
 * Person only. Shows the OS's dialog for the person to pick a folder or a
 * file (`kind`) on this machine, over the app's window, starting in
 * `startIn` when it is given, and answers the path they picked, or that
 * they cancelled. Only a person's click in the window asks, as a form's
 * Browse… does: the engine shows no dialog of its own, and MCP has no
 * tool for it. What the window does with the path is its own: a form
 * enters it as if it were typed, so the field checks it as it checks any
 * typed path. Main serves it (`PathPicker`), one dialog at a time, and an
 * engine with no app's main, as the CLI's, answers `PickPathError` every
 * time.
 *
 * - `PickPathError` when no dialog could be shown, one is already showing,
 *   or the dialog gave a path that isn't absolute, is longer than
 *   `LIMITS.maxPickedPathLength` or holds a control character, which a
 *   field's box would strip or draw as nothing: `message` says which.
 * - Interrupted, the dialog stays until the person closes it, and only
 *   its answer is lost.
 */
export class PickPath extends Rpc.make("PickPath", {
  payload: { kind: PathKind, startIn: Schema.optionalKey(PickedPathText) },
  success: PickedPath,
  error: Schema.Union([PickPathError, Forbidden]),
}) {}

/**
 * What main tells the window of a launch: why the runbook it named did
 * not open, or that a drop opened the first of several files. `type` is
 * its kind, `message` its heading and `detail` its lines, one to each
 * line break. Main says a later launch's in a box on the window, and
 * keeps the app's own launch's for the window to take
 * (`TakeLaunchNotice`). Main writes each line without a secret, cut to
 * a few hundred characters (packages/app-main/src/launch.ts `noticeOf`).
 */
export const LaunchNotice = Schema.Struct({
  type: Schema.Literals(["error", "info"]),
  message: Schema.String,
  detail: Schema.String,
})
export type LaunchNotice = typeof LaunchNotice.Type

/**
 * Person only. Why the runbook the app's own command line named did not
 * open (`LaunchNotice`), which main finds before it serves the window:
 * the first ask takes it, and each ask after gets `null`, so a page main
 * reloads, as for a later launch's runbook, doesn't show it again. `null`
 * when it opened or the command line named none, and from an engine with
 * no app's main, as the CLI's (`FirstLaunch`).
 */
export class TakeLaunchNotice extends Rpc.make("TakeLaunchNotice", {
  success: Schema.NullOr(LaunchNotice),
  error: Forbidden,
}) {}

/**
 * While agent access is off (`Settings.agentAccess`), every command an
 * agent sends is `Forbidden`, whatever the command: reads, streams and
 * settings too. Agent access is read as each command arrives, so a command
 * an agent sent before it was turned off runs on. The engine's handlers
 * serve it (`EngineHandlers`), so a transport serves it with them and
 * cannot leave it out.
 */
export class AgentAccessMiddleware extends RpcMiddleware.Service<
  AgentAccessMiddleware,
  { requires: Caller }
>()("@runbooks/core/engine/AgentAccessMiddleware", { error: Forbidden }) {}

export const EngineProtocol = RpcGroup.make(
  OpenSession,
  CloseSession,
  ListSessions,
  GetSession,
  GetDocument,
  TrustSession,
  ForgetTrust,
  RenameSession,
  ListSavedSessions,
  ResumeSession,
  ResetSession,
  DeleteSavedSession,
  LaunchRunbook,
  GetSessionFolder,
  Events,
  ReadEvents,
  GetBlock,
  GetScriptFiles,
  GetGeneratedFiles,
  ReviewGeneratedFiles,
  GetRepositories,
  GetRepositoryChanges,
  GetRepositoryInfo,
  GetRepositoryFolder,
  GetRepositoryFile,
  GetNextFiles,
  Lookup,
  PreviewMarkdown,
  SetValues,
  EnterOutputs,
  MarkDone,
  ConfirmValues,
  RunBlock,
  CancelBlock,
  ResetBlock,
  ReloadFiles,
  WaitForBlock,
  GetOutputs,
  ActOnCredential,
  ResolveApproval,
  GetSettings,
  ChangeSettings,
  HideInRunbook,
  WatchSettings,
  WatchAgentListener,
  WatchLoginPath,
  SendWindowCommand,
  WatchWindowCommands,
  SendAppCommand,
  WatchAppCommands,
  OpenFromUrl,
  InstallCli,
  PickPath,
  GetCustomCa,
  TakeLaunchNotice,
)
  // Each wraps the ones before it: CallerMiddleware runs first, and gives the next the caller.
  .middleware(AgentAccessMiddleware)
  .middleware(CallerMiddleware)
export type EngineCommand = RpcGroup.Rpcs<typeof EngineProtocol>

/** What a transport's server needs to serve the protocol: what `EngineHandlers` gives. */
export type EngineServed = Rpc.ToHandler<EngineCommand> | AgentAccessMiddleware

/** A client of the engine, as every transport gives one. */
export type EngineClient = RpcClient.RpcClient<EngineCommand, RpcClientError.RpcClientError>

/**
 * The commands only a person sends. An agent's is `Forbidden`, whatever
 * the settings say, and MCP has no tool for it: trusting a session,
 * renaming one, listing, switching to, starting over and deleting saved
 * ones, opening what a launch of the app names, reading an open one's
 * folder, taking files a block names (which keeps its trust), answering an
 * approval, changing a setting, asking the window or main to act or
 * hearing either asked, opening a runbook from a URL, installing the
 * `runbooks` command, picking a path in the OS's dialog, asking a task
 * what its block lists for the person to choose from (`Lookup`), entering
 * a value in place of an output a task's `env` reads, which the block then
 * runs without waiting for (`EnterOutputs`), marking a block done by hand
 * (`MarkDone`), drawing a
 * text the person is writing as markdown for a preview (`PreviewMarkdown`),
 * reading the custom CA file's certificates, whether main reads PATH again, taking
 * why the app's own launch did not open, a task's next files, and the Files panel's: the generated files and a
 * repository's files, folders and changes, which no read redacts, the
 * repositories it lists, what each has checked out, and which generated
 * files the person reviewed.
 */
export const PERSON_ONLY = [
  "TrustSession",
  "ForgetTrust",
  "RenameSession",
  "ListSavedSessions",
  "ResumeSession",
  "ResetSession",
  "DeleteSavedSession",
  "LaunchRunbook",
  "GetSessionFolder",
  "ReloadFiles",
  "GetGeneratedFiles",
  "ReviewGeneratedFiles",
  "GetRepositories",
  "GetRepositoryChanges",
  "GetRepositoryInfo",
  "GetRepositoryFolder",
  "GetRepositoryFile",
  "GetNextFiles",
  "EnterOutputs",
  "MarkDone",
  "Lookup",
  "PreviewMarkdown",
  "ResolveApproval",
  "ChangeSettings",
  "HideInRunbook",
  "SendWindowCommand",
  "WatchWindowCommands",
  "SendAppCommand",
  "WatchAppCommands",
  "OpenFromUrl",
  "InstallCli",
  "PickPath",
  "GetCustomCa",
  "WatchLoginPath",
  "TakeLaunchNotice",
] as const satisfies ReadonlyArray<EngineCommand["_tag"]>
export type PersonOnly = (typeof PERSON_ONLY)[number]

/**
 * A request as `takenInInstructionMode` reads it: its command, and for
 * `ResolveApproval` whether it approves. A window's view request is one
 * as it is.
 */
export type InstructionModeRequest =
  | { readonly _tag: Exclude<EngineCommand["_tag"], "ResolveApproval"> }
  | { readonly _tag: "ResolveApproval"; readonly approve: boolean }

/**
 * Whether instruction mode (`Settings.instructionMode`) takes `request`,
 * from a person and an agent alike. The mode runs nothing, and nothing it
 * starts may reach a machine, a login or a git host, so the engine refuses
 * the commands that run or stop a block, reset it, act on a sign-in, ask a
 * block's lookup or approve what an agent asked (`InstructionModeOn`), and
 * the window sends only a form's values (`SetValues`) of what a view asks.
 * Everything else is taken: reading, entering and confirming values,
 * marking done, trusting, reloading, the Files panel's reads, opening and
 * closing sessions, denying an approval, and the settings.
 *
 * Every command is named, with no default, so a command added to
 * `EngineProtocol` fails the typecheck here until it is classified.
 */
export function takenInInstructionMode(request: InstructionModeRequest): boolean {
  switch (request._tag) {
    case "RunBlock":
    case "CancelBlock":
    case "ResetBlock":
    case "ActOnCredential":
    case "Lookup":
      return false
    // Approving starts what an agent asked for; denying starts nothing.
    case "ResolveApproval":
      return !request.approve
    case "OpenSession":
    case "CloseSession":
    case "ListSessions":
    case "GetSession":
    case "GetDocument":
    case "TrustSession":
    case "ForgetTrust":
    case "RenameSession":
    case "ListSavedSessions":
    case "ResumeSession":
    case "ResetSession":
    case "DeleteSavedSession":
    case "LaunchRunbook":
    case "GetSessionFolder":
    case "Events":
    case "ReadEvents":
    case "GetBlock":
    case "GetScriptFiles":
    case "GetGeneratedFiles":
    case "ReviewGeneratedFiles":
    case "GetRepositories":
    case "GetRepositoryChanges":
    case "GetRepositoryInfo":
    case "GetRepositoryFolder":
    case "GetRepositoryFile":
    case "GetNextFiles":
    case "PreviewMarkdown":
    case "SetValues":
    case "EnterOutputs":
    case "MarkDone":
    case "ConfirmValues":
    case "ReloadFiles":
    case "WaitForBlock":
    case "GetOutputs":
    case "GetSettings":
    case "ChangeSettings":
    case "HideInRunbook":
    case "WatchSettings":
    case "WatchAgentListener":
    case "WatchLoginPath":
    case "SendWindowCommand":
    case "WatchWindowCommands":
    case "SendAppCommand":
    case "WatchAppCommands":
    case "OpenFromUrl":
    case "InstallCli":
    case "PickPath":
    case "GetCustomCa":
    case "TakeLaunchNotice":
      return true
  }
}

/**
 * The MCP baseline is the ten tools of 0.34.0's in-app server. Each maps
 * to the command that serves it, and keeps its name. Its arguments and
 * results are the command's payload and success, as every MCP tool's are,
 * not 0.34.0's: `block`, not `block_id`, and `{ _tag: "Started", run }`,
 * not `{ started: true }`, as each tool is generated from its command,
 * with no adapter. 0.34.0's CLI server, `runbooks mcp`, has another ten:
 * open_runbook, get_runbook, run_all, skip_block, close_runbook, and five
 * of the names here. Matching it would change this table, and `run_all`
 * and `skip_block` would need commands.
 */
export const BASELINE_MCP_TOOLS = {
  list_sessions: "ListSessions",
  get_session: "GetSession",
  get_block: "GetBlock",
  set_inputs: "SetValues",
  confirm_inputs: "ConfirmValues",
  run_block: "RunBlock",
  act_on_block: "ActOnCredential",
  wait_for_block: "WaitForBlock",
  cancel_block: "CancelBlock",
  get_outputs: "GetOutputs",
} as const satisfies Record<string, EngineCommand["_tag"]>
