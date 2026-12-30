import path from "node:path"
import {
  Clock,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Random,
  Result,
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
import type { EnvPrefix } from "@runbooks/blocks-core/given"
import {
  lookupOf,
  type Registry,
  type ServicesOf,
  readViewDataOf,
} from "@runbooks/blocks-core/registry"
import { CredentialProviders } from "../credential/provider.ts"
import { bugInRunbooks } from "../errors/bug.ts"
import { isMissing } from "../errors/index.ts"
import { prepareStateDir } from "../credential/stateDir.ts"
import {
  type FileFact,
  homeFoldersOf,
  readRunbookFile,
  readRunbookFolder,
} from "../document/files.ts"
import { readRunbook } from "../document/load.ts"
import { withinRenderSize } from "../domain/files/renderSize.ts"
import { RecentSessions } from "../domain/system/recentSessions.ts"
import { BoilerplateRenderer } from "../services/BoilerplateRenderer.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { GitClient } from "../services/GitClient.ts"
import { PreviewParser } from "../services/PreviewParser.ts"
import { SystemTrust } from "../services/SystemTrust.ts"
import { Trash } from "../services/Trash.ts"
import {
  AbsolutePath,
  type AcceptNextFiles,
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
  type KeepNextFiles,
  type Lookup,
  type Suggest,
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
  type PreviewMarkdown,
  type ReadEvents,
  type ReloadFiles,
  type RenameSession,
  type LaunchRunbook,
  type CheckLaunch,
  type OpenResult,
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
  type SessionName,
  type SetValues,
  type EnterOutputs,
  type MarkDone,
  type TickItem,
  TrustNotForgotten,
  type TrustSession,
  UnknownSequence,
  UnknownSession,
  type WaitForBlock,
  type WatchMode,
} from "./protocol.ts"
import { baseEnvironment, type PathNotRead, withLiveEnvironment } from "./env.ts"
import { saidPath } from "../domain/boilerplate/said.ts"
import { readRepositoryChanges } from "../domain/files/changes.ts"
import {
  readRepositoryFile,
  readRepositoryFolder,
  readRepositoryInfo,
} from "../domain/files/repositoryFiles.ts"
import { readGeneratedFiles } from "../domain/files/generated.ts"
import { readNextFiles } from "../domain/files/nextFiles.ts"
import {
  emptyReview,
  markGenerated,
  type ReviewState,
  reviewFiles,
} from "../domain/files/review.ts"
import { sessionNameCandidates, sessionNameOf } from "../domain/sessions/names.ts"
import { RANDOM_BYTES, sessionIdAt } from "../domain/sessions/ids.ts"
import { resolvePaths, sessionRoots } from "./roots.ts"
import { copyGenerated, makeRunFiles, readRunFiles } from "./runFiles.ts"
import { readPlanDir } from "../domain/plan/planDir.ts"
import { secretValues } from "../domain/vcs/redact.ts"
import {
  type FormValues,
  makeSession,
  type ParsedRunbook,
  type ReloadBy,
  type ReloadFilesFrom,
  type Runner,
  type RunbookReload,
  type Session,
} from "./session.ts"
import {
  logStoreError,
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
import { reloadsRunbook, watchSession } from "./watcher.ts"

type Command<R extends Rpc.Any, Requires = never> = (
  payload: Rpc.Payload<R>,
) => Effect.Effect<Rpc.Success<R>, Rpc.Error<R>, Requires>

export interface EngineShape {
  readonly openSession: Command<typeof OpenSession, Caller>
  readonly closeSession: Command<typeof CloseSession, Caller>
  readonly listSessions: Effect.Effect<Rpc.Success<typeof ListSessions>>
  readonly getSession: Command<typeof GetSession>
  readonly getDocument: Command<typeof GetDocument>
  readonly trustSession: Command<typeof TrustSession>
  readonly forgetTrust: Command<typeof ForgetTrust>
  readonly renameSession: Command<typeof RenameSession>
  readonly listSavedSessions: Command<typeof ListSavedSessions>
  readonly launchRunbook: Command<typeof LaunchRunbook>
  readonly checkLaunch: Command<typeof CheckLaunch>
  readonly getSessionFolder: Command<typeof GetSessionFolder>
  readonly resumeSession: Command<typeof ResumeSession>
  readonly resetSession: Command<typeof ResetSession>
  readonly deleteSavedSession: Command<typeof DeleteSavedSession>
  readonly events: (
    payload: Rpc.Payload<typeof Events>,
  ) => Stream.Stream<EventEnvelope, UnknownSession | UnknownSequence>
  readonly readEvents: Command<typeof ReadEvents>
  readonly getBlock: Command<typeof GetBlock>
  readonly getScriptFiles: Command<typeof GetScriptFiles>
  readonly getNextFiles: Command<typeof GetNextFiles>
  readonly acceptNextFiles: Command<typeof AcceptNextFiles>
  readonly keepNextFiles: Command<typeof KeepNextFiles>
  readonly getGeneratedFiles: Command<typeof GetGeneratedFiles>
  readonly reviewGeneratedFiles: Command<typeof ReviewGeneratedFiles>
  readonly getRepositories: Command<typeof GetRepositories>
  readonly getRepositoryChanges: Command<typeof GetRepositoryChanges>
  readonly getRepositoryInfo: Command<typeof GetRepositoryInfo>
  readonly getRepositoryFolder: Command<typeof GetRepositoryFolder>
  readonly getRepositoryFile: Command<typeof GetRepositoryFile>
  readonly lookup: Command<typeof Lookup>
  readonly suggest: Command<typeof Suggest>
  readonly previewMarkdown: Command<typeof PreviewMarkdown>
  readonly setValues: Command<typeof SetValues, Caller>
  readonly enterOutputs: Command<typeof EnterOutputs>
  readonly markDone: Command<typeof MarkDone>
  readonly tickItem: Command<typeof TickItem>
  readonly confirmValues: Command<typeof ConfirmValues, Caller>
  readonly runBlock: Command<typeof RunBlock, Caller>
  readonly cancelBlock: Command<typeof CancelBlock, Caller>
  readonly resetBlock: Command<typeof ResetBlock, Caller>
  readonly reloadFiles: Command<typeof ReloadFiles>
  readonly waitForBlock: Command<typeof WaitForBlock>
  readonly getOutputs: Command<typeof GetOutputs>
  readonly actOnCredential: Command<typeof ActOnCredential, Caller>
  readonly resolveApproval: Command<typeof ResolveApproval>
  readonly watchLoginPath: Stream.Stream<LoginPathState>
}

export class RunbookReloads extends Context.Service<
  RunbookReloads,
  {
    readonly reload: (
      session: SessionId,
      from: ReloadFilesFrom,
      by: ReloadBy,
    ) => Effect.Effect<RunbookReload, UnknownSession>
    readonly filesChanged: (
      session: SessionId,
      paths: ReadonlyArray<RunbookPath>,
    ) => Effect.Effect<void, UnknownSession>
  }
>()("@runbooks/core/engine/RunbookReloads") {}

export interface LiveEnvironment {
  readonly now: Effect.Effect<Readonly<Record<string, string | undefined>>>
  readonly freshPath: Effect.Effect<Option.Option<PathNotRead>>
  readonly reads?: Stream.Stream<LoginPathState>
}

const NO_PATH_READS: Stream.Stream<LoginPathState> = Stream.concat(
  Stream.succeed({ _tag: "Read" }),
  Stream.never,
)

export interface EngineOptions<R extends Registry> {
  readonly registry: R
  readonly appVersion: string
  readonly workingFolders: string
  readonly stateFolders: string
  readonly processEnvironment: Readonly<Record<string, string>>
  readonly liveEnvironment?: LiveEnvironment
  readonly watch?: WatchMode
  readonly blockTimeLimits?: "apply" | "ignore"
  readonly formValues?: FormValues
  readonly envPrefixes?: ReadonlyMap<BlockId, EnvPrefix>
  readonly machineLoginTargets?: "check" | "ignore"
  /** What an agent opening a runbook that is open already gets: a session of its own, or that one. */
  readonly agentOpens?: "apart" | "shared"
}

const RENDER_FOLDER_MODE = 0o700

const MAX_REMOTE_RUNBOOKS = 256

const decodeSessionId = Schema.decodeSync(SessionId)
const isAbsolutePath = Schema.is(AbsolutePath)
const isAbsolute = (file: string): boolean => isAbsolutePath(file)

const unreadable = (
  file: string,
  message: string,
  why: { readonly missing?: true; readonly said?: string } = {},
) => Effect.fail(new RunbookUnreadable({ path: file, message, ...why }))

interface OpenEntry {
  readonly session: Session
  readonly opener: Origin
  readonly launchedFrom: Option.Option<string>
  readonly review: {
    readonly state: Ref.Ref<ReviewState>
    readonly save: (state: ReviewState) => Effect.Effect<void>
    readonly one: Semaphore.Semaphore
  }
}

type InvalidResult = Extract<OpenResult, { readonly _tag: "Invalid" }>

const invalidOf = ({ errors, warnings }: Pick<InvalidResult, "errors" | "warnings">) =>
  ({ _tag: "Invalid", errors, warnings }) as const

const listedMarks = (session: Session, remote: boolean) => ({
  ...(remote ? { remote: true as const } : {}),
  ...(session.closing() ? { closing: true as const } : {}),
})

type SessionEntry =
  | { readonly _tag: "Opening" }
  | { readonly _tag: "Open"; readonly open: OpenEntry }
  | { readonly _tag: "Replacing"; readonly open: OpenEntry }
  | { readonly _tag: "Deleting" }

export class Engine extends Context.Service<Engine, EngineShape>()("@runbooks/core/engine/Engine") {
  static readonly layer = <R extends Registry>(
    options: EngineOptions<R>,
  ): Layer.Layer<
    Engine | RunbookReloads,
    never,
    | FileSystem
    | CredentialProviders
    | SettingsStore
    | SessionStore
    | BoilerplateRenderer
    | GitClient
    | Exclude<ServicesOf<R>, Scope.Scope>
  > =>
    Layer.effectContext(
      Effect.gen(function* () {
        const { registry, appVersion, workingFolders, stateFolders } = options
        const appWatch = options.watch ?? "off"
        const providers = yield* CredentialProviders
        const settings = yield* SettingsStore
        const store = yield* SessionStore
        const files = yield* FileSystem
        const renderer = yield* BoilerplateRenderer
        const previews = yield* PreviewParser
        const trash = yield* Effect.serviceOption(Trash)
        const recents = yield* Effect.serviceOption(RecentSessions)
        const whyOf = ({ cause }: { readonly cause: unknown }) =>
          cause instanceof Error ? cause.message : String(cause)
        const dropFolders = (id: SessionId) =>
          Effect.gen(function* () {
            const working = path.join(workingFolders, id)
            yield* Effect.gen(function* () {
              if (Option.isSome(trash)) yield* trash.value.move(working)
              else yield* files.rm(working, { recursive: true, force: true })
            }).pipe(
              Effect.mapError((error) => ({
                _tag: "NotTrashed" as const,
                message: `its folder ${error.path} could not be ${error._tag === "TrashError" ? "moved to the trash" : "deleted"}: ${whyOf(error)}`,
              })),
            )
            const state = path.join(stateFolders, id)
            yield* files.rm(state, { recursive: true, force: true }).pipe(
              Effect.mapError((error) => ({
                _tag: "FolderKept" as const,
                path: state,
                message: whyOf(error),
              })),
            )
          })
        for (const expired of yield* store.expired) {
          yield* dropFolders(expired).pipe(
            Effect.matchEffect({
              onFailure: (kept) =>
                Effect.logWarning(
                  kept._tag === "NotTrashed"
                    ? `Session ${expired} was kept: ${kept.message}`
                    : `Session ${expired} is still saved: its folder ${kept.path} could not be deleted: ${kept.message}`,
                ),
              onSuccess: () =>
                store
                  .forget(expired)
                  .pipe(
                    Effect.catch((error) =>
                      Effect.logWarning(
                        `Session ${expired} is still saved, though its folders are gone. ${problemOf(error)}`,
                      ),
                    ),
                  ),
            }),
          )
        }
        const systemTrust = yield* Effect.serviceOption(SystemTrust)
        const rereadTrust = Option.match(systemTrust, {
          onNone: () => Effect.void,
          onSome: ({ reread }) => Effect.asVoid(reread),
        })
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
        const autoAccept = Effect.map(
          settings.get,
          ({ settings: { autoAccept: on, instructionMode } }) => on && !instructionMode,
        )
        const editedFiles = Effect.map(settings.get, (view) => view.settings.editedFiles)
        const acceptingNow = Effect.map(
          settings.get,
          ({ settings: { autoAccept: on, editedFiles: policy } }) => ({
            autoAccept: on,
            editedFiles: policy,
          }),
        )
        const instructionNow = Effect.map(
          settings.get,
          ({ settings: { instructionMode } }) => instructionMode,
        )
        const base = baseEnvironment(options.processEnvironment)
        const baseNow =
          options.liveEnvironment === undefined
            ? Effect.succeed(base)
            : Effect.map(options.liveEnvironment.now, (live) => withLiveEnvironment(base, live))
        const services = yield* Effect.context<ServicesOf<R>>()
        const fileSystem = Context.pick(FileSystem)(yield* Effect.context<FileSystem>())
        const repositoryReads = Context.pick(
          FileSystem,
          GitClient,
        )(yield* Effect.context<FileSystem | GitClient>())
        const runner: Runner = {
          start: (block, props, input, scope) => {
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
          checkResumed: (block, props, resumed) => {
            const check: Effect.Effect<
              Option.Option<ResumedCheck>,
              never,
              ServicesOf<R>
            > = Effect.suspend(() => block.checkResumed?.(props, resumed) ?? Effect.succeedNone)
            return Effect.provideContext(check, services)
          },
          ask: (block, props, input) => {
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
          openProvider: (provider, config) =>
            Effect.andThen(
              Effect.provideContext(prepareStateDir(config.stateDir), fileSystem),
              providers.open(provider, config),
            ),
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
            const read: Effect.Effect<unknown, never, ServicesOf<R>> = Effect.suspend(
              () => readViewDataOf(block)?.read(props, input) ?? Effect.void,
            )
            return Effect.provideContext(read, services)
          },
          renderOutput: (block, props, reads, into) => {
            const render: Effect.Effect<void, TaskError, ServicesOf<R> | Scope.Scope> =
              block.renderOutput?.(props, reads, into) ?? Effect.void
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
          readNextFiles: (rendered, output, owned, cut) =>
            Effect.provideContext(readNextFiles(rendered, output, owned, cut), fileSystem),
        }
        const entries = new Map<SessionId, SessionEntry>()
        const openOf = (session: SessionId): OpenEntry | undefined => {
          const entry = entries.get(session)
          return entry?._tag === "Open" || entry?._tag === "Replacing" ? entry.open : undefined
        }
        const openEntries = (): ReadonlyArray<OpenEntry> =>
          Array.from(entries.values()).flatMap((entry) =>
            entry._tag === "Open" || entry._tag === "Replacing" ? [entry.open] : [],
          )
        const showLast = (session: SessionId) => {
          const entry = entries.get(session)
          if (entry === undefined) return
          entries.delete(session)
          entries.set(session, entry)
        }
        const remoteRunbooks = new Map<string, string>()
        const keepRemote = (file: string, source: string) => {
          remoteRunbooks.delete(file)
          remoteRunbooks.set(file, source)
          if (remoteRunbooks.size <= MAX_REMOTE_RUNBOOKS) return
          const inUse = new Set(openEntries().map(({ session }) => session.summary().path))
          for (const oldest of remoteRunbooks.keys()) {
            if (remoteRunbooks.size <= MAX_REMOTE_RUNBOOKS) break
            if (oldest !== file && !inUse.has(oldest)) remoteRunbooks.delete(oldest)
          }
        }
        const answerable = (
          file: string,
          source: string | undefined,
          asker: Origin,
        ): ReadonlyArray<readonly [SessionId, OpenEntry]> => {
          const found: Array<readonly [SessionId, OpenEntry]> = []
          for (const [id, entry] of entries) {
            if (entry._tag !== "Open") continue
            const { session, opener } = entry.open
            if (session.closing()) continue
            if (
              asker === "person" &&
              (opener !== "person" || session.view().finished !== undefined)
            )
              continue
            const runbook = session.summary().path
            if (source === undefined ? runbook === file : remoteRunbooks.get(runbook) === source)
              found.push([id, entry.open])
          }
          return found
        }
        const answering = Effect.fnUntraced(function* (
          file: string,
          source: string | undefined,
          asker: Origin,
        ) {
          if (answerable(file, source, asker).length === 0) return undefined
          const read = yield* load(file).pipe(
            Effect.catchTag("RunbookUnreadable", () => Effect.succeed(undefined)),
          )
          if (read?._tag !== "Parsed") return undefined
          // Listed again: a session may have closed while the file was read.
          const matches = answerable(file, source, asker).filter(
            ([, { session }]) => session.documentHash().combined === read.document.hash.combined,
          )
          return asker === "agent" ? matches[0] : matches.at(-1)
        })
        const answeredBy = Effect.fnUntraced(function* (
          file: string,
          source: string | undefined,
          asker: Origin,
        ) {
          const answer = yield* answering(file, source, asker)
          if (answer === undefined) return undefined
          const [id, open] = answer
          if (asker === "person") showLast(id)
          return open.session
        })
        const refusal = (session: SessionId, entry: SessionEntry | undefined) =>
          entry?._tag === "Opening" || entry?._tag === "Replacing"
            ? new SessionBusy({ session })
            : new UnknownSession({ session })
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

        // What an opening has read of a runbook's trust no longer holds once that trust is forgotten.
        const openings = new Set<Set<string>>()
        const forgottenMeanwhile = Effect.acquireRelease(
          Effect.sync(() => {
            const forgotten = new Set<string>()
            openings.add(forgotten)
            return forgotten
          }),
          (forgotten) => Effect.sync(() => openings.delete(forgotten)),
        )
        const sharedOpens = yield* Semaphore.make(1)
        const claimed = new Set<string>()
        const naming = yield* Semaphore.make(1)
        const inUse = (name: string) =>
          claimed.has(name) || openEntries().some(({ session }) => session.name() === name)

        const claimName = (id: SessionId) =>
          naming.withPermit(
            Effect.gen(function* () {
              const random = yield* Random.Random
              const candidates = sessionNameCandidates(() => random.nextDoubleUnsafe(), id)
              const saved = new Set(yield* store.namesTaken(candidates))
              const name =
                candidates.find((candidate) => !inUse(candidate) && !saved.has(candidate)) ??
                candidates.at(-1)!
              claimed.add(name)
              return name
            }),
          )

        const recentsChanged = Option.match(recents, {
          onNone: () => Effect.void,
          onSome: ({ changed }) => changed,
        })

        const closing = (session: SessionId, found: Session) =>
          Effect.ensuring(
            found.close,
            Effect.suspend(() => {
              if (found.closing() && openOf(session)?.session === found) entries.delete(session)
              return recentsChanged
            }),
          )

        const replace = <A extends { readonly _tag: string }, E, Requires>(
          opening: Effect.Effect<A, E, Requires>,
          replaced: { readonly id: SessionId; readonly found: Session } | undefined,
        ) =>
          Effect.uninterruptibleMask((restore) =>
            Effect.flatMap(restore(opening), (opened) =>
              opened._tag === "Opened" && replaced !== undefined
                ? Effect.as(closing(replaced.id, replaced.found), opened)
                : Effect.succeed(opened),
            ),
          )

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
                const entry = entries.get(session)
                if (entry?._tag === "Replacing" && entry.open.session === found)
                  entries.set(session, { _tag: "Open", open: entry.open })
              }),
          )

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

        /** For each command an agent may call that changes a session, which learns who asks. */
        const askedOf = Effect.fnUntraced(function* (session: SessionId) {
          const { origin } = yield* Caller
          const found = yield* lookup(session)
          found.askedBy(origin)
          return { origin, found }
        })

        const registered = (session: SessionId, block: BlockId) =>
          Effect.gen(function* () {
            const found = yield* lookup(session)
            const repository = found.repositories().find((ref) => ref.block === block)
            if (repository === undefined)
              return yield* new NoRepository({ session: found.id, block })
            return repository.path
          })

        const homeFolders = homeFoldersOf((name) => {
          const value = base.get(name)
          return value === undefined ? undefined : Redacted.value(value)
        })

        const noFileAt = (file: string) =>
          unreadable(file, `There is no file at ${saidPath(file)}.`, { missing: true })

        const onDisk = (file: string) =>
          readRunbook(file, registry, { appVersion, homeFolders }).pipe(
            Effect.provideContext(fileSystem),
            Effect.catchTags({
              FileNotFoundError: () => noFileAt(file),
              FileReadError: (error) => {
                if (isMissing(error)) return noFileAt(file)
                const { cause } = error
                const said = cause instanceof Error ? cause.message : String(cause)
                return unreadable(file, `${saidPath(file)} could not be read: ${said}`, { said })
              },
            }),
          )

        const load = (file: string) => Effect.map(onDisk(file), ({ parsed }) => parsed)

        const reloadOf = (session: Session, from: ReloadFilesFrom, by: ReloadBy) =>
          session.fromDisk.reload(
            Effect.suspend(() => onDisk(session.summary().path)).pipe(
              Effect.catchTag("RunbookUnreadable", ({ message, missing }) =>
                Effect.succeed({
                  text: undefined,
                  parsed: { _tag: "Unreadable", message } as const,
                  ...(missing === undefined ? {} : { missing }),
                }),
              ),
            ),
            from,
            by,
          )

        const filesChangedOf = (session: Session, paths: ReadonlyArray<RunbookPath>) =>
          session.fromDisk.filesChanged(
            Effect.gen(function* () {
              const folder = path.dirname(session.summary().path)
              const facts = new Map<RunbookPath, FileFact>()
              for (const named of paths) facts.set(named, yield* readRunbookFile(folder, named))
              return facts
            }).pipe(Effect.provideContext(fileSystem)),
          )

        const watcherOf = (file: string, mode: WatchMode) =>
          mode === "off"
            ? {}
            : {
                watch: (
                  session: Session,
                  held: () => ReadonlyMap<RunbookPath, FileFact>,
                  copied: () => boolean,
                ) =>
                  watchSession(mode, {
                    runbook: file,
                    files: held,
                    copied,
                    lastRead: session.fromDisk.lastRead,
                    sequence: () => session.view().sequence,
                    events: session.events,
                    filesChanged: (paths) => filesChangedOf(session, paths),
                    folderChanged: () =>
                      session.fromDisk.reloadFolder(
                        readRunbookFolder(path.dirname(file), { homeFolders }).pipe(
                          Effect.provideContext(fileSystem),
                        ),
                      ),
                    reload: (from) => reloadOf(session, from, "watcher"),
                    runbookSeen: session.fromDisk.runbookSeen,
                    isGone: session.fromDisk.isGone,
                    refusedAsMissing: session.fromDisk.refusedAsMissing,
                    refusedFiles: session.fromDisk.refusedFiles,
                    refusedUnread: session.fromDisk.refusedUnread,
                    unwatched: session.fromDisk.unwatched,
                  }).pipe(Effect.provideContext(fileSystem)),
              }

        const opened = Effect.fnUntraced(function* (
          file: string,
          loaded: ParsedRunbook,
          saved: Option.Option<SavedSession>,
          previousFinished: Option.Option<{ readonly at: number; readonly name: SessionName }>,
          id: SessionId,
          name: SessionName,
          watch: WatchMode,
          opener: Origin,
          launchedFrom: Option.Option<string>,
          forgotten: ReadonlySet<string>,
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
            finishedAt,
            launchedFrom: launched,
            opener,
          })
          const session = yield* makeSession({
            id,
            name,
            opener,
            runbook: loaded,
            appVersion,
            roots: sessionRoots(file, workingFolders, id),
            baseEnvironment: baseNow,
            freshPath: options.liveEnvironment?.freshPath ?? Effect.succeedNone,
            registry,
            stateFolder: path.join(stateFolders, id),
            secrets: secretValues(options.processEnvironment).map((value) => Redacted.make(value)),
            network,
            rereadTrust,
            agents,
            autoAccept,
            editedFiles,
            instructionMode: instructionNow,
            resume: Option.map(saved, (found) => resumeOf(document, found)),
            previousFinished: Option.map(previousFinished, (finished) => ({
              at: DateTime.makeUnsafe(finished.at),
              name: finished.name,
            })),
            saver,
            remembered,
            firstSequence,
            reloadsOnSave: reloadsRunbook(watch),
            formValues: options.formValues ?? "afterSubmit",
            envPrefixes: options.envPrefixes ?? new Map(),
            machineLoginTargets: options.machineLoginTargets ?? "check",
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
            ...watcherOf(file, watch),
          })
          entries.delete(session.id)
          entries.set(session.id, {
            _tag: "Open",
            open: {
              session,
              opener,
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
          const held = session.documentHash().combined
          const trusted = Option.exists(remembered, (hashes) => hashes.combined === held)
            ? Option.some(held)
            : Option.flatMap(saved, (found) => found.trusted)
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              if (Option.isSome(trusted) && !forgotten.has(file))
                yield* session.trust(trusted.value, runner)
              if (forgotten.has(file)) yield* session.forgetTrust
            }),
          )
          if (Option.isSome(recents))
            yield* opener === "person" && !remoteRunbooks.has(file)
              ? recents.value.opened(file)
              : recents.value.changed
          return { _tag: "Opened", session: session.view() } as const
        })

        const openedNew = Effect.fnUntraced(function* (
          file: string,
          loaded: ParsedRunbook,
          previousFinished: Option.Option<{ readonly at: number; readonly name: SessionName }>,
          watch: WatchMode,
          opener: Origin,
          launchedFrom: Option.Option<string>,
          forgotten: ReadonlySet<string>,
        ) {
          const id = yield* newSessionId
          // Claimed and taken in an acquire, so no interrupt comes between them and their release.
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
                forgotten,
              ),
            (name) =>
              Effect.andThen(
                release(id, "Opening"),
                Effect.sync(() => claimed.delete(name)),
              ),
          )
        })

        const openRunbook = Effect.fnUntraced(function* (
          file: string,
          watch: WatchMode | undefined,
          origin: Origin,
          launchedFrom: Option.Option<string>,
        ) {
          if (!isAbsolute(file))
            return yield* unreadable(file, `${saidPath(file)} is not an absolute path.`)
          const result = yield* load(file)
          if (result._tag === "Invalid") return invalidOf(result)
          const forgotten = yield* forgottenMeanwhile
          const latest = yield* store.latest(file)
          const previousFinished =
            latest._tag === "Finished"
              ? Option.some({ at: latest.at, name: latest.name })
              : Option.none()
          return yield* Effect.acquireUseRelease(
            // Taken in an acquire, so no interrupt comes between the take and its release.
            Effect.sync(() => {
              const saved = Option.filter(
                latest._tag === "Resumable" ? Option.some(latest.session) : Option.none(),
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
                    forgotten,
                  )
                : openedNew(
                    file,
                    result,
                    previousFinished,
                    watch ?? "off",
                    origin,
                    launchedFrom,
                    forgotten,
                  ),
            (saved) => (Option.isSome(saved) ? release(saved.value.id, "Opening") : Effect.void),
          )
        }, Effect.scoped)

        const resumeSaved = Effect.fnUntraced(function* (
          session: SessionId,
          watch: WatchMode,
          launchedFrom: Option.Option<string>,
        ) {
          // Taken in an acquire, so no interrupt comes between the take and its release.
          return yield* Effect.acquireUseRelease(
            Effect.suspend(() => {
              const taken = entries.get(session)
              if (taken !== undefined) return Effect.fail(refusal(session, taken))
              entries.set(session, { _tag: "Opening" })
              return Effect.void
            }),
            () =>
              Effect.gen(function* () {
                const forgotten = yield* forgottenMeanwhile
                const saved = yield* store.saved(session).pipe(Effect.mapError(sessionsUnreadable))
                if (Option.isNone(saved)) return yield* new UnknownSession({ session })
                const { runbook: file, name } = saved.value
                const result = yield* load(file)
                if (result._tag === "Invalid") return invalidOf(result)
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
                  forgotten,
                )
              }).pipe(Effect.scoped),
            () => release(session, "Opening"),
          )
        })

        const placeAtQuit = ({ session, opener }: OpenEntry): number =>
          session.closing() ? 2 : opener === "person" ? 0 : 1

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            const open = Array.from(openEntries())
              .reverse()
              .sort((a, b) => placeAtQuit(a) - placeAtQuit(b))
            const now = yield* Clock.currentTimeMillis
            let saves = true
            for (const [place, { session }] of open.entries())
              saves = yield* session.markUsed(now + open.length - place, saves)
            yield* Effect.forEach(open, ({ session }) => session.close, {
              concurrency: "unbounded",
              discard: true,
            })
          }),
        )

        yield* Effect.forkScoped(
          Stream.runForEach(settings.watch, ({ settings: { agentAccess, instructionMode } }) =>
            agentAccess && !instructionMode
              ? Effect.void
              : Effect.forEach(openEntries(), ({ session }) => session.denyApprovals, {
                  discard: true,
                }),
          ),
        )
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

        let acceptingSeen = yield* acceptingNow
        yield* Effect.forkScoped(
          Stream.runForEach(
            settings.watch,
            ({ settings: { autoAccept: on, editedFiles: policy } }) =>
              Effect.suspend(() => {
                const was = acceptingSeen
                if (on === was.autoAccept && policy === was.editedFiles) return Effect.void
                acceptingSeen = { autoAccept: on, editedFiles: policy }
                return Effect.forEach(
                  openEntries(),
                  ({ session }) => session.acceptingChanged(was),
                  {
                    discard: true,
                  },
                )
              }),
          ),
        )

        const engine = Engine.of({
          openSession: Effect.fn("Engine.openSession")(function* ({ path: file, watch }) {
            const { origin } = yield* Caller
            if (origin !== "person" && watch !== undefined && reloadsRunbook(watch))
              return yield* new Forbidden({
                command: "OpenSession",
                origin,
                reason: "watchReloads",
              })
            const opening = openRunbook(file, watch, origin, Option.none())
            if (origin !== "agent" || options.agentOpens !== "shared") return yield* opening
            return yield* sharedOpens.withPermit(
              Effect.gen(function* () {
                const answer = yield* answeredBy(file, undefined, origin)
                if (answer === undefined) return yield* opening
                return { _tag: "Opened", session: answer.view() } as const
              }),
            )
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
                ...listedMarks(session, remoteRunbooks.has(summary.path)),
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
            const found = yield* lookup(session)
            const trusted = yield* found.trust(hash, runner)
            if (trusted._tag !== "Trusted" || !remember) return trusted
            const file = found.summary().path
            if (remoteRunbooks.has(file)) return trusted
            const hashes = found.documentHash()
            if (hashes.combined !== hash) return trusted
            yield* Effect.uninterruptible(
              Effect.gen(function* () {
                if (!(yield* store.rememberTrust(file, hashes))) return
                yield* Effect.forEach(
                  openEntries().filter((open) => open.session.summary().path === file),
                  (open) => open.session.rememberedTrust(Option.some(hashes)),
                  { discard: true },
                )
              }),
            )
            return trusted
          }),

          forgetTrust: Effect.fn("Engine.forgetTrust")(function* ({ session }) {
            const file = (yield* lookup(session)).summary().path
            yield* Effect.uninterruptible(
              Effect.gen(function* () {
                yield* store
                  .forgetTrust(file)
                  .pipe(
                    Effect.mapError(
                      (error) => new TrustNotForgotten({ message: problemOf(error) }),
                    ),
                  )
                for (const forgotten of openings) forgotten.add(file)
                yield* Effect.forEach(
                  openEntries().filter((open) => open.session.summary().path === file),
                  (open) => open.session.forgetTrust,
                  { discard: true },
                )
              }),
            )
          }),

          renameSession: Effect.fn("Engine.renameSession")(function* ({ session, name }) {
            const found = yield* lookup(session)
            const named = sessionNameOf(name)
            if (Result.isFailure(named))
              return { _tag: "NameInvalid", problem: named.failure } as const
            const next = named.success
            return yield* naming.withPermit(
              Effect.gen(function* () {
                if (next === found.name()) return { _tag: "Renamed", name: next } as const
                if (inUse(next) || (yield* store.namesTaken([next])).length > 0)
                  return { _tag: "NameTaken" } as const
                yield* found.rename(next)
                yield* recentsChanged
                return { _tag: "Renamed", name: next } as const
              }),
            )
          }),

          launchRunbook: Effect.fn("Engine.launchRunbook")(function* ({
            path: file,
            remote,
            launchedFrom,
            watch,
          }) {
            const from = Option.fromUndefinedOr(launchedFrom)
            if (file !== undefined) {
              const answer = yield* answeredBy(file, remote, "person")
              if (answer !== undefined) return { _tag: "Opened", session: answer.view() } as const
              if (remote !== undefined) keepRemote(file, remote)
              return yield* openRunbook(file, watch, "person", from)
            }
            const nothing = { _tag: "NothingToResume" } as const
            return yield* Effect.gen(function* () {
              const last = yield* store.lastLaunched(from).pipe(Effect.mapError(sessionsUnreadable))
              if (Option.isNone(last)) return nothing
              const { id, runbook, finishedAt } = last.value
              const open = yield* openToShow(id)
              if (open !== undefined && open.opener !== "agent") {
                showLast(id)
                return { _tag: "Opened", session: open.session.view() } as const
              }
              if (!(yield* files.exists(runbook))) return nothing
              if (Option.isSome(finishedAt) || open !== undefined)
                return yield* openRunbook(runbook, watch, "person", from)
              return yield* resumeSaved(id, watch ?? "off", from)
            }).pipe(
              Effect.catchTag(["UnknownSession", "SessionBusy"], () => Effect.succeed(nothing)),
              Effect.catchTag("SessionsUnreadable", (error) =>
                Effect.as(Effect.logWarning(error.message), nothing),
              ),
            )
          }),

          checkLaunch: Effect.fn("Engine.checkLaunch")(function* ({ path: file, remote }) {
            const answer = yield* answering(file, remote, "person")
            if (answer !== undefined) return { _tag: "WouldOpen", session: answer[0] } as const
            const result = yield* load(file)
            return result._tag === "Invalid" ? invalidOf(result) : ({ _tag: "WouldOpen" } as const)
          }),

          getSessionFolder: Effect.fn("Engine.getSessionFolder")(function* ({ session }) {
            const found = yield* lookup(session)
            return { folder: sessionRoots(found.summary().path, workingFolders, found.id).working }
          }),

          listSavedSessions: Effect.fn("Engine.listSavedSessions")(function* ({ details }) {
            const { rows, more } = yield* store
              .list(LIMITS.maxSavedSessions)
              .pipe(Effect.mapError(sessionsUnreadable))
            const overviews =
              details === true
                ? yield* store.overviews(
                    rows.flatMap(({ id }) => (openOf(id) === undefined ? [id] : [])),
                  )
                : undefined
            const listed = yield* Effect.forEach(
              rows,
              (row) =>
                Effect.map(files.exists(row.runbook), (runbookFound) => {
                  const open = openOf(row.id)
                  return {
                    session: row.id,
                    name: open?.session.name() ?? row.name,
                    path: row.runbook,
                    createdAt: DateTime.makeUnsafe(row.createdAt),
                    usedAt: DateTime.makeUnsafe(row.usedAt),
                    ...Option.match(row.finishedAt, {
                      onNone: () => ({}),
                      onSome: (at) => ({ finishedAt: DateTime.makeUnsafe(at) }),
                    }),
                    ...(open === undefined ? {} : { openedBy: open.opener }),
                    runbookFound,
                    ...(open === undefined ? overviews?.get(row.id) : open.session.overview()),
                  }
                }),
              { concurrency: 8 },
            )
            return { sessions: listed, more }
          }),

          resumeSession: Effect.fn("Engine.resumeSession")(function* ({ session, replacing }) {
            const resume = Effect.fnUntraced(function* (
              replaced: { readonly id: SessionId; readonly found: Session } | undefined,
            ) {
              const open = yield* openToShow(session)
              if (open !== undefined && session !== replacing && open.opener === "agent")
                return { _tag: "SessionOpen" } as const
              if (open !== undefined) {
                showLast(session)
                return yield* replace(
                  Effect.succeed({ _tag: "Opened", session: open.session.view() } as const),
                  replaced,
                )
              }
              return yield* replace(resumeSaved(session, appWatch, Option.none()), replaced)
            })
            return yield* replacing === undefined || replacing === session
              ? resume(undefined)
              : withReplaced(replacing, (found) => resume({ id: replacing, found }))
          }),

          resetSession: Effect.fn("Engine.resetSession")(function* ({ session }) {
            return yield* withReplaced(
              session,
              Effect.fnUntraced(function* (found: Session) {
                const file = found.summary().path
                const result = yield* load(file)
                if (result._tag === "Invalid") return invalidOf(result)
                const started = openedNew(
                  file,
                  result,
                  Option.none(),
                  appWatch,
                  "person",
                  openOf(session)?.launchedFrom ?? Option.none(),
                  yield* forgottenMeanwhile,
                )
                return yield* replace(started, { id: session, found })
              }, Effect.scoped),
            )
          }),

          deleteSavedSession: Effect.fn("Engine.deleteSavedSession")(function* ({ session }) {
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
                  return yield* dropFolders(row.value.id).pipe(
                    Effect.matchEffect({
                      onFailure: (kept) =>
                        Effect.succeed(
                          kept._tag === "NotTrashed"
                            ? { ...kept, message: `The session was kept: ${kept.message}` }
                            : kept,
                        ),
                      onSuccess: () =>
                        store.forget(row.value.id).pipe(
                          Effect.andThen(recentsChanged),
                          Effect.as({ _tag: "Deleted" } as const),
                          Effect.catch((error) =>
                            Effect.as(logStoreError(error), { _tag: "RowKept" } as const),
                          ),
                        ),
                    }),
                  )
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
            return yield* (yield* lookup(session)).getNextFiles(block)
          }),

          acceptNextFiles: Effect.fn("Engine.acceptNextFiles")(function* ({
            session,
            block,
            nextFilesVersion,
            files: named,
          }) {
            return yield* (yield* lookup(session)).acceptNextFiles(block, nextFilesVersion, named)
          }),

          keepNextFiles: Effect.fn("Engine.keepNextFiles")(function* ({
            session,
            block,
            nextFilesVersion,
            files: named,
          }) {
            return yield* (yield* lookup(session)).keepNextFiles(block, nextFilesVersion, named)
          }),

          getGeneratedFiles: Effect.fn("Engine.getGeneratedFiles")(function* ({ session }) {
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
                if (forgot) yield* review.save(yield* Ref.get(review.state))
                return shown
              }),
            )
          }),

          reviewGeneratedFiles: Effect.fn("Engine.reviewGeneratedFiles")(function* (request) {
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
            return (yield* lookup(session))
              .repositories()
              .filter(({ unlisted }) => unlisted !== true)
              .map(({ block, path: folder }) => ({ block, folder }))
          }),

          getRepositoryChanges: Effect.fn("Engine.getRepositoryChanges")(function* ({
            session,
            block,
          }) {
            const folder = yield* registered(session, block)
            return yield* Effect.provideContext(readRepositoryChanges(folder), repositoryReads)
          }),

          getRepositoryInfo: Effect.fn("Engine.getRepositoryInfo")(function* ({ session, block }) {
            const folder = yield* registered(session, block)
            return yield* Effect.provideContext(readRepositoryInfo(folder), repositoryReads)
          }),

          getRepositoryFolder: Effect.fn("Engine.getRepositoryFolder")(function* ({
            session,
            block,
            path: relative,
          }) {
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
            const folder = yield* registered(session, block)
            return yield* Effect.provideContext(
              readRepositoryFile(folder, relative),
              repositoryReads,
            )
          }),

          lookup: Effect.fn("Engine.lookup")(function* ({ session, block, request }) {
            return yield* (yield* lookup(session)).lookup(block, request)
          }),

          suggest: Effect.fn("Engine.suggest")(function* ({ session, block, ...asked }) {
            return yield* (yield* lookup(session)).suggest(block, asked)
          }),

          previewMarkdown: Effect.fn("Engine.previewMarkdown")(function* ({ text }) {
            return yield* previews.parse(text, LIMITS.maxPreviewTreeChars)
          }),

          setValues: Effect.fn("Engine.setValues")(function* ({ session, block, values, parts }) {
            const { origin, found } = yield* askedOf(session)
            return yield* found.setValues(block, values, origin, parts)
          }),

          enterOutputs: Effect.fn("Engine.enterOutputs")(function* ({ session, block, outputs }) {
            return yield* (yield* lookup(session)).enterOutputs(block, outputs)
          }),

          markDone: Effect.fn("Engine.markDone")(function* ({ session, block, done }) {
            return yield* (yield* lookup(session)).markDone(block, done)
          }),

          tickItem: Effect.fn("Engine.tickItem")(function* ({ session, tick, ticked }) {
            return yield* (yield* lookup(session)).tick(tick, ticked)
          }),

          confirmValues: Effect.fn("Engine.confirmValues")(function* ({ session, block }) {
            const { origin, found } = yield* askedOf(session)
            return yield* found.confirmValues(block, origin)
          }),

          runBlock: Effect.fn("Engine.runBlock")(function* ({
            session,
            block,
            nextRunVersion,
            answer,
            nextFilesVersion,
            values,
          }) {
            const { origin, found } = yield* askedOf(session)
            return yield* found.runBlock(
              block,
              origin,
              nextRunVersion,
              answer,
              nextFilesVersion,
              undefined,
              { values },
            )
          }),

          cancelBlock: Effect.fn("Engine.cancelBlock")(function* ({ session, block, subject }) {
            const { origin, found } = yield* askedOf(session)
            return yield* found.cancelBlock(block, origin, subject)
          }),

          resetBlock: Effect.fn("Engine.resetBlock")(function* ({ session, block }) {
            const { origin, found } = yield* askedOf(session)
            return yield* found.resetBlock(block, origin)
          }),

          reloadFiles: Effect.fn("Engine.reloadFiles")(function* ({ session, block, hash }) {
            const found = yield* lookup(session)
            return yield* found.reloadFiles(
              block,
              hash,
              readRunbookFolder(path.dirname(found.summary().path), { homeFolders }).pipe(
                Effect.provideContext(fileSystem),
              ),
            )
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
            const { origin, found } = yield* askedOf(session)
            return yield* found.actOnCredential(block, action, origin)
          }),

          resolveApproval: Effect.fn("Engine.resolveApproval")(function* ({
            session,
            approval,
            approve,
          }) {
            return yield* (yield* lookup(session)).resolveApproval(approval, approve)
          }),

          watchLoginPath: options.liveEnvironment?.reads ?? NO_PATH_READS,
        })
        const reloads = RunbookReloads.of({
          reload: Effect.fn("RunbookReloads.reload")(function* (session, from, by) {
            return yield* reloadOf(yield* lookup(session), from, by)
          }),
          filesChanged: Effect.fn("RunbookReloads.filesChanged")(function* (session, paths) {
            yield* filesChangedOf(yield* lookup(session), paths)
          }),
        })
        return Context.make(Engine, engine).pipe(Context.add(RunbookReloads, reloads))
      }),
    )
}
