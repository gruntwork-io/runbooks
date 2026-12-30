import path from "node:path"
import { Deferred, Duration, Effect, Option, Queue, Stream } from "effect"
import type { RunbookPath } from "@runbooks/blocks-core/contract"
import { type FileFact, NOT_COPIED, RUNBOOK_FILE_LIMITS } from "../document/files.ts"
import { MAX_RUNBOOK_BYTES } from "../document/load.ts"
import { runbookHash } from "../document/parse.ts"
import { type FileWatchError, type FileWatchLimitError, isMissing } from "../errors/index.ts"
import { isContainedIn } from "../path-validation.ts"
import {
  type FileChangeEvent,
  type FileStat,
  FileSystem,
  type FileSystemShape,
  type WatchEvent,
} from "../services/FileSystem.ts"
import type { EventEnvelope, UnknownSequence, UnknownSession, WatchMode } from "./protocol.ts"
import type { ReloadFilesFrom, RunbookSeen } from "./session.ts"

export const WATCH_DEBOUNCE = Duration.millis(300)

/** macOS can drop a change made just after its watch says it is ready, so the files are read once more. */
const WATCH_SETTLES_IN = Duration.seconds(1)

/** A watch reports nothing more once its folder has moved, even when the folder is back. */
const LOOK_EVERY = Duration.seconds(2)

/** An editor may save a file by taking it away and writing it anew. */
const GONE_AFTER = Duration.seconds(1)

export interface Watched {
  readonly runbook: string
  readonly files: () => ReadonlyMap<RunbookPath, FileFact>
  /** With `folderChanged`, a watch of the runbook's folder while this is true: the session holds a copy of the folder for scripts. */
  readonly copied?: () => boolean
  readonly lastRead: () => string | undefined
  readonly sequence: () => number | undefined
  readonly events: (after: number | undefined) => Stream.Stream<EventEnvelope, UnknownSequence>
  readonly filesChanged: (paths: ReadonlyArray<RunbookPath>) => Effect.Effect<void, UnknownSession>
  readonly folderChanged?: () => Effect.Effect<void, UnknownSession>
  readonly reload: (from: ReloadFilesFrom) => Effect.Effect<unknown, UnknownSession>
  readonly runbookSeen: (
    look: Effect.Effect<RunbookSeen | undefined>,
  ) => Effect.Effect<void, UnknownSession>
  readonly isGone: () => boolean
  readonly refusedAsMissing: () => boolean
  readonly refusedFiles: () => ReadonlyArray<string>
  readonly refusedUnread: () => boolean
  readonly unwatched: (
    message: string,
    of: "runbook" | "rest",
  ) => Effect.Effect<void, UnknownSession>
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
  refused: ReadonlyArray<string>,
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
  for (const file of refused) if (isContainedIn(file, folder)) shallow.add(path.dirname(file))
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

/** Which folder the runbook is in and which file its path leads to, or none when that can't be told. A save changes neither. */
const placeOf = (fs: FileSystemShape, runbook: string) =>
  Effect.option(
    Effect.map(
      Effect.all([fs.stat(path.dirname(runbook)), fs.canonicalPath(runbook)]),
      ([folder, file]) => JSON.stringify([Option.getOrNull(folder.identity), file]),
    ),
  )

export const watchSession = (
  mode: Exclude<WatchMode, "off">,
  watched: Watched,
): Effect.Effect<void, never, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const reloads = reloadsRunbook(mode)
    const batch = { runbook: false, look: false, folder: false, paths: new Set<RunbookPath>() }
    let folderFailed = false
    const othersMoved = yield* Queue.unbounded<void>()
    const folderWatched = () =>
      mode === "runbookAndFiles" &&
      watched.copied?.() === true &&
      watched.folderChanged !== undefined
    const setNow = () =>
      watchSetOf(
        watched.runbook,
        watched.files(),
        reloads ? watched.refusedFiles() : [],
        folderWatched(),
      )
    /** The runbook's text on disk, or undefined when it can't be read whole. */
    const textOnDisk = Effect.suspend(() =>
      fs.readFileUpTo(watched.runbook, MAX_RUNBOOK_BYTES),
    ).pipe(
      Effect.match({
        onFailure: () => undefined,
        onSuccess: (head) => (head.truncated ? undefined : head.text),
      }),
    )

