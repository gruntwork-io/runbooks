/**
 * The runbook a launch of the app names, and opening it for the person who
 * launched it.
 *
 * - The command line's first argument that is not a switch names it. An
 *   unpackaged run (`electron <entry> ...`) passes the app's entry first,
 *   which is not a runbook. Chromium's and Electron's switches start with
 *   `-`, as `-psn_...` does, which macOS adds to an app it starts.
 * - A remote source (`isRemoteSource`: a GitHub or GitLab URL, or a
 *   go-getter source) is cloned into the clones folder, and the runbook it
 *   names there opens (`remoteRunbook.ts`).
 * - Otherwise it is a path. A relative path resolves against the folder the
 *   app was started in, and a folder names the `runbook.mdx` in it.
 * - Main opens it with a client of its own on the engine it serves the page,
 *   with a person's origin: the person launched the app with that path. Main
 *   serves the page only once that open is done. A page that asks before then
 *   waits in main's queue (`ipcServer.ts`), and `ListSessions` finds the
 *   session.
 * - It asks with `LaunchRunbook`, which records the folder the launch came
 *   from (`Launch.launchedFrom`) in the session. A launch that names no
 *   runbook resumes the session last used of those launched from its folder,
 *   or of all of them from none (the dock, a shortcut, the home folder). When
 *   there is none, the page shows its welcome screen. File > Open Runbook...
 *   came from no folder, and the session keeps its own.
 * - It opens in the watch mode the command line's flags ask for
 *   (`watchModeOf`), as does each runbook a later launch names: the flags are
 *   read only when they start the app, as the old app's were, so a later
 *   launch's runbook opens in the first launch's mode, whatever flags it
 *   passes.
 * - What keeps it from opening goes to `log`, one line each: main's standard
 *   error. A line shows a remote source without its credentials, and no
 *   token (`redactSecrets`). The page cannot learn of an open it did not make
 *   that failed: it finds no session, and shows the welcome screen.
 * - A later launch on the same user data folder hands its runbook to this
 *   app, which opens them one at a time once the first is open. Each that
 *   opens is shown (`Launches.show`): main reloads the page, and the page
 *   shows the session the engine opened last. One that doesn't open leaves
 *   the page as it is, and its line goes to this app's standard error. A
 *   later launch that names no runbook resumes one only from a folder, and
 *   one already open is not shown again, as today's app does
 *   (electron/main/launch-session.ts `planSecondLaunch`).
 * - File > Open from URL… (`OpenFromUrl`, which main serves as
 *   `RemoteRunbooks`: `remoteRunbooksLayer`) clones the source the window
 *   sends, answers the window with why it couldn't, and opens the runbook
 *   the clone holds as File > Open Runbook… opens a file: one launch more,
 *   in place of the shown runbook (`openFromUrl`).
 */
import path from "node:path"
import { Cause, Effect, Layer, Queue } from "effect"
import type { RpcClientError, RpcServer } from "effect/rpc"
import { redactSecrets } from "@runbooks/core/domain/vcs/redact"
import type { FileNotFoundError, FileReadError, RemoteSourceError } from "@runbooks/core/errors"
import { errorMessage } from "@runbooks/core/errors/message"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import {
  type EngineServed,
  type Forbidden,
  type RunbookUnreadable,
  shownSession,
  type WatchMode,
} from "@runbooks/core/protocol"
import { RemoteRunbooks } from "@runbooks/core/domain/system/remoteRunbooks"
import { isRemoteSource, redactSourceCredentials } from "@runbooks/core/remote-source"
import type { Environment } from "@runbooks/core/services/Environment"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import type { GitClient } from "@runbooks/core/services/GitClient"
import type { ProcessSpawner } from "@runbooks/core/services/ProcessSpawner"
import type { VcsCredentials } from "@runbooks/core/services/VcsCredentials"
import { serveEngineToPage } from "./ipcServer.ts"
import { resolveRemoteRunbook } from "./remoteRunbook.ts"
import { type DesktopFolders, launchFolder } from "./sessions/launchFolder.ts"

/** The file a folder given on the command line names. */
export const RUNBOOK_FILE = "runbook.mdx"

