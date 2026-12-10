/**
 * The engine: owns every open session and serves the protocol's session
 * and block commands. It is headless; the app window, the CLI and MCP reach
 * it through a transport. The registry is passed in, so the core never
 * imports the blocks.
 */
import path from "node:path"
import {
  Clock,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Random,
  Redacted,
  Ref,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect"
import type { Rpc } from "effect/rpc"
import {
  type BlockId,
  type LookupBadRequest,
  type LookupFailed,
  type Question,
  type ResumedCheck,
  type RunbookPath,
  type TaskError,
  type TaskEvent,
  TaskFailed,
  TaskTimedOut,
} from "@runbooks/blocks-core/contract"
import {
  lookupOf,
  type Registry,
  type ServicesOf,
  viewDataOf,
} from "@runbooks/blocks-core/registry"
import { CredentialProviders } from "../credential/provider.ts"
import { bugInRunbooks } from "../errors/bug.ts"
import { prepareStateDir } from "../credential/stateDir.ts"
import { type FileFact, readRunbookFile } from "../document/files.ts"
import { loadRunbook } from "../document/load.ts"
import { withinRenderSize } from "../domain/files/renderSize.ts"
import { BoilerplateRenderer } from "../services/BoilerplateRenderer.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { GitClient } from "../services/GitClient.ts"
import { PreviewParser } from "../services/PreviewParser.ts"
import { SystemTrust } from "../services/SystemTrust.ts"
import { Trash } from "../services/Trash.ts"
import {
  AbsolutePath,
  type ActOnCredential,
  type CancelBlock,
  Caller,
  type CloseSession,
  type EventEnvelope,
  type Events,
  Forbidden,
  type ForgetTrust,
  type GetBlock,
  type GetGeneratedFiles,
  type ReviewGeneratedFiles,
  type GetRepositories,
  type GetRepositoryChanges,
  type GetRepositoryFile,
  type GetRepositoryFolder,
  type GetRepositoryInfo,
  type GetScriptFiles,
  type GetNextFiles,
  type Lookup,
  type GetDocument,
  type GetOutputs,
  type GetSession,
  LIMITS,
  type LoginPathState,
  NoRepository,
  type ConfirmValues,
  type ListSessions,
  type OpenSession,
  type Origin,
  type PersonOnly,
  type PreviewMarkdown,
  type ReadEvents,
  type ReloadFiles,
  type RenameSession,
  type LaunchRunbook,
  type GetSessionFolder,
  type ListSavedSessions,
  type ResumeSession,
  type ResetSession,
  type DeleteSavedSession,
  type ResetBlock,
  type ResolveApproval,
  type RunBlock,
  RunbookUnreadable,
  SessionBusy,
  SessionId,
  type SetValues,
  type EnterOutputs,
  type MarkDone,
  TrustNotForgotten,
  type TrustSession,
  UnknownSequence,
  UnknownSession,
  type WaitForBlock,
  type WatchMode,
} from "./protocol.ts"
import {
  baseEnvironment,
  leftOutOfBase,
  type PathNotRead,
  providerEnvironment,
  withLiveEnvironment,
} from "./env.ts"
import { saidPath } from "../domain/boilerplate/said.ts"
import { readRepositoryChanges } from "../domain/files/changes.ts"
import {
  readRepositoryFile,
  readRepositoryFolder,
  readRepositoryInfo,
} from "../domain/files/repositoryFiles.ts"
import { readGeneratedFiles } from "../domain/files/generated.ts"
import { digestFiles, readNextFiles } from "../domain/files/nextFiles.ts"
import {
  emptyReview,
  markGenerated,
  type ReviewState,
  reviewFiles,
} from "../domain/files/review.ts"
import { sessionNameCandidates, sessionNameProblem } from "../domain/sessions/names.ts"
import { RANDOM_BYTES, sessionIdAt } from "../domain/sessions/ids.ts"
import { resolvePaths, sessionRoots } from "./roots.ts"
import { copyGenerated, makeRunFiles, readRunFiles } from "./runFiles.ts"
import { readPlanDir } from "../domain/plan/planDir.ts"
import {
  type FormValues,
  makeSession,
  type ParsedRunbook,
  type ReloadFilesFrom,
  type Runner,
  type RunbookReload,
  type Session,
} from "./session.ts"
import {
  problemOf,
  resumeOf,
  reviewedOf,
  savedReviewIn,
  savedReviewOf,
  type SavedSession,
  SessionStore,
  sessionsUnreadable,
} from "./sessionStore.ts"
import { SettingsStore } from "./settings.ts"
import { watchSession } from "./watcher.ts"

/** Serves one protocol command, with the command's own payload, success and error types. */
type Command<R extends Rpc.Any, Requires = never> = (
  payload: Rpc.Payload<R>,
) => Effect.Effect<Rpc.Success<R>, Rpc.Error<R>, Requires>

export interface EngineShape {
  /**
   * Resumes the runbook's most recently used saved session, unless that
   * one is open or opening (a session is open at most once), is being
   * deleted, or was finished; otherwise starts one.
   */
  readonly openSession: Command<typeof OpenSession, Caller>
  /** Interrupts the session's runs and ends its event streams. An agent closes only a session an agent opened. */
  readonly closeSession: Command<typeof CloseSession, Caller>
  readonly listSessions: Effect.Effect<Rpc.Success<typeof ListSessions>>
  readonly getSession: Command<typeof GetSession>
  /** The document the session holds, with the errors the engine found in it. */
  readonly getDocument: Command<typeof GetDocument>
  /**
   * Person only. With `remember`, once the session is trusted, remembers
   * the runbook's hashes as trusted until it changes, and tells each of its
   * open sessions.
   */
  readonly trustSession: Command<typeof TrustSession, Caller>
  /** Person only. Its open sessions stay trusted while they are open. */
  readonly forgetTrust: Command<typeof ForgetTrust, Caller>
  /** Person only. */
  readonly renameSession: Command<typeof RenameSession, Caller>
  /** Person only. */
  readonly listSavedSessions: Command<typeof ListSavedSessions, Caller>
  /** Person only. */
  readonly launchRunbook: Command<typeof LaunchRunbook, Caller>
  /** Person only. */
  readonly getSessionFolder: Command<typeof GetSessionFolder, Caller>
  /** Person only. */
  readonly resumeSession: Command<typeof ResumeSession, Caller>
  /** Person only. */
  readonly resetSession: Command<typeof ResetSession, Caller>
  /** Person only. */
  readonly deleteSavedSession: Command<typeof DeleteSavedSession, Caller>
  readonly events: (
    payload: Rpc.Payload<typeof Events>,
  ) => Stream.Stream<EventEnvelope, UnknownSession | UnknownSequence>
  readonly readEvents: Command<typeof ReadEvents>
  readonly getBlock: Command<typeof GetBlock>
  /** A person's and an agent's alike, as `getBlock`. */
  readonly getScriptFiles: Command<typeof GetScriptFiles>
  /** Person only: what a run writes may hold a value no read redacts. */
  readonly getNextFiles: Command<typeof GetNextFiles, Caller>
  /** Person only: a generated file may hold a value no read redacts. */
  readonly getGeneratedFiles: Command<typeof GetGeneratedFiles, Caller>
  /** Person only, as `getGeneratedFiles`. */
  readonly reviewGeneratedFiles: Command<typeof ReviewGeneratedFiles, Caller>
  /** Person only, as the Files panel's other reads. */
  readonly getRepositories: Command<typeof GetRepositories, Caller>
  /** Person only: a repository's file may hold a value no read redacts. */
  readonly getRepositoryChanges: Command<typeof GetRepositoryChanges, Caller>
  /** Person only, as the Files panel's other reads. */
  readonly getRepositoryInfo: Command<typeof GetRepositoryInfo, Caller>
  /** Person only, as the Files panel's other reads. */
  readonly getRepositoryFolder: Command<typeof GetRepositoryFolder, Caller>
  /** Person only: a repository's file may hold a value no read redacts. */
  readonly getRepositoryFile: Command<typeof GetRepositoryFile, Caller>
  /** Person only: what an account can see is the person's to choose from. */
  readonly lookup: Command<typeof Lookup, Caller>
  /** Person only: what a preview draws is the person's to look at. The text is never logged. */
  readonly previewMarkdown: Command<typeof PreviewMarkdown, Caller>
  /** Enters values as if typed. An agent's are reviewed; a value a person changes is not. */
  readonly setValues: Command<typeof SetValues, Caller>
  /** Person only: the block then runs without the output's block, which the runbook made it wait for. */
  readonly enterOutputs: Command<typeof EnterOutputs, Caller>
  /** Person only: the mark says the person did the block's step by hand. */
  readonly markDone: Command<typeof MarkDone, Caller>
  /** An agent's counts every field the form shows as reviewed, defaults included; a person's changes nothing. */
  readonly confirmValues: Command<typeof ConfirmValues, Caller>
  /**
   * Runs a task or submits a form. An agent's is refused until every field
   * it reads is reviewed, and its task's run waits for the person's approval
   * while `confirmAgentRuns` is on.
   */
  readonly runBlock: Command<typeof RunBlock, Caller>
  readonly cancelBlock: Command<typeof CancelBlock>
  readonly resetBlock: Command<typeof ResetBlock>
  /** Person only: a reload keeps the session's trust. */
  readonly reloadFiles: Command<typeof ReloadFiles, Caller>
  readonly waitForBlock: Command<typeof WaitForBlock>
  readonly getOutputs: Command<typeof GetOutputs>
  /**
   * Confirm a detected login, sign in, choose a target, sign out. Refused in
   * a state that does not take it. An agent's that uses or forgets a login
   * waits for the person's approval while `confirmAgentRuns` is on.
   */
  readonly actOnCredential: Command<typeof ActOnCredential, Caller>
  /** Person only: approves or denies what an agent asked for. */
  readonly resolveApproval: Command<typeof ResolveApproval, Caller>
  /**
   * Person only: whether the entry point's reads of PATH fail
   * (`LiveEnvironment.reads`), now and after each change. With none, `Read`.
   */
  readonly watchLoginPath: Stream.Stream<LoginPathState, Forbidden, Caller>
  /**
   * Not a protocol command, and no client reaches it (`serveEngine`): what
   * a session's watcher does once its runbook is saved, in a watch mode the
   * person chose at open. Reads the runbook and the files its blocks name
   * from disk again, and reloads the session with them (`Session.reload`),
   * each file at the text the session holds when `from` is `held`.
   */
  readonly reloadRunbook: (
    session: SessionId,
    from: ReloadFilesFrom,
  ) => Effect.Effect<RunbookReload, UnknownSession>
  /**
   * Not a protocol command, and no client reaches it (`serveEngine`): what
   * a session's watcher does when files its runbook names change on disk.
   * Reads each of `paths` from the runbook's folder, once, and gives the
   * session what it read (`Session.filesChanged`).
   */
  readonly filesChanged: (
    session: SessionId,
    paths: ReadonlyArray<RunbookPath>,
  ) => Effect.Effect<void, UnknownSession>
}

/**
 * What the entry point sets, or unsets, over the process environment after
 * the engine starts (`EngineOptions.liveEnvironment`), and how it reads PATH
 * again for a run that asks for that.
 */
export interface LiveEnvironment {
  /**
   * The variables now, read as each run's environment is built: a name
   * with a value replaces the process environment's, one with undefined is
   * unset. The app's main gives the custom CA's bundle variables
   * (packages/app-main/src/system/trust.ts), and PATH with the folders its
   * reads of the login shell added (system/shellEnvironment.ts).
   */
  readonly now: Effect.Effect<Readonly<Record<string, string | undefined>>>
  /**
   * Reads PATH again for a run whose block asks (`TaskBlock.freshPath`,
   * which says what the run is promised), and ends once a read that
   * started after the ask has ended: `now` then holds what it found. Gives
   * why PATH is the one from before, when that read failed or didn't
   * finish in time. It never fails.
   */
  readonly freshPath: Effect.Effect<Option.Option<PathNotRead>>
  /**
   * Whether its reads of PATH fail, now and then after each change, which
   * the window shows (`WatchLoginPath`). Absent: `Read`, and nothing more.
   */
  readonly reads?: Stream.Stream<LoginPathState>
}

/** What `WatchLoginPath` gives where the entry point reads no PATH again: `Read`, until the engine stops. */
const NO_PATH_READS: Stream.Stream<LoginPathState> = Stream.concat(
  Stream.succeed({ _tag: "Read" }),
  Stream.never,
)

export interface EngineOptions<R extends Registry> {
  readonly registry: R
  /** Checked against a runbook's `runbooks:` requirement. */
  readonly appVersion: string
  /**
   * The folder that holds each session's working folder, named by the
   * session's id: the app's `<userData>/v1/sessions/dirs`. Only the entry
   * point sets it; no protocol command names a root. A session retention
   * drops, or the person deletes, goes with its folder: to the trash where
   * the engine is given one (`Trash`), so its files can be taken back, and
   * deleted where it is not, as in the CLI.
   */
  readonly workingFolders: string
  /**
   * The folder that holds each session's credential provider state, by
   * session id and then block id, and the renders of its tasks' next
   * files (`renders`): the app's `<userData>/v1/sessions/state`.
   * Only the entry point sets it. A session retention drops, or the person
   * deletes, goes with its folder, deleted for good: it holds sign-ins.
   */
  readonly stateFolders: string
  /**
   * The app's process environment, read at the entry point. Every run's
   * environment starts from it, less the names every credential block in
   * the registry declares and the reserved ones.
   */
  readonly processEnvironment: Readonly<Record<string, string>>
  /**
   * Values taken out of every credential provider's words, as
   * `[REDACTED]`, before they are cut, beside the secrets of the
   * environment the provider runs with. `runbooks test` gives the secrets
   * of a test case's whole environment, other credential blocks' variables
   * among them, since a run's CI log is often public. Absent: none.
   */
  readonly secrets?: ReadonlyArray<Redacted.Redacted<string>>
  /**
   * What the entry point sets, or unsets, over `processEnvironment` after
   * the engine starts, and its reads of PATH for the runs that ask for one
   * (`LiveEnvironment`). The names the base leaves out stay out. A
   * credential provider's environment reads it when the provider opens,
   * and Check again opens it anew, so a tool installed since the app
   * started is found. Absent: nothing, and a run that asks for PATH to be
   * read again gets the PATH it has.
   */
  readonly liveEnvironment?: LiveEnvironment
  /**
   * Whether a task's own time limit (`TaskBlock.timeLimit`) applies.
   * `runbooks test` sets `"ignore"`: its `timeout` setting limits every step
   * instead, as today's test runner does. Absent: `"apply"`.
   */
  readonly blockTimeLimits?: "apply" | "ignore"
  /**
   * When the blocks that read a form get what is entered in it. Absent, or
   * `"afterSubmit"`: each field's starting value until the form's first
   * Submit, then each change, live, as today's app. `runbooks test` sets
   * `"live"`: today's test runner gives a test's inputs to each block that
   * reads them, with no Submit.
   */
  readonly formValues?: FormValues
  /**
   * A prefix for each credential block, by id, that the block asks the
   * environment under first, before the sources its props give, even when
   * they turn detection off. `runbooks test` sets each from a test step's
   * `env_prefix`, as today's test runner read a block's variables under it
   * first. Absent: none.
   */
  readonly envPrefixes?: ReadonlyMap<BlockId, string>
  /**
   * Whether a step that needs a tenant of a sign-in that is a service
   * principal waits for the sign-in to reach it. A service principal has no
   * user to sign in again, so its rows are shown and checked either way.
   * `runbooks test` and `runbooks mcp` set `"ignore"`: today's runner never
   * checked a service principal's tenants, so a step it ran still runs.
   * Absent: `"check"`, as the app does.
   */
  readonly servicePrincipalTenants?: "check" | "ignore"
}

/**
 * A render folder's, and the folder of renders it is in: owner only, as a
 * render holds a run's values in clear.
 */
const RENDER_FOLDER_MODE = 0o700

/**
 * The remote runbook files the engine keeps while it runs: those opened
 * last, and each with a session open. Every launch from a URL is a clone at
 * a new path, so the set would grow with each one; past this many, the
 * oldest go, but never one a session is open on.
 */
const MAX_REMOTE_RUNBOOKS = 256

/**
 * The most characters, as JSON, of the tree a preview gives
 * (`previewTree`), so the most the window is sent and walks: 24 times the
 * most text a preview takes, 1.57 million. The limits on the text do not
 * bound its tree, which is many times the text's size: the most text, of
 * lines of `>a`, comes to 1.59 million and is refused, and three quarters
 * of it is drawn.
 */
const MAX_PREVIEW_TREE_CHARS = 24 * LIMITS.maxPreviewMarkdownChars

const decodeSessionId = Schema.decodeSync(SessionId)
const isAbsolutePath = Schema.is(AbsolutePath)
/** Not a type guard: the payload is typed as a string whether or not a transport decoded it. */
const isAbsolute = (file: string): boolean => isAbsolutePath(file)

const unreadable = (file: string, message: string) =>
  Effect.fail(new RunbookUnreadable({ path: file, message }))

/** What the engine keeps of an open session, from its open until it closes. */
interface OpenEntry {
  readonly session: Session
  /** Who opened it: an agent closes only one an agent opened. */
  readonly opener: Origin
  /** Its watch mode, which a session that replaces it takes. */
  readonly watch: WatchMode
  /** The folder it was launched from, if any, which a session that replaces it takes. */
  readonly launchedFrom: Option.Option<string>
  /**
   * What the person reviewed of its generated files, and what the engine
   * last gave of them (review.ts): what a resumed session saved, at first.
   * What they reviewed is saved as it changes, one change at a time.
   */
  readonly review: {
    readonly state: Ref.Ref<ReviewState>
    readonly save: (state: ReviewState) => Effect.Effect<void>
    readonly one: Semaphore.Semaphore
  }
}

/**
 * Where a session id is in the engine. A command that opens, resumes,
 * replaces or deletes a session checks its id's entry and takes it in one
 * step, with no yield between, so an id has at most one Session. An id
 * with no entry is not open, and nothing is doing anything with it.
 *
 * - `Opening`: a saved session being resumed, or a new one being started,
 *   until it is open. A new one is saved before then, so it is its
 *   runbook's latest meanwhile: an open of the runbook starts a session of
 *   its own, and nothing resumes or deletes it.
 * - `Replacing`: open, and a reset or a switch is replacing it. It closes
 *   once its replacement opened, so nothing else replaces or resumes it.
 * - `Deleting`: saved, not open, and being deleted. Nothing resumes it.
 */
type SessionEntry =
  | { readonly _tag: "Opening" }
  | { readonly _tag: "Open"; readonly open: OpenEntry }
  | { readonly _tag: "Replacing"; readonly open: OpenEntry }
  | { readonly _tag: "Deleting" }

export class Engine extends Context.Service<Engine, EngineShape>()("@runbooks/core/engine/Engine") {
  /**
   * The engine for `registry`. It needs the services every block in the
   * registry asks for, and gives them to each run: a session can start a run
   * only once the person trusts it. Before that, the engine reads the runbook
   * and the files its blocks name, and nothing else: it opens no credential
   * provider. A provider opens with the CA bundle and proxy the settings
   * hold when it opens. Closing the layer closes every session.
   *
   * Each session saves what it holds through the `SessionStore`, and the
   * engine resumes it when the runbook is opened again (`openSession`).
   * Before it serves anything, it drops the sessions retention names, so
   * none of them is open: each one's working folder first, to the trash
   * where there is one, then its state folder, then what it saved. A
   * session whose working folder the trash refuses, or whose folders
   * cannot be deleted, is kept, and retention names it again at the next
   * start. The person deletes a saved session the same way
   * (`deleteSavedSession`).
   */
  static readonly layer = <R extends Registry>(
    options: EngineOptions<R>,
  ): Layer.Layer<
    Engine,
    never,
    | FileSystem
    | CredentialProviders
    | SettingsStore
    | SessionStore
    | BoilerplateRenderer
    | GitClient
    | Exclude<ServicesOf<R>, Scope.Scope>
  > =>
    Layer.effect(
      Engine,
      Effect.gen(function* () {
        const { registry, appVersion, workingFolders, stateFolders } = options
        const providers = yield* CredentialProviders
        const settings = yield* SettingsStore
        const store = yield* SessionStore
        const files = yield* FileSystem
        const renderer = yield* BoilerplateRenderer
        const previews = yield* PreviewParser
        const trash = yield* Effect.serviceOption(Trash)
        /**
         * Deletes the session's folders: its working folder to the trash,
         * where there is one, so its files can be taken back; then its
         * credential provider state for good, since it holds sign-ins. A
         * working folder the trash refuses keeps both. Why one could not
         * go, if one could not.
         */
        const dropFolders = (id: SessionId) =>
          Effect.gen(function* () {
            const working = path.join(workingFolders, id)
            if (Option.isSome(trash)) yield* trash.value.move(working)
            else yield* files.rm(working, { recursive: true, force: true })
            yield* files.rm(path.join(stateFolders, id), { recursive: true, force: true })
          }).pipe(
            Effect.as(undefined),
            Effect.catch((error) =>
              Effect.succeed(
                `its folder ${error.path} could not be ${error._tag === "TrashError" ? "moved to the trash" : "deleted"}: ${error.cause instanceof Error ? error.cause.message : String(error.cause)}`,
              ),
            ),
          )
        for (const expired of yield* store.expired) {
          const kept = yield* dropFolders(expired)
          if (kept === undefined) yield* store.forget(expired)
          else yield* Effect.logWarning(`Session ${expired} was kept: ${kept}`)
        }
        // Where the entry point reads the system's trust store again: the app's main.
        const systemTrust = yield* Effect.serviceOption(SystemTrust)
        const rereadTrust = Option.match(systemTrust, {
          onNone: () => Effect.void,
          onSome: ({ reread }) => Effect.asVoid(reread),
        })
        // A plugin gets main's file of what it trusts, never the custom CA setting's own.
        const network = Effect.gen(function* () {
          const {
            settings: { proxy },
          } = yield* settings.get
          return {
            caBundleFile: Option.isSome(systemTrust)
              ? yield* systemTrust.value.caBundleFile
              : Option.none<string>(),
            proxy: Option.fromNullOr(proxy),
          }
        })
        const agents = Effect.map(
          settings.get,
          ({ settings: { agentAccess, confirmAgentRuns } }) => ({
            access: agentAccess,
            confirm: confirmAgentRuns,
          }),
        )
        const instructionNow = Effect.map(
          settings.get,
          ({ settings: { instructionMode } }) => instructionMode,
        )
        const base = baseEnvironment(options.processEnvironment, registry)
        const leftOut = leftOutOfBase(registry)
        /** The base as a run starting now reads it, with the entry point's live variables over it. */
        const baseNow =
          options.liveEnvironment === undefined
            ? Effect.succeed(base)
            : Effect.map(options.liveEnvironment.now, (live) =>
                withLiveEnvironment(base, live, leftOut),
              )
        // The layer's context holds the layer's own scope too. A resource held
        // there would outlast its run, so a run gets a scope of its own in its
        // place, and the run files get the FileSystem alone.
        const services = yield* Effect.context<ServicesOf<R>>()
        const fileSystem = Context.pick(FileSystem)(yield* Effect.context<FileSystem>())
        /** What the Files panel's repository reads run git and read files with. */
        const repositoryReads = Context.pick(
          FileSystem,
          GitClient,
        )(yield* Effect.context<FileSystem | GitClient>())
        /** Handed to a session when the person trusts it, and not before. */
        const runner: Runner = {
          start: (block, props, input, scope) => {
            // The block is one of `registry`'s, so what it asks for is in `ServicesOf<R>`.
            const run: Stream.Stream<
              TaskEvent<string, unknown>,
              TaskError,
              ServicesOf<R>
            > = block.run(props, input)
            const limit =
              options.blockTimeLimits === "ignore" ? undefined : block.timeLimit?.(props)
            const limited =
              limit === undefined
                ? run
                : Stream.interruptWhen(
                    run,
                    Effect.andThen(
                      Effect.sleep(limit),
                      Effect.fail(new TaskTimedOut({ afterMillis: limit })),
                    ),
                  )
            return Stream.provideContext(limited, Context.add(services, Scope.Scope, scope))
          },
          // A block's check, its question and its view data's read are each
          // made as the effect runs (`suspend`), so a block that throws as it
          // is asked, before it makes an effect, dies as one whose effect
          // dies, and its caller takes it so.
          checkResumed: (block, props, resumed) => {
            // As `start`'s run: the block is one of `registry`'s.
            const check: Effect.Effect<
              Option.Option<ResumedCheck>,
              never,
              ServicesOf<R>
            > = Effect.suspend(() => block.checkResumed?.(props, resumed) ?? Effect.succeedNone)
            return Effect.provideContext(check, services)
          },
          ask: (block, props, input) => {
            // As `start`'s run: the block is one of `registry`'s.
            const asked: Effect.Effect<
              Option.Option<Question>,
              never,
              ServicesOf<R>
            > = Effect.suspend(() => block.question?.ask(props, input) ?? Effect.succeedNone)
            return Effect.provideContext(asked, services)
          },
          resolve: (at, named, repository) =>
            resolvePaths(at, named, repository).pipe(Effect.provideContext(fileSystem)),
          makeRunFiles: Effect.provideContext(makeRunFiles, fileSystem),
          readRunFiles: (written) => Effect.provideContext(readRunFiles(written), fileSystem),
          copyGenerated: (from, to) => Effect.provideContext(copyGenerated(from, to), fileSystem),
          readPlan: (written) =>
            Effect.provideContext(readPlanDir(written.RUNBOOK_PLAN_DIR), fileSystem),
          // The block's state folder is made owner-only before its provider starts.
          openProvider: (provider, config) =>
            Effect.andThen(
              Effect.provideContext(prepareStateDir(config.stateDir), fileSystem),
              providers.open(provider, config),
            ),
          // As `ask`: made as it runs, so a block that throws as it is asked dies as its effect does.
          lookup: (block, props, input, request) => {
            const answered: Effect.Effect<
              Schema.Json,
              LookupFailed | LookupBadRequest,
              ServicesOf<R>
            > = Effect.suspend(
              () =>
                lookupOf(block)?.answer(props, input, request) ??
                bugInRunbooks(`a lookup was asked of ${block.name}, which declares none`),
            )
            return Effect.provideContext(answered, services)
          },
          readViewData: (block, props, input) => {
            // As `start`'s run: the block is one of `registry`'s. Made as it runs, as `ask` is.
            const read: Effect.Effect<unknown, never, ServicesOf<R>> = Effect.suspend(
              () => viewDataOf(block)?.read(props, input) ?? Effect.void,
            )
            return Effect.provideContext(read, services)
          },
          renderOutput: (block, props, reads, into) => {
            // As `start`'s run: the block is one of `registry`'s, and gets a scope of its own.
            const render: Effect.Effect<void, TaskError, ServicesOf<R> | Scope.Scope> =
              block.renderOutput?.(props, reads, into) ?? Effect.void
            // The render's folder is measured as it fills, and a render past the limit is stopped.
            return withinRenderSize(
              into,
              Effect.scopedWith((scope) =>
                Effect.provideContext(render, Context.add(services, Scope.Scope, scope)),
              ),
            ).pipe(Effect.provideContext(fileSystem))
          },
          makeRenderFolder: (parent) =>
            Effect.acquireRelease(
              Effect.gen(function* () {
                yield* files.mkdir(parent, { recursive: true, mode: RENDER_FOLDER_MODE })
                const folder = path.join(parent, crypto.randomUUID())
                yield* files.mkdir(folder, { mode: RENDER_FOLDER_MODE })
                return folder
              }).pipe(
                Effect.mapError(
                  () =>
                    new TaskFailed({ message: "Runbooks could not make a folder to render in." }),
                ),
              ),
              (folder) => Effect.ignore(files.rm(folder, { recursive: true, force: true })),
            ),
          readNextFiles: (rendered, output, previous) =>
            Effect.provideContext(readNextFiles(rendered, output, previous), fileSystem),
          digestFiles: (folder, paths) =>
            Effect.provideContext(digestFiles(folder, paths), fileSystem),
        }
        /** Each session id's entry: the open sessions in the order they opened. */
        const entries = new Map<SessionId, SessionEntry>()
        /** The open session `session`'s entry, being replaced or not. */
        const openOf = (session: SessionId): OpenEntry | undefined => {
          const entry = entries.get(session)
          return entry?._tag === "Open" || entry?._tag === "Replacing" ? entry.open : undefined
        }
        /** Every open session's entry, in the order they opened. */
        const openEntries = (): ReadonlyArray<OpenEntry> =>
          Array.from(entries.values()).flatMap((entry) =>
            entry._tag === "Open" || entry._tag === "Replacing" ? [entry.open] : [],
          )
        /**
         * The runbook files launched as a remote source's clone
         * (`LaunchRunbook`'s `remote`), each with the source it was cloned
         * from: each in a folder main made for that open and removes as it
         * starts and quits, so a file stays remote while the engine runs, and
         * each session on it is (`SessionSummary`'s `remote`). It holds every
         * file a session is open on, however many that is: the session stays
         * remote however many were launched since. It holds the launch's own
         * file too, as no session is open on it yet. The other files, which no
         * session is open on, are bounded to the latest that fit under
         * `MAX_REMOTE_RUNBOOKS` with those two, the oldest going first. With
         * `MAX_REMOTE_RUNBOOKS` or more files in use, none of the others stays,
         * and the set holds the launch's file as well as them. A session
         * closed, then resumed once its file went, is not remote.
         */
        const remoteRunbooks = new Map<string, string>()
        const keepRemote = (file: string, source: string) => {
          // Opened again, it is the latest.
          remoteRunbooks.delete(file)
          remoteRunbooks.set(file, source)
          if (remoteRunbooks.size <= MAX_REMOTE_RUNBOOKS) return
          const inUse = new Set(openEntries().map(({ session }) => session.summary().path))
          for (const oldest of remoteRunbooks.keys()) {
            if (remoteRunbooks.size <= MAX_REMOTE_RUNBOOKS) break
            // `file` has no session yet: it opens once this returns.
            if (oldest !== file && !inUse.has(oldest)) remoteRunbooks.delete(oldest)
          }
        }
        /**
         * The sessions a launch of the runbook `file` may answer, in the order
         * listed: a person's, on the runbook, that no run or mark finished and that is
         * not closing or being replaced. A remote launch (`source`, what its
         * clone was made of) finds the sessions on a clone of that source,
         * wherever the clone is.
         */
        const answerable = (
          file: string,
          source: string | undefined,
        ): ReadonlyArray<readonly [SessionId, OpenEntry]> => {
          const found: Array<readonly [SessionId, OpenEntry]> = []
          for (const [id, entry] of entries) {
            if (entry._tag !== "Open" || entry.open.opener !== "person") continue
            const { session } = entry.open
            if (session.closing() || session.view().finished !== undefined) continue
            const runbook = session.summary().path
            if (source === undefined ? runbook === file : remoteRunbooks.get(runbook) === source)
              found.push([id, entry.open])
          }
          return found
        }
        /**
         * The open session a launch of the runbook `file` answers, if one is
         * open on it as it is on disk now: the last listed of the sessions
         * `answerable` finds whose document is the one `file` holds now (its
         * `hash.combined`, the one `trust` compares). With none, the runbook
         * opens in a session of its own, as an open of changed content
         * does: the launch reloads no session and trusts none, and the
         * session it opens is trusted only as any open of that content is. A
         * file that can't be read, or parses with errors, answers none, and
         * the open reports it. The answered session moves last in the list,
         * as it is the one the window shows.
         */
        const answeredBy = Effect.fnUntraced(function* (file: string, source: string | undefined) {
          if (answerable(file, source).length === 0) return undefined
          const read = yield* load(file).pipe(
            Effect.catchTag("RunbookUnreadable", () => Effect.succeed(undefined)),
          )
          if (read?._tag !== "Parsed") return undefined
          let answer: readonly [SessionId, OpenEntry] | undefined
          // Listed again: a session may have closed while the file was read.
          for (const found of answerable(file, source))
            if (found[1].session.documentHash().combined === read.document.hash.combined)
              answer = found
          if (answer === undefined) return undefined
          const [id, open] = answer
          entries.delete(id)
          entries.set(id, { _tag: "Open", open })
          return open.session
        })
        /**
         * Why a command can't take `session`, whose entry `entry` another
         * holds: SessionBusy while it is opening or being replaced, which
         * ends, and UnknownSession otherwise.
         */
        const refusal = (session: SessionId, entry: SessionEntry | undefined) =>
          entry?._tag === "Opening" || entry?._tag === "Replacing"
            ? new SessionBusy({ session })
            : new UnknownSession({ session })
        /** Ends `session`'s `tag` entry, which the command that took it owns. */
        const release = (session: SessionId, tag: "Opening" | "Deleting") =>
          Effect.sync(() => {
            if (entries.get(session)?._tag === tag) entries.delete(session)
          })
        const reviewOf = (session: SessionId) => {
          const found = openOf(session)
          return found === undefined
            ? Effect.fail(new UnknownSession({ session }))
            : Effect.succeed(found.review)
        }

        /**
         * The names of sessions opening, chosen and not yet theirs in an
         * open entry. Each name is chosen, or a rename checked, holding
         * `naming`: one open session's, one opening's and one saved
         * session's are three different names.
         */
        const claimed = new Set<string>()
        const naming = yield* Semaphore.make(1)
        const inUse = (name: string) =>
          claimed.has(name) || openEntries().some(({ session }) => session.name() === name)

        /** The first of `sessionNameCandidates` no open, opening or saved session has, claimed. */
        const claimName = (id: SessionId) =>
          naming.withPermit(
            Effect.gen(function* () {
              const random = yield* Random.Random
              const candidates = sessionNameCandidates(() => random.nextDoubleUnsafe(), id)
              const saved = new Set(yield* store.namesTaken(candidates))
              // The last candidate holds the id, which no other session has.
              const name =
                candidates.find((candidate) => !inUse(candidate) && !saved.has(candidate)) ??
                candidates.at(-1)!
              claimed.add(name)
              return name
            }),
          )

        /**
         * Closes `found`, the open session `session`. It is forgotten once
         * its close begins, however this ends. One cancelled before it
         * began stays open, to be closed again.
         */
        const closing = (session: SessionId, found: Session) =>
          Effect.ensuring(
            found.close,
            Effect.sync(() => {
              // Only while the id is still `found`'s: a reset or a switch closes the
              // session it replaces once its own opened, and by then that one may
              // have closed and opened again, as another Session under its id.
              if (found.closing() && openOf(session)?.session === found) entries.delete(session)
            }),
          )

        /** What a session that replaces `replacing` opens in: its watch mode, or `off`. */
        const replacedWatch = (replacing: SessionId | undefined): WatchMode =>
          (replacing === undefined ? undefined : openOf(replacing)?.watch) ?? "off"

        /** Closes `replaced`, which the session `opened` replaces, once it opened, and gives `opened`. */
        const replace = <A extends { readonly _tag: string }>(
          opened: A,
          replaced: { readonly id: SessionId; readonly found: Session } | undefined,
        ) =>
          opened._tag === "Opened" && replaced !== undefined
            ? Effect.as(closing(replaced.id, replaced.found), opened)
            : Effect.succeed(opened)

        /**
         * Runs `replacement`, a reset or a switch that replaces the open
         * session `session`, its entry `Replacing` until it ends.
         * UnknownSession when the session is not open, and SessionBusy when
         * another reset or switch is replacing it. The entry is taken in the
         * step that checks it: a yield between would let two replacements
         * through.
         */
        const withReplaced = <A, E, Requires>(
          session: SessionId,
          replacement: (found: Session) => Effect.Effect<A, E, Requires>,
        ) =>
          Effect.acquireUseRelease(
            Effect.suspend(() => {
              const entry = entries.get(session)
              if (entry?._tag !== "Open") return Effect.fail(refusal(session, entry))
              entries.set(session, { _tag: "Replacing", open: entry.open })
              return Effect.succeed(entry.open.session)
            }),
            replacement,
            (found) =>
              Effect.sync(() => {
                // Open again, unless it closed: the id may be another Session's by now.
                const entry = entries.get(session)
                if (entry?._tag === "Replacing" && entry.open.session === found)
                  entries.set(session, { _tag: "Open", open: entry.open })
              }),
          )

        /**
         * The open session `session`'s entry, for a command that answers its
         * view, or undefined when it is not open. SessionBusy while a reset
         * or a switch replaces it, or another command closes it, since it
         * closes once that one ends.
         */
        const openToShow = (
          session: SessionId,
        ): Effect.Effect<OpenEntry | undefined, SessionBusy> => {
          const entry = entries.get(session)
          if (
            entry?._tag === "Replacing" ||
            (entry?._tag === "Open" && entry.open.session.closing())
          )
            return Effect.fail(new SessionBusy({ session }))
          return Effect.succeed(entry?._tag === "Open" ? entry.open : undefined)
        }

        const newSessionId = Effect.map(Clock.currentTimeMillis, (millis) =>
          decodeSessionId(
            sessionIdAt(millis, crypto.getRandomValues(new Uint8Array(RANDOM_BYTES))),
          ),
        )

        const lookupEntry = (session: SessionId): Effect.Effect<OpenEntry, UnknownSession> => {
          const found = openOf(session)
          return found === undefined
            ? Effect.fail(new UnknownSession({ session }))
            : Effect.succeed(found)
        }
        const lookup = (session: SessionId): Effect.Effect<Session, UnknownSession> =>
          Effect.map(lookupEntry(session), (found) => found.session)

        /** The top folder of the repository `block`'s latest run registered, done. */
        const registered = (session: SessionId, block: BlockId) =>
          Effect.gen(function* () {
            const found = yield* lookup(session)
            const repository = found.repositories().find((ref) => ref.block === block)
            if (repository === undefined)
              return yield* new NoRepository({ session: found.id, block })
            return repository.path
          })

        /** Refuses an agent a command only a person sends (`PERSON_ONLY`). */
        const personOnly = (command: PersonOnly) =>
          Effect.gen(function* () {
            const { origin } = yield* Caller
            if (origin !== "person")
              return yield* new Forbidden({ command, origin, reason: "personOnly" })
          })

        /** The runbook at `file`, which is absolute, and the files its blocks name, read from disk now. */
        const load = (file: string) =>
          loadRunbook(file, registry, { appVersion }).pipe(
            Effect.provideContext(fileSystem),
            Effect.catchTags({
              FileNotFoundError: () => unreadable(file, `There is no file at ${saidPath(file)}.`),
              FileReadError: ({ cause }) =>
                unreadable(
                  file,
                  `${saidPath(file)} could not be read: ${cause instanceof Error ? cause.message : String(cause)}`,
                ),
            }),
          )

        /** Reads the session's runbook from disk, and reloads the session with it. */
        const reloadOf = (session: Session, from: ReloadFilesFrom) =>
          Effect.flatMap(
            load(session.summary().path).pipe(
              Effect.catchTag("RunbookUnreadable", ({ message }) =>
                Effect.succeed({ _tag: "Unreadable", message } as const),
              ),
            ),
            (read) => session.reload(read, from),
          )

        /** Reads `paths` from disk, and gives the session what it read. */
        const filesChangedOf = Effect.fnUntraced(function* (
          session: Session,
          paths: ReadonlyArray<RunbookPath>,
        ) {
          const folder = path.dirname(session.summary().path)
          const facts = new Map<RunbookPath, FileFact>()
          for (const named of paths)
            facts.set(
              named,
              yield* readRunbookFile(folder, named).pipe(Effect.provideContext(fileSystem)),
            )
          yield* session.filesChanged(facts)
        })

        /** What a session opened in `mode` runs to watch its runbook, if anything. */
        const watcherOf = (file: string, mode: WatchMode) =>
          mode === "off"
            ? {}
            : {
                watch: (
                  session: Session,
                  held: () => ReadonlyMap<RunbookPath, FileFact>,
                  source: () => string,
                ) =>
                  watchSession(mode, {
                    runbook: file,
                    files: held,
                    source,
                    sequence: () => session.view().sequence,
                    events: session.events,
                    filesChanged: (paths) => filesChangedOf(session, paths),
                    reload: (from) => reloadOf(session, from),
                    unwatched: session.unwatched,
                  }).pipe(Effect.provideContext(fileSystem)),
              }

        /** Opens a session of the loaded runbook as `id`, resuming `saved` when there is one. */
        const opened = Effect.fnUntraced(function* (
          file: string,
          loaded: ParsedRunbook,
          saved: Option.Option<SavedSession>,
          /** The runbook's last session, if a run or a mark finished it: this one starts in its place. */
          previousFinished: Option.Option<{ readonly at: number; readonly name: string }>,
          id: SessionId,
          name: string,
          watch: WatchMode,
          opener: Origin,
          /** The folder a launch opened it from, if one did: else a resumed one keeps its own. */
          launchedFrom: Option.Option<string>,
        ) {
          const finishedAt = Option.flatMap(saved, (found) => found.finishedAt)
          const launched = Option.orElse(launchedFrom, () =>
            Option.flatMap(saved, (found) => found.launchedFrom),
          )
          const { document } = loaded
          const firstSequence = Option.match(saved, {
            onNone: () => 0,
            onSome: (found) => found.nextSequence,
          })
          const remembered = yield* store.rememberedTrust(file)
          const saver = yield* store.keep({
            id,
            name,
            runbook: file,
            runbookHash: document.hash.runbook,
            createdAt: yield* Option.match(saved, {
              onNone: () => Clock.currentTimeMillis,
              onSome: (found) => Effect.succeed(found.createdAt),
            }),
            firstSequence,
            // A finished session the person resumed stays finished.
            finishedAt,
            launchedFrom: launched,
          })
          // A resumed session keeps its id, and with it its working and state folders.
          const session = yield* makeSession({
            id,
            name,
            runbook: loaded,
            appVersion,
            roots: sessionRoots(file, workingFolders, id),
            baseEnvironment: baseNow,
            freshPath: options.liveEnvironment?.freshPath ?? Effect.succeedNone,
            registry,
            stateFolder: path.join(stateFolders, id),
            providerEnvironment: (envNames) =>
              providerEnvironment(base, options.processEnvironment, envNames),
            providerEnvironmentNow: (envNames) =>
              Effect.map(baseNow, (now) =>
                providerEnvironment(now, options.processEnvironment, envNames),
              ),
            secrets: options.secrets ?? [],
            network,
            rereadTrust,
            agents,
            instructionMode: instructionNow,
            resume: Option.map(saved, (found) => resumeOf(document, found)),
            previousFinished: Option.map(previousFinished, (finished) => ({
              at: DateTime.makeUnsafe(finished.at),
              name: finished.name,
            })),
            saver,
            remembered,
            firstSequence,
            formValues: options.formValues ?? "afterSubmit",
            envPrefixes: options.envPrefixes ?? new Map(),
            servicePrincipalTenants: options.servicePrincipalTenants ?? "check",
            // One over the most a value may hold, so a longer text is known by its length.
            renderValue: (template, variables, timeLimitMillis) =>
              renderer
                .renderPreview(template, variables, {
                  timeLimitMillis,
                  maxChars: LIMITS.maxValuesChars + 1,
                })
                .pipe(
                  Effect.match({
                    onSuccess: ({ text, millis = 0 }) => ({
                      render: { _tag: "Rendered" as const, text },
                      millis,
                      tookTooLong: false,
                    }),
                    onFailure: (error) => ({
                      render: { _tag: "Failed" as const, error: error.message },
                      millis: error.millis ?? 0,
                      tookTooLong: error.tookTooLong === true,
                    }),
                  }),
                ),
            // For the session's lifetime. Opening its runbook again opens another
            // session, in its own mode, and changes nothing of this one's.
            ...watcherOf(file, watch),
          })
          // Its `Opening` entry, which its caller took, moves last, so the
          // open sessions are in the order they opened.
          entries.delete(session.id)
          entries.set(session.id, {
            _tag: "Open",
            open: {
              session,
              opener,
              watch,
              launchedFrom: launched,
              review: {
                state: Ref.makeUnsafe({
                  ...emptyReview,
                  ...Option.match(Option.flatMap(saved, savedReviewIn), {
                    onNone: () => ({}),
                    onSome: (review) => ({ reviewed: reviewedOf(review) }),
                  }),
                }),
                save: ({ reviewed }) => session.saveReview(savedReviewOf(reviewed)),
                one: Semaphore.makeUnsafe(1),
              },
            },
          })
          // Trust comes back only for the content it was given for: `trust` refuses another hash.
          // The person trusts the runbook as it is until it changes, whoever opens it.
          const held = session.documentHash().combined
          const trusted = Option.exists(remembered, (hashes) => hashes.combined === held)
            ? Option.some(held)
            : Option.flatMap(saved, (found) => found.trusted)
          if (Option.isSome(trusted)) yield* session.trust(trusted.value, runner)
          return { _tag: "Opened", session: session.view() } as const
        })

        /**
         * Opens a new session of the loaded runbook, as `opened` does, under
         * a new id and name. The id's entry is `Opening`, and the name
         * `claimed`, until the session is open or has failed.
         */
        const openedNew = Effect.fnUntraced(function* (
          file: string,
          loaded: ParsedRunbook,
          previousFinished: Option.Option<{ readonly at: number; readonly name: string }>,
          watch: WatchMode,
          opener: Origin,
          launchedFrom: Option.Option<string>,
        ) {
          const id = yield* newSessionId
          // Claimed and taken in an acquire, so no interrupt comes between them
          // and their release.
          return yield* Effect.acquireUseRelease(
            Effect.map(claimName(id), (name) => {
              entries.set(id, { _tag: "Opening" })
              return name
            }),
            (name) =>
              opened(
                file,
                loaded,
                Option.none(),
                previousFinished,
                id,
                name,
                watch,
                opener,
                launchedFrom,
              ),
            (name) =>
              Effect.andThen(
                release(id, "Opening"),
                Effect.sync(() => claimed.delete(name)),
              ),
          )
        })

        /**
         * Opens the runbook `file` for `origin` in `watch` (`off` with none),
         * as `OpenSession` does: its latest session, unless a run or a mark finished
         * it. A launch passes the folder it came from (`launchedFrom`).
         */
        const openRunbook = Effect.fnUntraced(function* (
          file: string,
          watch: WatchMode | undefined,
          origin: Origin,
          launchedFrom: Option.Option<string>,
        ) {
          // A transport decodes the payload; an in-process caller may not.
          if (!isAbsolute(file))
            return yield* unreadable(file, `${saidPath(file)} is not an absolute path.`)
          const result = yield* load(file)
          if (result._tag === "Invalid")
            return { _tag: "Invalid", errors: result.errors, warnings: result.warnings } as const
          const latest = yield* store.latest(file)
          const previousFinished =
            latest._tag === "Finished"
              ? Option.some({ at: latest.at, name: latest.name })
              : Option.none()
          return yield* Effect.acquireUseRelease(
            // Taken in the step that checks it: two opens of one runbook at once
            // would otherwise both resume it, as two sessions with one id. And in
            // an acquire, so no interrupt comes between the take and its release.
            Effect.sync(() => {
              const saved = Option.filter(
                latest._tag === "Resumable" ? Option.some(latest.session) : Option.none(),
                // One open, opening or being deleted (its folders are going) is none to resume.
                (found) => !entries.has(found.id),
              )
              if (Option.isSome(saved)) entries.set(saved.value.id, { _tag: "Opening" })
              return saved
            }),
            (saved) =>
              Option.isSome(saved)
                ? opened(
                    file,
                    result,
                    saved,
                    previousFinished,
                    saved.value.id,
                    saved.value.name,
                    watch ?? "off",
                    origin,
                    launchedFrom,
                  )
                : openedNew(file, result, previousFinished, watch ?? "off", origin, launchedFrom),
            (saved) => (Option.isSome(saved) ? release(saved.value.id, "Opening") : Effect.void),
          )
        })

        /**
         * Opens the saved session `session` for a person in `watch`, as
         * `ResumeSession` does: SessionBusy when another command is opening
         * it or replacing it now, and UnknownSession when it is not saved, is
         * being deleted now, or is open, as a launch finds one an agent
         * opened while it looked for the runbook.
         */
        const resumeSaved = Effect.fnUntraced(function* (
          session: SessionId,
          watch: WatchMode,
          launchedFrom: Option.Option<string>,
        ) {
          // Taken in the step that checks it, as `openRunbook` takes a resume, and
          // in an acquire, so no interrupt comes between the take and its release.
          return yield* Effect.acquireUseRelease(
            Effect.suspend(() => {
              const taken = entries.get(session)
              if (taken !== undefined) return Effect.fail(refusal(session, taken))
              entries.set(session, { _tag: "Opening" })
              return Effect.void
            }),
            () =>
              Effect.gen(function* () {
                const saved = yield* store.saved(session).pipe(Effect.mapError(sessionsUnreadable))
                if (Option.isNone(saved)) return yield* new UnknownSession({ session })
                const { runbook: file, name } = saved.value
                const result = yield* load(file)
                if (result._tag === "Invalid")
                  return {
                    _tag: "Invalid",
                    errors: result.errors,
                    warnings: result.warnings,
                  } as const
                return yield* opened(
                  file,
                  result,
                  saved,
                  Option.none(),
                  session,
                  name,
                  watch,
                  "person",
                  launchedFrom,
                )
              }),
            () => release(session, "Opening"),
          )
        })

        // Every session at once, so each one's running scripts are stopped together.
        yield* Effect.addFinalizer(() =>
          Effect.forEach(openEntries(), ({ session }) => session.close, {
            concurrency: "unbounded",
            discard: true,
          }),
        )

        // Turning agent access off, or instruction mode on, denies, in every session, what agents asked for.
        yield* Effect.forkScoped(
          Stream.runForEach(settings.watch, ({ settings: { agentAccess, instructionMode } }) =>
            agentAccess && !instructionMode
              ? Effect.void
              : Effect.forEach(openEntries(), ({ session }) => session.denyApprovals, {
                  discard: true,
                }),
          ),
        )
        // As instruction mode changes, each session runs an update step, which reads the
        // settings: what it held back while the mode was on starts as the mode turns off. A
        // reading that leaves the mode as it was runs none.
        let modeSeen = yield* instructionNow
        yield* Effect.forkScoped(
          Stream.runForEach(settings.watch, ({ settings: { instructionMode } }) =>
            Effect.suspend(() => {
              if (instructionMode === modeSeen) return Effect.void
              modeSeen = instructionMode
              return Effect.forEach(
                openEntries(),
                ({ session }) => session.instructionModeChanged,
                {
                  discard: true,
                },
              )
            }),
          ),
        )

        return Engine.of({
          openSession: Effect.fn("Engine.openSession")(function* ({ path: file, watch }) {
            const { origin } = yield* Caller
            // A reload keeps the session's trust, so only a person chooses a mode that reloads.
            if (origin !== "person" && (watch === "runbook" || watch === "runbookAndFiles"))
              return yield* new Forbidden({
                command: "OpenSession",
                origin,
                reason: "watchReloads",
              })
            return yield* openRunbook(file, watch, origin, Option.none())
          }),

          closeSession: Effect.fn("Engine.closeSession")(function* ({ session }) {
            const { origin } = yield* Caller
            const found = yield* lookupEntry(session)
            if (origin === "agent" && found.opener !== "agent")
              return yield* new Forbidden({
                command: "CloseSession",
                origin,
                reason: "openedByPerson",
              })
            yield* closing(session, found.session)
          }),

          listSessions: Effect.sync(() =>
            openEntries().map(({ session, opener }) => {
              const summary = session.summary()
              return {
                ...summary,
                openedBy: opener,
                ...(remoteRunbooks.has(summary.path) ? { remote: true as const } : {}),
              }
            }),
          ),

          getSession: Effect.fn("Engine.getSession")(function* ({ session }) {
            return (yield* lookup(session)).view()
          }),

          getDocument: Effect.fn("Engine.getDocument")(function* ({ session }) {
            return (yield* lookup(session)).documentView()
          }),

          trustSession: Effect.fn("Engine.trustSession")(function* ({
            session,
            hash,
            remember = false,
          }) {
            const { origin } = yield* Caller
            if (origin !== "person")
              return yield* new Forbidden({ command: "TrustSession", origin, reason: "personOnly" })
            const found = yield* lookup(session)
            const trusted = yield* found.trust(hash, runner)
            if (trusted._tag !== "Trusted" || !remember) return trusted
            const file = found.summary().path
            // Its next open is of another clone, which this trust would never match.
            if (remoteRunbooks.has(file)) return trusted
            const hashes = found.documentHash()
            // A reload since took what the person did not read: that stays theirs to trust.
            if (hashes.combined !== hash) return trusted
            // A refusal is logged, and leaves the session trusted, its trust not remembered.
            if (yield* store.rememberTrust(file, hashes))
              yield* Effect.forEach(
                openEntries().filter((open) => open.session.summary().path === file),
                (open) => open.session.rememberedTrust(Option.some(hashes)),
                { discard: true },
              )
            return trusted
          }),

          forgetTrust: Effect.fn("Engine.forgetTrust")(function* ({ session }) {
            yield* personOnly("ForgetTrust")
            const file = (yield* lookup(session)).summary().path
            yield* store
              .forgetTrust(file)
              .pipe(
                Effect.mapError((error) => new TrustNotForgotten({ message: problemOf(error) })),
              )
            yield* Effect.forEach(
              openEntries().filter((open) => open.session.summary().path === file),
              (open) => open.session.forgetTrust,
              { discard: true },
            )
          }),

          renameSession: Effect.fn("Engine.renameSession")(function* ({ session, name }) {
            const { origin } = yield* Caller
            if (origin !== "person")
              return yield* new Forbidden({
                command: "RenameSession",
                origin,
                reason: "personOnly",
              })
            const found = yield* lookup(session)
            const problem = sessionNameProblem(name)
            if (problem !== undefined) return { _tag: "NameInvalid", problem } as const
            return yield* naming.withPermit(
              Effect.gen(function* () {
                if (name === found.name()) return { _tag: "Renamed", name } as const
                if (inUse(name) || (yield* store.namesTaken([name])).length > 0)
                  return { _tag: "NameTaken" } as const
                yield* found.rename(name)
                return { _tag: "Renamed", name } as const
              }),
            )
          }),

          launchRunbook: Effect.fn("Engine.launchRunbook")(function* ({
            path: file,
            remote,
            launchedFrom,
            watch,
          }) {
            yield* personOnly("LaunchRunbook")
            const from = Option.fromUndefinedOr(launchedFrom)
            if (file !== undefined) {
              // The session its runbook is open in is the one to show, as it is.
              const answer = yield* answeredBy(file, remote)
              if (answer !== undefined) return { _tag: "Opened", session: answer.view() } as const
              // Before it opens, so its session is remote from the first.
              if (remote !== undefined) keepRemote(file, remote)
              return yield* openRunbook(file, watch, "person", from)
            }
            const nothing = { _tag: "NothingToResume" } as const
            return yield* Effect.gen(function* () {
              const last = yield* store.lastLaunched(from).pipe(Effect.mapError(sessionsUnreadable))
              if (Option.isNone(last)) return nothing
              const { id, runbook, finishedAt } = last.value
              const open = yield* openToShow(id)
              if (open !== undefined && open.opener !== "agent")
                return { _tag: "Opened", session: open.session.view() } as const
              if (!(yield* files.exists(runbook))) return nothing
              // A finished session is not resumed, and an agent's open one is not the
              // window's to take over: its runbook opens, as an open of it does.
              if (Option.isSome(finishedAt) || open !== undefined)
                return yield* openRunbook(runbook, watch, "person", from)
              return yield* resumeSaved(id, watch ?? "off", from)
            }).pipe(
              // Deleted, opening, closing or being replaced meanwhile: none to resume.
              Effect.catchTag(["UnknownSession", "SessionBusy"], () => Effect.succeed(nothing)),
              // A launch the database can't answer shows the welcome screen, as
              // today's does, and the engine's log says why (LaunchRunbook).
              Effect.catchTag("SessionsUnreadable", (error) =>
                Effect.as(Effect.logWarning(error.message), nothing),
              ),
            )
          }),

          getSessionFolder: Effect.fn("Engine.getSessionFolder")(function* ({ session }) {
            yield* personOnly("GetSessionFolder")
            const found = yield* lookup(session)
            return { folder: sessionRoots(found.summary().path, workingFolders, found.id).working }
          }),

          listSavedSessions: Effect.fn("Engine.listSavedSessions")(function* () {
            yield* personOnly("ListSavedSessions")
            const { rows, more } = yield* store
              .list(LIMITS.maxSavedSessions)
              .pipe(Effect.mapError(sessionsUnreadable))
            const listed = yield* Effect.forEach(
              rows,
              (row) =>
                Effect.map(files.exists(row.runbook), (runbookFound) => {
                  const open = openOf(row.id)?.session
                  return {
                    session: row.id,
                    // An open session's name is its own, saved or not.
                    name: open?.name() ?? row.name,
                    path: row.runbook,
                    createdAt: DateTime.makeUnsafe(row.createdAt),
                    usedAt: DateTime.makeUnsafe(row.usedAt),
                    ...Option.match(row.finishedAt, {
                      onNone: () => ({}),
                      onSome: (at) => ({ finishedAt: DateTime.makeUnsafe(at) }),
                    }),
                    open: open !== undefined,
                    runbookFound,
                  }
                }),
              { concurrency: 8 },
            )
            return { sessions: listed, more }
          }),

          resumeSession: Effect.fn("Engine.resumeSession")(function* ({ session, replacing }) {
            yield* personOnly("ResumeSession")
            const resume = Effect.fnUntraced(function* (
              replaced: { readonly id: SessionId; readonly found: Session } | undefined,
            ) {
              const watch = replacedWatch(replacing)
              const open = yield* openToShow(session)
              // An agent's open session is not the person's window's to take over.
              if (open !== undefined && session !== replacing && open.opener === "agent")
                return { _tag: "SessionOpen" } as const
              if (open !== undefined)
                return yield* replace(
                  { _tag: "Opened", session: open.session.view() } as const,
                  replaced,
                )
              return yield* replace(yield* resumeSaved(session, watch, Option.none()), replaced)
            })
            return yield* replacing === undefined || replacing === session
              ? resume(undefined)
              : withReplaced(replacing, (found) => resume({ id: replacing, found }))
          }),

          resetSession: Effect.fn("Engine.resetSession")(function* ({ session }) {
            yield* personOnly("ResetSession")
            return yield* withReplaced(
              session,
              Effect.fnUntraced(function* (found: Session) {
                const file = found.summary().path
                const result = yield* load(file)
                if (result._tag === "Invalid")
                  return {
                    _tag: "Invalid",
                    errors: result.errors,
                    warnings: result.warnings,
                  } as const
                const started = yield* openedNew(
                  file,
                  result,
                  Option.none(),
                  replacedWatch(session),
                  "person",
                  // It takes over the launch folder of the session it replaces, as today's does.
                  openOf(session)?.launchedFrom ?? Option.none(),
                )
                return yield* replace(started, { id: session, found })
              }),
            )
          }),

          deleteSavedSession: Effect.fn("Engine.deleteSavedSession")(function* ({ session }) {
            yield* personOnly("DeleteSavedSession")
            // Taken in an acquire, so no interrupt comes between the take and its release.
            return yield* Effect.acquireUseRelease(
              Effect.sync(() => {
                if (entries.has(session)) return false
                entries.set(session, { _tag: "Deleting" })
                return true
              }),
              (taken) =>
                Effect.gen(function* () {
                  if (!taken) return { _tag: "SessionOpen" } as const
                  const row = yield* store.find(session).pipe(Effect.mapError(sessionsUnreadable))
                  if (Option.isNone(row)) return yield* new UnknownSession({ session })
                  const kept = yield* dropFolders(row.value.id)
                  if (kept !== undefined)
                    return { _tag: "NotTrashed", message: `The session was kept: ${kept}` } as const
                  yield* store.forget(row.value.id)
                  return { _tag: "Deleted" } as const
                }),
              (taken) => (taken ? release(session, "Deleting") : Effect.void),
            )
          }),

          events: ({ session, after }) =>
            Stream.unwrap(Effect.map(lookup(session), (found) => found.events(after))),

          readEvents: Effect.fn("Engine.readEvents")(function* ({
            session,
            after,
            limit,
            timeoutMillis,
          }) {
            return yield* (yield* lookup(session)).readEvents(
              after,
              limit ?? LIMITS.defaultEventPage,
              timeoutMillis ?? 0,
            )
          }),

          getBlock: Effect.fn("Engine.getBlock")(function* ({
            session,
            block,
            logOffset,
            logLimit,
          }) {
            return yield* (yield* lookup(session)).getBlock(block, logOffset, logLimit)
          }),

          getScriptFiles: Effect.fn("Engine.getScriptFiles")(function* ({ session, block }) {
            return yield* (yield* lookup(session)).getScriptFiles(block)
          }),

          getNextFiles: Effect.fn("Engine.getNextFiles")(function* ({ session, block }) {
            yield* personOnly("GetNextFiles")
            return yield* (yield* lookup(session)).getNextFiles(block)
          }),

          getGeneratedFiles: Effect.fn("Engine.getGeneratedFiles")(function* ({ session }) {
            yield* personOnly("GetGeneratedFiles")
            const found = yield* lookup(session)
            const { generated } = sessionRoots(found.summary().path, workingFolders, found.id)
            const read = yield* Effect.provideContext(readGeneratedFiles(generated), fileSystem)
            const review = yield* reviewOf(found.id)
            return yield* review.one.withPermits(1)(
              Effect.gen(function* () {
                const [shown, forgot] = yield* Ref.modify(review.state, (state) => {
                  const marked = markGenerated(state, read)
                  const forgets = marked.state.reviewed.size < state.reviewed.size
                  return [[marked.generated, forgets] as const, marked.state] as const
                })
                // A file gone is forgotten, so it is new again if it comes back.
                if (forgot) yield* review.save(yield* Ref.get(review.state))
                return shown
              }),
            )
          }),

          reviewGeneratedFiles: Effect.fn("Engine.reviewGeneratedFiles")(function* (request) {
            yield* personOnly("ReviewGeneratedFiles")
            const found = yield* lookup(request.session)
            const review = yield* reviewOf(found.id)
            yield* review.one.withPermits(1)(
              Effect.flatMap(
                Ref.updateAndGet(review.state, (state) => reviewFiles(state, request.files)),
                review.save,
              ),
            )
          }),

          getRepositories: Effect.fn("Engine.getRepositories")(function* ({ session }) {
            yield* personOnly("GetRepositories")
            return (yield* lookup(session))
              .repositories()
              .filter(({ unlisted }) => unlisted !== true)
              .map(({ block, path: folder }) => ({ block, folder }))
          }),

          getRepositoryChanges: Effect.fn("Engine.getRepositoryChanges")(function* ({
            session,
            block,
          }) {
            yield* personOnly("GetRepositoryChanges")
            const folder = yield* registered(session, block)
            return yield* Effect.provideContext(readRepositoryChanges(folder), repositoryReads)
          }),

          getRepositoryInfo: Effect.fn("Engine.getRepositoryInfo")(function* ({ session, block }) {
            yield* personOnly("GetRepositoryInfo")
            const folder = yield* registered(session, block)
            return yield* Effect.provideContext(readRepositoryInfo(folder), repositoryReads)
          }),

          getRepositoryFolder: Effect.fn("Engine.getRepositoryFolder")(function* ({
            session,
            block,
            path: relative,
          }) {
            yield* personOnly("GetRepositoryFolder")
            const folder = yield* registered(session, block)
            return yield* Effect.provideContext(
              readRepositoryFolder(folder, relative),
              repositoryReads,
            )
          }),

          getRepositoryFile: Effect.fn("Engine.getRepositoryFile")(function* ({
            session,
            block,
            path: relative,
          }) {
            yield* personOnly("GetRepositoryFile")
            const folder = yield* registered(session, block)
            return yield* Effect.provideContext(
              readRepositoryFile(folder, relative),
              repositoryReads,
            )
          }),

          lookup: Effect.fn("Engine.lookup")(function* ({ session, block, request }) {
            yield* personOnly("Lookup")
            return yield* (yield* lookup(session)).lookup(block, request)
          }),

          // No log line, span attribute or error holds `text`: a person's draft may hold a secret filled into it.
          previewMarkdown: Effect.fn("Engine.previewMarkdown")(function* ({ text }) {
            yield* personOnly("PreviewMarkdown")
            return yield* previews.parse(text, MAX_PREVIEW_TREE_CHARS)
          }),

          setValues: Effect.fn("Engine.setValues")(function* ({ session, block, values, parts }) {
            const { origin } = yield* Caller
            return yield* (yield* lookup(session)).setValues(block, values, origin, parts)
          }),

          enterOutputs: Effect.fn("Engine.enterOutputs")(function* ({ session, block, outputs }) {
            const { origin } = yield* Caller
            if (origin !== "person")
              return yield* new Forbidden({ command: "EnterOutputs", origin, reason: "personOnly" })
            return yield* (yield* lookup(session)).enterOutputs(block, outputs)
          }),

          markDone: Effect.fn("Engine.markDone")(function* ({ session, block, done }) {
            yield* personOnly("MarkDone")
            return yield* (yield* lookup(session)).markDone(block, done)
          }),

          confirmValues: Effect.fn("Engine.confirmValues")(function* ({ session, block }) {
            const { origin } = yield* Caller
            return yield* (yield* lookup(session)).confirmValues(block, origin)
          }),

          runBlock: Effect.fn("Engine.runBlock")(function* ({
            session,
            block,
            nextRunVersion,
            answer,
            nextFilesVersion,
          }) {
            const { origin } = yield* Caller
            return yield* (yield* lookup(session)).runBlock(
              block,
              origin,
              nextRunVersion,
              answer,
              nextFilesVersion,
            )
          }),

          cancelBlock: Effect.fn("Engine.cancelBlock")(function* ({ session, block, subject }) {
            return yield* (yield* lookup(session)).cancelBlock(block, subject)
          }),

          resetBlock: Effect.fn("Engine.resetBlock")(function* ({ session, block }) {
            return yield* (yield* lookup(session)).resetBlock(block)
          }),

          reloadFiles: Effect.fn("Engine.reloadFiles")(function* ({ session, block, hash }) {
            const { origin } = yield* Caller
            if (origin !== "person")
              return yield* new Forbidden({ command: "ReloadFiles", origin, reason: "personOnly" })
            return yield* (yield* lookup(session)).reloadFiles(block, hash)
          }),

          waitForBlock: Effect.fn("Engine.waitForBlock")(function* (payload) {
            const found = yield* lookup(payload.session)
            return yield* found.waitForBlock(
              payload.block,
              payload.timeoutMillis ?? LIMITS.defaultWaitMillis,
              payload.logOffset,
              payload.logLimit,
            )
          }),

          getOutputs: Effect.fn("Engine.getOutputs")(function* ({ session }) {
            return (yield* lookup(session)).outputs()
          }),

          actOnCredential: Effect.fn("Engine.actOnCredential")(function* ({
            session,
            block,
            action,
          }) {
            const { origin } = yield* Caller
            return yield* (yield* lookup(session)).actOnCredential(block, action, origin)
          }),

          resolveApproval: Effect.fn("Engine.resolveApproval")(function* ({
            session,
            approval,
            approve,
          }) {
            const { origin } = yield* Caller
            if (origin !== "person")
              return yield* new Forbidden({
                command: "ResolveApproval",
                origin,
                reason: "personOnly",
              })
            return yield* (yield* lookup(session)).resolveApproval(approval, approve)
          }),

          watchLoginPath: Stream.unwrap(
            Effect.as(
              personOnly("WatchLoginPath"),
              options.liveEnvironment?.reads ?? NO_PATH_READS,
            ),
          ),

          reloadRunbook: Effect.fn("Engine.reloadRunbook")(function* (session, from) {
            return yield* reloadOf(yield* lookup(session), from)
          }),

          filesChanged: Effect.fn("Engine.filesChanged")(function* (session, paths) {
            yield* filesChangedOf(yield* lookup(session), paths)
          }),
        })
      }),
    )
}