    let lost = false
    let unread = false
    const missing = Effect.suspend(() => fs.stat(watched.runbook)).pipe(
      Effect.match({ onFailure: isMissing, onSuccess: () => false }),
      Effect.tap((gone) =>
        Effect.sync(() => {
          if (gone) lost = true
        }),
      ),
    )
    let place: string | undefined
    const moved = Effect.suspend(() => placeOf(fs, watched.runbook)).pipe(
      Effect.map(
        Option.map((now) => {
          if (place !== undefined && now !== place) lost = true
          place = now
        }),
      ),
    )
    const reload = Effect.suspend(() => watched.reload(mode === "runbook" ? "held" : "read"))

    const seenNow = (wasMissing: boolean) =>
      Effect.gen(function* () {
        unread = false
        if (yield* missing) return wasMissing ? ({ _tag: "Gone" } as const) : undefined
        if (reloads) return { _tag: "There" } as const
        const head = yield* Effect.option(fs.readFileUpTo(watched.runbook, MAX_RUNBOOK_BYTES))
        unread = Option.isNone(head)
        if (Option.isNone(head)) return { _tag: "There" } as const
        const { text, truncated } = head.value
        const stat = truncated
          ? yield* Effect.option(fs.stat(watched.runbook))
          : Option.none<FileStat>()
        const beyond = Option.match(stat, {
          onNone: () => "",
          onSome: ({ size, mtime }) => `\0${size}\0${mtime.getTime()}`,
        })
        return { _tag: "Text", hash: runbookHash(`${text}${beyond}`), cut: truncated } as const
      })

    let triedRefused = false
    const retryRefused = Effect.gen(function* () {
      const readable = (yield* textOnDisk) !== undefined
      const retry = readable && !triedRefused
      triedRefused = readable
      if (retry) yield* reload
    })

    const lookAtRunbook = (wasMissing: boolean) =>
      Effect.gen(function* () {
        const wasGone = watched.isGone()
        if (reloads && !wasMissing && !wasGone) {
          if (watched.refusedUnread()) yield* retryRefused
          return
        }
        yield* watched.runbookSeen(seenNow(wasMissing))
        if (reloads && !wasGone && watched.isGone() && !watched.refusedAsMissing()) yield* reload
      })

    const take = Effect.gen(function* () {
      const { runbook, look, folder } = batch
      const paths = [...batch.paths]
      batch.runbook = false
      batch.look = false
      batch.folder = false
      batch.paths.clear()
      if (paths.length > 0) yield* watched.filesChanged(paths)
      if ((runbook || look || folder) && (yield* missing)) return
      if (
        runbook ||
        (look && (watched.refusedFiles().length > 0 || (yield* textOnDisk) !== watched.lastRead()))
      )
        yield* reload
      else if (folder) yield* watched.folderChanged?.() ?? Effect.void
    })

