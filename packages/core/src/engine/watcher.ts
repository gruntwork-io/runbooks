import path from "node:path"
import { Deferred, Duration, Effect, Option, Stream } from "effect"
import type { RunbookPath } from "@runbooks/blocks-core/contract"
import { type FileFact, NOT_COPIED, RUNBOOK_FILE_LIMITS } from "../document/files.ts"
import { MAX_RUNBOOK_BYTES } from "../document/load.ts"
import type { FileWatchError, FileWatchLimitError } from "../errors/index.ts"
import { isContainedIn } from "../path-validation.ts"
import { type FileChangeEvent, FileSystem, type WatchEvent } from "../services/FileSystem.ts"
import type { EventEnvelope, UnknownSequence, UnknownSession, WatchMode } from "./protocol.ts"
import type { ReloadFilesFrom } from "./session.ts"

export const WATCH_DEBOUNCE = Duration.millis(300)

/** macOS can drop a change made just after its watch says it is ready, so the files are read once more. */
const WATCH_SETTLES_IN = Duration.seconds(1)

export interface Watched {
  readonly runbook: string
  readonly files: () => ReadonlyMap<RunbookPath, FileFact>
  /** With `folderChanged`, a watch of the runbook's folder while this is true: the session holds a copy of the folder for scripts. */
  readonly copied?: () => boolean
  readonly source: () => string
  readonly sequence: () => number | undefined
  readonly events: (after: number | undefined) => Stream.Stream<EventEnvelope, UnknownSequence>
  readonly filesChanged: (paths: ReadonlyArray<RunbookPath>) => Effect.Effect<void, UnknownSession>
  readonly folderChanged?: () => Effect.Effect<void, UnknownSession>
  readonly reload: (from: ReloadFilesFrom) => Effect.Effect<unknown, UnknownSession>
  readonly unwatched: (message: string) => Effect.Effect<void, UnknownSession>
}

interface WatchSet {
  readonly shallow: ReadonlyArray<string>
  readonly deep: ReadonlyArray<string>
  readonly folder: boolean
}

const isCopied = (at: string, folder: string): boolean =>
  isContainedIn(at, folder) &&
  !path
    .relative(folder, at)
    .split(path.sep)
    .some((name) => NOT_COPIED.has(name))

const isFolder = (named: RunbookPath, fact: FileFact): boolean =>
  fact._tag === "Found" && !(fact.texts.length === 1 && fact.texts[0]?.path === named)

const watchSetOf = (
  runbook: string,
  files: ReadonlyMap<RunbookPath, FileFact>,
  folderWatched: boolean,
): WatchSet => {
  const folder = path.dirname(runbook)
  const shallow = new Set([folder])
  const deep = new Set<string>()
  for (const [named, fact] of files) {
    const at = path.resolve(folder, named)
    if (!isContainedIn(at, folder)) continue
    if (isFolder(named, fact)) deep.add(at)
    else shallow.add(path.dirname(at))
  }
  return { shallow: [...shallow].sort(), deep: [...deep].sort(), folder: folderWatched }
}

const keyOf = (set: WatchSet) => JSON.stringify(set)

/** Each watch answers for its own kind, so a save two watches report counts once, however far apart. */
const touched = (
  event: FileChangeEvent,
  runbook: string,
  files: ReadonlyMap<RunbookPath, FileFact>,
  ofFolder: boolean,
): {
  readonly runbook: boolean
  readonly paths: ReadonlyArray<RunbookPath>
  readonly folder: boolean
} => {
  const real = path.resolve(event.path)
  const at = real.toLowerCase()
  const folder = path.dirname(runbook)
  const paths = [...files.keys()].filter((named) => {
    const full = path.resolve(folder, named).toLowerCase()
    return at === full || at.startsWith(`${full}${path.sep}`)
  })
  const runbookAt = at === path.resolve(runbook).toLowerCase()
  if (!ofFolder) return { runbook: runbookAt, paths, folder: false }
  return {
    runbook: false,
    paths: [],
    folder: !runbookAt && paths.length === 0 && isCopied(real, folder),
  }
}

const unwatchedMessage = (runbook: string, error: FileWatchError | FileWatchLimitError): string => {
  const reason = error.cause instanceof Error ? error.cause.message : String(error.cause)
  const failed = `Runbooks could not watch ${runbook}, or the files it names, for changes (${reason}), so saving them shows nothing here.`
  return error._tag === "FileWatchLimitError"
    ? `${failed} Linux's limit on file watches was reached: raise fs.inotify.max_user_watches, then open the runbook again.`
    : `${failed} Open the runbook again to watch it.`
}

const restUnwatchedMessage = (
  folder: string,
  error: FileWatchError | FileWatchLimitError,
): string => {
  const reason = error.cause instanceof Error ? error.cause.message : String(error.cause)
  const failed = `Runbooks could not watch the files in ${folder} that no block names for changes (${reason}), so saving one shows nothing here. Saving the runbook reads them again.`
  return error._tag === "FileWatchLimitError"
    ? `${failed} Linux's limit on file watches was reached: raise fs.inotify.max_user_watches, then open the runbook again.`
    : failed
}

export const reloadsRunbook = (mode: WatchMode): boolean =>
  mode === "runbook" || mode === "runbookAndFiles"