/**
 * The runbook argument in `argv` (`process.argv`), if any. `defaultApp` is
 * `process.defaultApp`: true in an unpackaged run, whose first argument that
 * is not a switch is the app's entry.
 */
export function launchArgument(
  argv: ReadonlyArray<string>,
  defaultApp: boolean,
): string | undefined {
  const positional = argv.slice(1).filter((argument) => !argument.startsWith("-"))
  return positional[defaultApp ? 1 : 0]
}

/** The flag that has the app reload a runbook each time it is saved. */
const WATCH_FLAG = "--watch"

/** The flag that, with `--watch`, keeps the files a runbook's blocks name at the text the session holds. */
const DISABLE_LIVE_FILE_RELOAD_FLAG = "--disable-live-file-reload"

/**
 * The watch mode `argv` (`process.argv`) asks for, as the old app's flags
 * did. Each flag is a switch, matched whole, anywhere on the line. Any other
 * switch is Chromium's or Electron's, and ignored, as `launchArgument`
 * ignores it.
 *
 * - No flags: `notice`. A session watches the files its blocks name, and a
 *   block whose files change says so until the person reloads them.
 * - `--watch`: `runbookAndFiles`. Each save of the runbook reloads it, and
 *   the files it names are read again.
 * - `--watch --disable-live-file-reload`: `runbook`. Each save reloads the
 *   runbook, and the files it names keep the text the session holds.
 * - `--disable-live-file-reload` alone: `notice`. It says what a reload of
 *   the runbook reads, and without `--watch` the runbook doesn't reload. The
 *   old app took it so too, and still watched its blocks' script files.
 */
export function watchModeOf(argv: ReadonlyArray<string>): WatchMode {
  const flags = new Set(argv.slice(1))
  if (!flags.has(WATCH_FLAG)) return "notice"
  return flags.has(DISABLE_LIVE_FILE_RELOAD_FLAG) ? "runbook" : "runbookAndFiles"
}

/** Why the runbook a launch names could not be found. */
export type LaunchProblem =
  | { readonly _tag: "Missing"; readonly path: string }
  | { readonly _tag: "NoRunbookInFolder"; readonly folder: string }
  | { readonly _tag: "UnknownFolder"; readonly argument: string }
  /** Something is at `path`, but it can't be read: a cycle of links, a folder on the way the app may not search. */
  | { readonly _tag: "Unreadable"; readonly path: string; readonly message: string }

/** A failed stat of `at` as a launch problem: `absent` where nothing is, `Unreadable` where something is. */
const problemAt =
  (at: string, absent: LaunchProblem) =>
  (error: FileNotFoundError | FileReadError): LaunchProblem =>
    error._tag === "FileNotFoundError"
      ? absent
      : { _tag: "Unreadable", path: at, message: errorMessage(error.cause) }

/**
 * The runbook file `argument` names: itself, or the `runbook.mdx` in the
 * folder it names. `startedIn` is the folder the app was started in, or
 * undefined when it can't be read (it was deleted), and a relative argument
 * then names nothing.
 */
export const findLaunchRunbook = (
  argument: string,
  startedIn: string | undefined,
): Effect.Effect<string, LaunchProblem, FileSystem> =>
  Effect.gen(function* () {
    if (startedIn === undefined && !path.isAbsolute(argument))
      return yield* Effect.fail<LaunchProblem>({ _tag: "UnknownFolder", argument })
    const target = path.resolve(startedIn ?? "/", argument)
    const fs = yield* FileSystem
    const stat = yield* fs
      .stat(target)
      .pipe(Effect.mapError(problemAt(target, { _tag: "Missing", path: target })))
    if (!stat.isDirectory) return target
    const runbook = path.join(target, RUNBOOK_FILE)
    yield* fs
      .stat(runbook)
      .pipe(Effect.mapError(problemAt(runbook, { _tag: "NoRunbookInFolder", folder: target })))
    return runbook
  })

