import path from "node:path"
import { Deferred, Duration, Effect, Option, Stream } from "effect"
import type { RunbookPath } from "@runbooks/blocks-core/contract"
import type { FileFact } from "../document/files.ts"
import { MAX_RUNBOOK_BYTES } from "../document/load.ts"
import type { FileWatchError, FileWatchLimitError } from "../errors/index.ts"
import { isContainedIn } from "../path-validation.ts"
import { type FileChangeEvent, FileSystem } from "../services/FileSystem.ts"
import type { EventEnvelope, UnknownSequence, UnknownSession, WatchMode } from "./protocol.ts"
import type { ReloadFilesFrom } from "./session.ts"

export const WATCH_DEBOUNCE = Duration.millis(300)

/** macOS can drop a change made just after its watch says it is ready, so the files are read once more. */
const WATCH_SETTLES_IN = Duration.seconds(1)

export interface Watched {
  readonly runbook: string
  readonly files: () => ReadonlyMap<RunbookPath, FileFact>
  readonly source: () => string
  readonly sequence: () => number | undefined
  readonly events: (after: number | undefined) => Stream.Stream<EventEnvelope, UnknownSequence>
  readonly filesChanged: (paths: ReadonlyArray<RunbookPath>) => Effect.Effect<void, UnknownSession>
  readonly reload: (from: ReloadFilesFrom) => Effect.Effect<unknown, UnknownSession>
  readonly unwatched: (message: string) => Effect.Effect<void, UnknownSession>
}

interface WatchSet {
  readonly shallow: ReadonlyArray<string>
  readonly deep: ReadonlyArray<string>
}

const isFolder = (named: RunbookPath, fact: FileFact): boolean =>
  fact._tag === "Found" && !(fact.texts.length === 1 && fact.texts[0]?.path === named)

const watchSetOf = (runbook: string, files: ReadonlyMap<RunbookPath, FileFact>): WatchSet => {
  const folder = path.dirname(runbook)
  const shallow = new Set([folder])
  const deep = new Set<string>()
  for (const [named, fact] of files) {
    const at = path.resolve(folder, named)
    if (!isContainedIn(at, folder)) continue
    if (isFolder(named, fact)) deep.add(at)
    else shallow.add(path.dirname(at))
  }
  return { shallow: [...shallow].sort(), deep: [...deep].sort() }
}

const keyOf = (set: WatchSet) => JSON.stringify(set)

const touched = (
  event: FileChangeEvent,
  runbook: string,
  files: ReadonlyMap<RunbookPath, FileFact>,
): { readonly runbook: boolean; readonly paths: ReadonlyArray<RunbookPath> } => {
  const at = path.resolve(event.path).toLowerCase()
  const folder = path.dirname(runbook)
  const paths = [...files.keys()].filter((named) => {
    const full = path.resolve(folder, named).toLowerCase()
    return at === full || at.startsWith(`${full}${path.sep}`)
  })
  return { runbook: at === path.resolve(runbook).toLowerCase(), paths }
}

const unwatchedMessage = (runbook: string, error: FileWatchError | FileWatchLimitError): string => {
  const reason = error.cause instanceof Error ? error.cause.message : String(error.cause)
  const failed = `Runbooks could not watch ${runbook}, or the files it names, for changes (${reason}), so saving them shows nothing here.`
  return error._tag === "FileWatchLimitError"
    ? `${failed} Linux's limit on file watches was reached: raise fs.inotify.max_user_watches, then open the runbook again.`
    : `${failed} Open the runbook again to watch it.`
}

export const watchSession = (
  mode: Exclude<WatchMode, "off">,
  watched: Watched,
): Effect.Effect<void, never, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const reloads = mode === "runbook" || mode === "runbookAndFiles"
    const batch = { runbook: false, paths: new Set<RunbookPath>() }
    const take = Effect.suspend(() => {
      const { runbook } = batch
      const paths = [...batch.paths]
      batch.runbook = false
      batch.paths.clear()
      return Effect.andThen(
        paths.length === 0 ? Effect.void : watched.filesChanged(paths),
        runbook ? watched.reload(mode === "runbook" ? "held" : "read") : Effect.void,
      )
    })

    /** The runbook's text on disk, or undefined when it can't be read whole. */
    const textOnDisk = reloads
      ? Effect.match(fs.readFileUpTo(watched.runbook, MAX_RUNBOOK_BYTES), {
          onFailure: () => undefined,
          onSuccess: (head) => (head.truncated ? undefined : head.text),
        })
      : Effect.succeed(undefined)

    const watchOnce = Effect.suspend(() => {
      const after = watched.sequence()
      const set = watchSetOf(watched.runbook, watched.files())
      const watches = [
        fs.watch([...set.shallow], { depth: 0 }),
        ...(set.deep.length === 0 ? [] : [fs.watch([...set.deep])]),
      ]
      let starting = watches.length
      let runbookReported = false
      const ready = Deferred.makeUnsafe<string | undefined>()
      const everyFile = (runbook: boolean) => ({ runbook, paths: [...watched.files().keys()] })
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
        Stream.mapEffect((event) => {
          if (event.type === "ready")
            return --starting === 0 ? firstLook : Effect.succeed({ runbook: false, paths: [] })
          const news = touched(event, watched.runbook, watched.files())
          if (news.runbook) runbookReported = true
          return Effect.succeed(news)
        }),
      )
      const seen = Stream.merge(reported, Stream.fromEffect(secondLook)).pipe(
        Stream.filter((news) => (reloads && news.runbook) || news.paths.length > 0),
        Stream.tap((news) =>
          Effect.sync(() => {
            if (reloads && news.runbook) batch.runbook = true
            for (const named of news.paths) batch.paths.add(named)
          }),
        ),
      )
      const waiting = batch.runbook || batch.paths.size > 0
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
          keyOf(watchSetOf(watched.runbook, watched.files())) !== keyOf(set)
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