export const watchSession = (
  mode: Exclude<WatchMode, "off">,
  watched: Watched,
): Effect.Effect<void, never, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const reloads = reloadsRunbook(mode)
    const batch = { runbook: false, folder: false, paths: new Set<RunbookPath>() }
    let folderFailed = false
    const folderWatched = () =>
      mode === "runbookAndFiles" &&
      watched.copied?.() === true &&
      watched.folderChanged !== undefined
    const take = Effect.suspend(() => {
      const { runbook, folder } = batch
      const paths = [...batch.paths]
      batch.runbook = false
      batch.folder = false
      batch.paths.clear()
      return Effect.andThen(
        paths.length === 0 ? Effect.void : watched.filesChanged(paths),
        runbook
          ? watched.reload(mode === "runbook" ? "held" : "read")
          : folder
            ? (watched.folderChanged?.() ?? Effect.void)
            : Effect.void,
      )
    })

    /** The runbook's text on disk, or undefined when it can't be read whole. */
    const textOnDisk = reloads
      ? Effect.match(fs.readFileUpTo(watched.runbook, MAX_RUNBOOK_BYTES), {
          onFailure: () => undefined,
          onSuccess: (head) => (head.truncated ? undefined : head.text),
        })
      : Effect.succeed(undefined)

    /** Its failure ends no other watch, and it says it is ready all the same: the first look waits for every watch. */
    const folderWatch = () => {
      const folder = path.dirname(watched.runbook)
      let ready = false
      return fs
        .watch([folder], { depth: RUNBOOK_FILE_LIMITS.depth, skipNames: [...NOT_COPIED] })
        .pipe(
          Stream.tap((event) =>
            Effect.sync(() => {
              if (event.type === "ready") ready = true
            }),
          ),
          Stream.catch((error) => {
            folderFailed = true
            const message = restUnwatchedMessage(folder, error)
            const told = Effect.andThen(Effect.logWarning(message), watched.unwatched(message))
            return Stream.concat(
              Stream.fromEffectDrain(told),
              ready ? Stream.empty : Stream.succeed({ type: "ready" as const }),
            )
          }),
        )
    }

    const watchOnce = Effect.suspend(() => {
      const after = watched.sequence()
      const set = watchSetOf(watched.runbook, watched.files(), folderWatched())
      const tagged = (
        watch: Stream.Stream<WatchEvent, FileWatchError | FileWatchLimitError | UnknownSession>,
        ofFolder: boolean,
      ) => Stream.map(watch, (event) => ({ event, ofFolder }))
      const watches = [
        tagged(fs.watch([...set.shallow], { depth: 0 }), false),
        ...(set.deep.length === 0 ? [] : [tagged(fs.watch([...set.deep]), false)]),
        ...(set.folder && !folderFailed ? [tagged(folderWatch(), true)] : []),
      ]
      let starting = watches.length
      let runbookReported = false
      const ready = Deferred.makeUnsafe<string | undefined>()
      const everyFile = (runbook: boolean) => ({
        runbook,
        paths: [...watched.files().keys()],
        folder: folderWatched(),
      })
      const firstLook = Effect.gen(function* () {
        const text = yield* textOnDisk
        yield* Deferred.succeed(ready, text)
        return everyFile(reloads && (text === undefined || text !== watched.source()))
      })
      const secondLook = Effect.gen(function* () {
        const first = yield* Deferred.await(ready)
        yield* Effect.sleep(WATCH_SETTLES_IN)
        const text = yield* textOnDisk
        return everyFile(!runbookReported && text !== first)
      })
      const reported = Stream.mergeAll(watches, { concurrency: "unbounded" }).pipe(
        Stream.mapEffect(({ event, ofFolder }) => {
          if (event.type === "ready")
            return --starting === 0
              ? firstLook
              : Effect.succeed({ runbook: false, paths: [], folder: false })
          const news = touched(event, watched.runbook, watched.files(), ofFolder)
          if (news.runbook) runbookReported = true
          return Effect.succeed(news)
        }),
      )
      const seen = Stream.merge(reported, Stream.fromEffect(secondLook)).pipe(
        Stream.filter((news) => (reloads && news.runbook) || news.paths.length > 0 || news.folder),
        Stream.tap((news) =>
          Effect.sync(() => {
            if (reloads && news.runbook) batch.runbook = true
            if (news.folder) batch.folder = true
            for (const named of news.paths) batch.paths.add(named)
          }),
        ),
      )
      const waiting = batch.runbook || batch.folder || batch.paths.size > 0
      const saves = (waiting ? Stream.concat(Stream.succeed(undefined), seen) : seen).pipe(
        Stream.debounce(WATCH_DEBOUNCE),
        Stream.as("take" as const),
      )
      let nextSequence = after === undefined ? 0 : after + 1
      const renamed = Stream.filter(watched.events(after), (envelope) => {
        const dropped = envelope.sequence !== nextSequence
        nextSequence = envelope.sequence + 1
        return (
          (dropped || envelope.event._tag === "DocumentChanged") &&
          keyOf(watchSetOf(watched.runbook, watched.files(), folderWatched())) !== keyOf(set)
        )
      }).pipe(Stream.as("watchAgain" as const))
      return Stream.merge(saves, renamed).pipe(
        Stream.mapEffect((next) =>
          next === "take" ? Effect.as(take, false) : Effect.succeed(true),
        ),
        Stream.takeUntil((again) => again),
        Stream.runLast,
        Effect.map(Option.getOrElse(() => false)),
      )
    })

    const watchFrom: Effect.Effect<
      void,
      FileWatchError | FileWatchLimitError | UnknownSession | UnknownSequence,
      FileSystem
    > = Effect.flatMap(watchOnce, (again) => (again ? watchFrom : Effect.void))
    yield* watchFrom
  }).pipe(
    Effect.catchTag(["FileWatchError", "FileWatchLimitError"], (error) => {
      const message = unwatchedMessage(watched.runbook, error)
      return Effect.andThen(Effect.logWarning(message), watched.unwatched(message))
    }),
    Effect.catchTags({ UnknownSession: () => Effect.void, UnknownSequence: () => Effect.void }),
  )