/** What a launch gives: the argument, and the folder it was started in. */
export interface Launch {
  /** The runbook it names; absent, it resumes the session last launched from `launchedFrom`. */
  readonly argument?: string
  readonly startedIn: string | undefined
  /**
   * The folder the sessions know the launch came from (`launchFolder`):
   * absent for one the desktop starts the app in, or File > Open
   * Runbook….
   */
  readonly launchedFrom?: string
  /**
   * Opens in place of the runbook the window shows, as File > Open
   * Runbook… does: once it opens, the session a person opened last
   * before it (`shownSession`) closes, and an agent's stay open. A later
   * launch opens beside it.
   */
  readonly inPlace?: boolean
}

/** What main knows of where a launch starts. */
export interface LaunchContext {
  /** `process.defaultApp`: true in an unpackaged run (`launchArgument`). */
  readonly defaultApp: boolean
  readonly desktop: DesktopFolders
}

/**
 * The launch `argv` makes, started in `folder`: the runbook it names, if
 * any, and the folder the sessions record for it (`launchFolder`). The first
 * launch always opens it: with no runbook, the session it resumes.
 */
export function launchOf(
  argv: ReadonlyArray<string>,
  folder: string | undefined,
  { defaultApp, desktop }: LaunchContext,
): Launch {
  const argument = launchArgument(argv, defaultApp)
  const launchedFrom = launchFolder(folder, desktop)
  return {
    ...(argument === undefined ? {} : { argument }),
    startedIn: folder,
    ...(launchedFrom === undefined ? {} : { launchedFrom }),
  }
}

/**
 * What a later launch on the same user data folder opens, started in
 * `workingDirectory`, or none. A folder that is not absolute names nothing:
 * a relative argument then names nothing, rather than a runbook in this
 * app's folder. A launch that names no runbook and comes from no folder (the
 * dock, a shortcut, the home folder) opens nothing, as today's does: the
 * window, which main focuses, already shows a session or the welcome screen.
 */
export function laterLaunch(
  argv: ReadonlyArray<string>,
  workingDirectory: string,
  context: LaunchContext,
): Launch | undefined {
  const folder = path.isAbsolute(workingDirectory) ? workingDirectory : undefined
  const later = launchOf(argv, folder, context)
  return later.argument === undefined && later.launchedFrom === undefined ? undefined : later
}

/** How many later launches may wait to open. One past them is refused. */
export const MAX_WAITING_LAUNCHES = 16

/** The line that waits for the runbooks later launches name. */
export const makeLaterLaunches = (): Effect.Effect<Queue.Queue<Launch>> =>
  Queue.dropping<Launch>(MAX_WAITING_LAUNCHES)

/** `argument` as a line shows it: a remote source without its credentials. */
const shownArgument = (argument: string): string =>
  isRemoteSource(argument) ? redactSourceCredentials(argument) : argument

/** What `launch` opens, as a line shows it. */
const shownLaunch = ({ argument, launchedFrom }: Launch): string => {
  if (argument !== undefined) return shownArgument(argument)
  return launchedFrom === undefined
    ? "the last session"
    : `the session last launched from ${launchedFrom}`
}

/**
 * Puts `launch` in `later` to open, or says on `log` that it can't when
 * `MAX_WAITING_LAUNCHES` already wait.
 */
export function waitToOpen(
  later: Queue.Enqueue<Launch>,
  launch: Launch,
  log: (line: string) => void,
): void {
  if (Queue.offerUnsafe(later, launch)) return
  log(
    redactSecrets(
      `Runbooks could not open ${shownLaunch(launch)}: ${MAX_WAITING_LAUNCHES} launches already wait to open. Launch it again once they have.`,
    ),
  )
}

/** Why the launch's runbook did not open. */
type LaunchFailure =
  | LaunchProblem
  | RemoteSourceError
  | RunbookUnreadable
  | Forbidden
  | RpcClientError.RpcClientError