    const takeAgain = Effect.suspend(() => {
      if (reloads) batch[watched.lastRead() === undefined ? "runbook" : "look"] = true
      if (mode === "runbookAndFiles") batch.folder = true
      return Effect.andThen(take, lookAtRunbook(false))
    })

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
            const told = Effect.andThen(
              Effect.logWarning(message),
              watched.unwatched(message, "rest"),
            )
            return Stream.concat(
              Stream.fromEffectDrain(told),
              ready ? Stream.empty : Stream.succeed({ type: "ready" as const }),
            )
          }),
        )
    }

    const watchOnce = Effect.flatMap(Queue.unbounded<void>(), (looksAsked) => {
      const after = watched.sequence()
      const set = setNow()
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
      const ready = Deferred.makeUnsafe<void>()
      const lookAtAll = Effect.sync(() => {
        lookUnlessLooking()
        return {
          runbook: false,
          look: reloads,
          paths: [...watched.files().keys()],
          folder: folderWatched(),
        }
      })
      const secondLook = Effect.andThen(
        Effect.andThen(Deferred.await(ready), Effect.sleep(WATCH_SETTLES_IN)),
        lookAtAll,
      )
      lost = false
      let looking = false
      const askLook = () => {
        looking = true
        Queue.offerUnsafe(looksAsked, undefined)
      }
      const lookUnlessLooking = () => {
        if (!looking) askLook()
      }
      const looks = Stream.fromQueue(looksAsked).pipe(
        Stream.switchMap(() =>
          Stream.fromEffect(
            Effect.andThen(Effect.sleep(WATCH_DEBOUNCE), missing).pipe(
              Effect.tap((gone) => (gone ? Effect.sleep(GONE_AFTER) : Effect.void)),
            ),
          ),
        ),
        Stream.map((wasMissing) => ({ _tag: "look", wasMissing }) as const),
      )
      const isBack = Effect.map(Effect.andThen(moved, missing), (gone) => {
        const refused = watched.refusedUnread()
        if (!refused) triedRefused = false
        if (gone ? !watched.isGone() : unread || refused) lookUnlessLooking()
        return !gone && (lost || watched.isGone() || watched.refusedAsMissing())
      })
      const back = Stream.merge(
        Stream.fromEffectRepeat(Effect.andThen(Effect.sleep(LOOK_EVERY), isBack)),
        Stream.fromEffectDrain(
          Effect.andThen(isBack, Effect.andThen(Deferred.await(ready), isBack)),
        ),
      ).pipe(
        Stream.filter((found) => found),
        Stream.as({ _tag: "back" } as const),
      )
      const lookAgain = Stream.fromQueue(othersMoved).pipe(
        Stream.debounce(WATCH_SETTLES_IN),
        Stream.mapEffect(() => lookAtAll),
      )
      const nothing = { runbook: false, look: false, paths: [], folder: false }
      const reported = Stream.mergeAll(watches, { concurrency: "unbounded" }).pipe(
        Stream.mapEffect(({ event, ofFolder }) => {
          if (event.type !== "ready") {
            const news = touched(event, watched.runbook, watched.files(), ofFolder)
            if (event.type === "unlink" && news.runbook) lost = true
            if (news.runbook) askLook()
            const at = path.resolve(event.path).toLowerCase()
            const refused = watched
              .refusedFiles()
              .some((file) => path.resolve(file).toLowerCase() === at)
            return Effect.succeed({ ...news, look: reloads && refused })
          }
          if (event.again) return Effect.as(Queue.offer(othersMoved, undefined), nothing)
          return --starting === 0
            ? Effect.andThen(Deferred.succeed(ready, undefined), lookAtAll)
            : Effect.succeed(nothing)
        }),
      )
      const looksAtAll = Stream.merge(Stream.fromEffect(secondLook), lookAgain)
      const seen = Stream.merge(reported, looksAtAll).pipe(
        Stream.filter(
          (news) => (reloads && news.runbook) || news.look || news.paths.length > 0 || news.folder,
        ),
        Stream.tap((news) =>
          Effect.sync(() => {
            if (reloads && news.runbook) batch.runbook = true
            if (news.look) batch.look = true
            if (news.folder) batch.folder = true
            for (const named of news.paths) batch.paths.add(named)
          }),
        ),
      )
      const waiting = batch.runbook || batch.folder || batch.paths.size > 0
      const saves = (waiting ? Stream.concat(Stream.succeed(undefined), seen) : seen).pipe(
        Stream.debounce(WATCH_DEBOUNCE),
        Stream.as({ _tag: "take" } as const),
      )
      let nextSequence = after === undefined ? 0 : after + 1
      const renamed = Stream.filter(watched.events(after), (envelope) => {
        const dropped = envelope.sequence !== nextSequence
        nextSequence = envelope.sequence + 1
        const { _tag } = envelope.event
        return (
          (dropped || _tag === "DocumentChanged" || _tag === "ReloadHeldChanged") &&
          keyOf(setNow()) !== keyOf(set)
        )
      }).pipe(Stream.as({ _tag: "watchAgain" } as const))
      return Stream.merge(Stream.merge(saves, renamed), Stream.merge(back, looks)).pipe(
        Stream.mapEffect((next) => {
          switch (next._tag) {
            case "take":
              return Effect.as(take, false)
            case "look":
              looking = false
              return Effect.as(lookAtRunbook(next.wasMissing), false)
            case "back":
              return Effect.as(takeAgain, true)
            case "watchAgain":
              return Effect.succeed(true)
          }
        }),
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
      return Effect.andThen(Effect.logWarning(message), watched.unwatched(message, "runbook"))
    }),
    Effect.catchTags({ UnknownSession: () => Effect.void, UnknownSequence: () => Effect.void }),
  )