/** The line that says why `failure` kept the launch's runbook from opening. */
const failureLine = (failure: LaunchFailure): string => {
  switch (failure._tag) {
    case "Missing":
      return `Runbooks could not open ${failure.path}: there is no file or folder there.`
    case "NoRunbookInFolder":
      return `Runbooks could not open ${failure.folder}: the folder has no ${RUNBOOK_FILE}.`
    case "Unreadable":
      return `Runbooks could not open ${failure.path}: it can't be read: ${failure.message}`
    case "UnknownFolder":
      return `Runbooks could not open ${failure.argument}: the folder Runbooks was started in can't be read, so a relative path names nothing. Give the runbook's full path.`
    case "RemoteSourceError":
      return `Runbooks could not open ${failure.url}: ${failure.message}`
    case "RunbookUnreadable":
      return `Runbooks could not open ${failure.path}: ${failure.message}`
    // Main opens as a person, whom the engine refuses nothing; this says so if it ever does.
    case "Forbidden":
      return `Runbooks could not open the runbook: the engine refused ${failure.command} from its caller (${failure.origin}).`
    case "RpcClientError":
      return `Runbooks could not open the runbook: the engine failed: ${failure.message}`
    default: {
      const unhandled: never = failure
      throw new Error(`Unhandled launch failure: ${String(unhandled)}`)
    }
  }
}

/** The line that says the engine failed opening `shown`: a defect, not an answer. */
const defectLine = (shown: string, cause: Cause.Cause<unknown>): string => {
  const defect = Cause.squash(cause)
  const reason = defect instanceof Error ? `${defect.name}: ${defect.message}` : String(defect)
  return `Runbooks could not open ${shown}: the engine failed: ${reason}`
}

/** The services cloning a remote source takes. */
type RemoteServices = VcsCredentials | GitClient | ProcessSpawner | Environment

/** The launches main opens runbooks for, and what it does with them. */
export interface Launches {
  /** The runbook the app's own command line names, if any. */
  readonly first: Launch | undefined
  /** The runbooks later launches name (`waitToOpen`). */
  readonly later: Queue.Dequeue<Launch>
  /** The watch mode each runbook opens in: the one the app's own command line asks for (`watchModeOf`). */
  readonly watch: WatchMode
  /** The folder a remote source is cloned into. */
  readonly clones: string
  /** Main's standard error, one line at a time. */
  readonly log: (line: string) => void
  /** Shows in the window the runbook a later launch opened. */
  readonly show: () => void
}

/** Where File > Open from URL… clones, and has the runbook open. */
export interface OpenFromUrlOptions {
  /** The runbooks waiting to open, which the clone's joins. */
  readonly later: Queue.Enqueue<Launch>
  /** The folder a remote source is cloned into. */
  readonly clones: string
  /** Main's standard error, one line at a time. */
  readonly log: (line: string) => void
}

/**
 * Clones the repository the remote source `source` names into `clones`,
 * then has the runbook it names there open as File > Open Runbook… has a
 * file open: it waits with the later launches (`waitToOpen`), and opens in
 * place of the runbook the window shows. `RemoteSourceError` when the
 * clone or the source fails, and nothing waits to open.
 */
export const openFromUrl = (
  source: string,
  { later, clones, log }: OpenFromUrlOptions,
): Effect.Effect<void, RemoteSourceError, RemoteServices | FileSystem> =>
  Effect.flatMap(resolveRemoteRunbook(source, clones), (runbook) =>
    Effect.sync(() =>
      waitToOpen(later, { argument: runbook, startedIn: undefined, inPlace: true }, log),
    ),
  )

/**
 * Has the runbook file or folder dropped onto the window (`dropped`, as
 * the preload sends it on `DROPPED`, dropped.ts) open as File > Open
 * Runbook… has one chosen open: it waits with the later launches, and
 * opens in place of the runbook the window shows. Only an absolute path
 * opens, as the OS gives a dropped file's; anything else the page could
 * send, a remote source among it, is ignored.
 */
export function openDropped(
  dropped: unknown,
  later: Queue.Enqueue<Launch>,
  log: (line: string) => void,
): void {
  if (typeof dropped !== "string" || !path.isAbsolute(dropped)) return
  waitToOpen(later, { argument: dropped, startedIn: undefined, inPlace: true }, log)
}

/** What serves `OpenFromUrl` in main's engine: `openFromUrl`, with the services it clones with. */
export const remoteRunbooksLayer = (
  options: OpenFromUrlOptions,
): Layer.Layer<RemoteRunbooks, never, RemoteServices | FileSystem> =>
  Layer.effect(
    RemoteRunbooks,
    Effect.map(Effect.context<RemoteServices | FileSystem>(), (services) =>
      RemoteRunbooks.of({
        open: (source) => openFromUrl(source, options).pipe(Effect.provideContext(services)),
      }),
    ),
  )

/** The runbook file `argument` names, a remote source's cloned into `clones`. */
const runbookOf = (argument: string, startedIn: string | undefined, clones: string) =>
  isRemoteSource(argument)
    ? resolveRemoteRunbook(argument, clones)
    : findLaunchRunbook(argument, startedIn)

/**
 * Opens what `launch` asks for, as the person who launched the app, on the
 * engine in context, in the app's watch mode (`Launches.watch`), and
 * succeeds with whether it opened a session that wasn't open. A remote
 * source is cloned into `clones` first. What kept it from opening goes to
 * `log`: a line for the runbook, then one for each error the engine found
 * in it. When the engine fails instead of answering, as a runbook nested
 * deep enough to overflow its stack makes it, that is one line too, and
 * main still serves the page. Nothing to resume is no line: the page shows
 * its welcome screen.
 */
const openLaunch = (
  launch: Launch,
  { clones, log, watch }: Launches,
): Effect.Effect<boolean, never, EngineServed | FileSystem | RemoteServices> => {
  const say = (line: string) => log(redactSecrets(line))
  const { argument, launchedFrom } = launch
  const shown = shownLaunch(launch)
  return Effect.gen(function* () {
    const runbook =
      argument === undefined ? undefined : yield* runbookOf(argument, launch.startedIn, clones)
    const client = yield* makeInProcessClient("person")
    const listed = yield* client.ListSessions()
    const replaced = launch.inPlace === true ? shownSession(listed) : undefined
    const result = yield* client.LaunchRunbook({
      ...(runbook === undefined ? {} : { path: runbook }),
      ...(launchedFrom === undefined ? {} : { launchedFrom }),
      watch,
    })
    if (result._tag === "NothingToResume") return false
    if (result._tag === "Opened") {
      if (replaced !== undefined)
        yield* (
          client
            .CloseSession({ session: replaced.session })
            // Closed meanwhile: nothing is left to close.
            .pipe(Effect.catchTag("UnknownSession", () => Effect.void))
        )
      // One open already is the page's to show as it is.
      return !listed.some(({ session }) => session === result.session.session)
    }
    say(
      `Runbooks could not open ${argument === undefined || isRemoteSource(argument) ? shown : runbook}:`,
    )
    for (const error of result.errors) {
      const { file, span } = error.location
      say(`  ${file}:${span.start.line}:${span.start.column}: ${error.message}`)
    }
    return false
  }).pipe(
    Effect.scoped,
    Effect.catch((failure) =>
      Effect.as(
        Effect.sync(() => say(failureLine(failure))),
        false,
      ),
    ),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        : Effect.as(
            Effect.sync(() => say(defectLine(shown, cause))),
            false,
          ),
    ),
  )
}

/**
 * Opens the runbook the first launch names, if any, then serves the page
 * over `protocol` until interrupted. The page's commands wait in the
 * protocol's queue until that open is done. Meanwhile it opens the runbooks
 * later launches name, one at a time, and shows each that opens.
 */
export const serveLaunch = (
  protocol: RpcServer.Protocol["Service"],
  launches: Launches,
): Effect.Effect<never, never, EngineServed | FileSystem | RemoteServices> =>
  Effect.gen(function* () {
    if (launches.first !== undefined) yield* openLaunch(launches.first, launches)
    yield* Queue.take(launches.later).pipe(
      Effect.flatMap((launch) => openLaunch(launch, launches)),
      Effect.flatMap((opened) => (opened ? Effect.sync(launches.show) : Effect.void)),
      Effect.forever,
      Effect.forkScoped,
    )
    return yield* serveEngineToPage(protocol)
  }).pipe(Effect.scoped)
