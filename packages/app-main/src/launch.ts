/**
 * The runbook a launch of the app names, and opening it for the person who
 * launched it.
 *
 * - The command line's first argument that is not a switch names it, but
 *   for a first `open`, the command the installed `runbooks` passes on
 *   (`runbooks open ./rb`): a folder named `open` is written `./open`. An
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
 *   token (`redactSecrets`). Main keeps it for the window too
 *   (`Launches.keepFirst`), which takes it once (`TakeLaunchNotice`) and
 *   says it over the welcome screen, as the page finds no session.
 * - A later launch on the same user data folder hands its runbook to this
 *   app, which opens them one at a time once the first is open. Each that
 *   changes the session the window shows is shown (`Launches.show`): main
 *   reloads the page, and the page shows the session the engine lists last.
 *   One that doesn't open leaves the page as it is: its line goes to this
 *   app's standard error, and main tells the window why (`Launches.tell`).
 *   File > Open Runbook…, Open from URL… and a drop open later launches too.
 * - A launch that names a runbook shows the session it is open in, as
 *   today's app did (electron/main/ipc/runbook.ts `sameRunbook`, and
 *   src/domain/session/persistence.ts `findSaved`): the engine answers the
 *   session a person has open of it, one that no run or mark finished and that
 *   holds the file as it is on disk now, with that session as it is, and
 *   lists it last. A remote source's is the one open on a clone of the
 *   same source, whichever clone, that holds the new clone's file. A
 *   runbook with none, as one edited since it opened or written over by
 *   another file, opens a session of it, resumed or new, which reads the
 *   file as it is. A launch that names none resumes one only from a folder,
 *   and shows it only if it was not open: one open already answers as it
 *   is, and stays where it is listed.
 * - A file the OS asks the app to open (macOS's `open-file`: a double-click in
 *   Finder, Open With, a drop on the Dock icon) is a launch too
 *   (`makeFileLaunches`), from no folder. Windows and Linux put the path on
 *   the command line instead.
 * - File > Open from URL… (`OpenFromUrl`, which main serves as
 *   `RemoteRunbooks`: `remoteRunbooksLayer`) clones the source the window
 *   sends, answers the window with why it couldn't, and opens the runbook
 *   the clone holds as File > Open Runbook… opens a file: one launch more,
 *   in place of the shown runbook (`openFromUrl`).
 * - A file or folder dropped onto the window is one launch more too
 *   (`openDropped`), but a file opens only if its name is a runbook's
 *   (`RUNBOOK_EXTENSIONS`). File > Open Runbook…'s dialog shows those
 *   unless the person chooses All Files, and refuses no file by its name.
 *   Of several dropped together the first opens, and the window is told so.
 */
import path from "node:path"
import { Cause, Effect, Layer, Queue, Ref } from "effect"
import type { RpcClientError, RpcServer } from "effect/rpc"
import { cutText } from "@runbooks/core/cut-text"
import { redactSecrets } from "@runbooks/core/domain/vcs/redact"
import type { FileNotFoundError, FileReadError, RemoteSourceError } from "@runbooks/core/errors"
import { errorMessage } from "@runbooks/core/errors/message"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import {
  type EngineServed,
  type Forbidden,
  type LaunchNotice,
  markedOneLine,
  type RunbookUnreadable,
  shownSession,
  type WatchMode,
} from "@runbooks/core/protocol"
import type { FirstLaunch } from "@runbooks/core/domain/system/firstLaunch"
import { RemoteRunbooks } from "@runbooks/core/domain/system/remoteRunbooks"
import { isRemoteSource, redactSourceCredentials } from "@runbooks/core/remote-source"
import type { Environment } from "@runbooks/core/services/Environment"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import type { GitClient } from "@runbooks/core/services/GitClient"
import type { ProcessSpawner } from "@runbooks/core/services/ProcessSpawner"
import type { VcsCredentials } from "@runbooks/core/services/VcsCredentials"
import { DROPPED, type Dropped } from "./dropped.ts"
import { isAppPage, serveEngineToPage, type WindowContents } from "./ipcServer.ts"
import { resolveRemoteRunbook } from "./remoteRunbook.ts"
import { type DesktopFolders, launchFolder } from "./sessions/launchFolder.ts"

/** The file a folder given on the command line names. */
export const RUNBOOK_FILE = "runbook.mdx"

/** The extensions of a runbook file: what File > Open Runbook…'s dialog shows first, and what a drop opens. */
export const RUNBOOK_EXTENSIONS = ["mdx", "md"] as const

/** Whether `file`'s name is a runbook file's, by its extension in any case. */
const isRunbookFile = (file: string): boolean =>
  RUNBOOK_EXTENSIONS.some((extension) => path.extname(file).toLowerCase() === `.${extension}`)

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
  const first = defaultApp ? 1 : 0
  return positional[positional[first] === "open" ? first + 1 : first]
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
  /** A dropped file whose name is not a runbook file's (`RUNBOOK_EXTENSIONS`). */
  | { readonly _tag: "NotARunbook"; readonly path: string }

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
   * Runbook… does: once it opens, the session the window showed
   * before it (`shownSession`) closes, unless the launch answered that
   * session, and an agent's stay open. A later launch opens beside it.
   */
  readonly inPlace?: boolean
  /**
   * Dropped onto the window, the first of `files` files dropped together:
   * a file opens only if its name is a runbook file's
   * (`RUNBOOK_EXTENSIONS`), and the window is told when others were
   * dropped with it.
   */
  readonly dropped?: { readonly files: number }
  /**
   * `argument` is a clone File > Open from URL… made of this remote source,
   * which opens as remote (`LaunchRunbook`'s `remote`), as a launch that
   * names a remote source does. It is the source through
   * `redactSourceCredentials`: an http(s) URL and a scheme-less
   * `user:password@host` lose their whole userinfo, an ssh:// URL keeps its
   * user and loses its password, an scp-style `git@host:` address keeps its
   * user, an `sshkey` parameter loses its value, and a `token` parameter and
   * a `#fragment` stay.
   */
  readonly remote?: string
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

/**
 * The app's first launch, and the files the OS asks it to open: macOS's
 * `open-file`, which a cold start gets before the app is ready, and a
 * running app any time. A file is a launch as a path on the command line
 * is, from no folder: only an absolute path opens, as a drop's does.
 *
 * - `takeFirst` gives the first launch, which `serveLaunch` opens before
 *   anything else. Until it is taken, a file opens in place of a first
 *   launch that names no runbook, which would resume a session or show
 *   the welcome screen: a double-click starts the app on its runbook.
 * - Any other file waits with the later launches (`waitToOpen`), and opens
 *   as a path on a second launch's command line does, beside the runbook
 *   the window shows.
 */
export function makeFileLaunches(
  first: Launch,
  later: Queue.Enqueue<Launch>,
  log: (line: string) => void,
): {
  readonly takeFirst: () => Launch
  readonly openFile: (file: string) => void
} {
  let firstLaunch = first
  let taken = false
  return {
    takeFirst: () => {
      taken = true
      return firstLaunch
    },
    openFile: (file) => {
      if (!path.isAbsolute(file)) return
      const launch: Launch = { argument: file, startedIn: undefined }
      if (!taken && firstLaunch.argument === undefined) firstLaunch = launch
      else waitToOpen(later, launch, log)
    },
  }
}

/** Why the launch's runbook did not open. */
type LaunchFailure =
  | LaunchProblem
  | RemoteSourceError
  | RunbookUnreadable
  | Forbidden
  | RpcClientError.RpcClientError

/**
 * Why a launch's runbook did not open: `Failed`, for a reason, or
 * `Refused`, for the errors the engine found in it, each with its place.
 */
type NotOpened =
  | { readonly _tag: "Failed"; readonly what: string; readonly reason: string }
  | { readonly _tag: "Refused"; readonly what: string; readonly errors: ReadonlyArray<string> }

/** What `failure` kept from opening, and why. */
const failureOf = (failure: LaunchFailure): NotOpened => {
  const notOpened = (what: string, reason: string): NotOpened => ({
    _tag: "Failed",
    what,
    reason,
  })
  switch (failure._tag) {
    case "Missing":
      return notOpened(failure.path, "there is no file or folder there.")
    case "NoRunbookInFolder":
      return notOpened(failure.folder, `the folder has no ${RUNBOOK_FILE}.`)
    case "Unreadable":
      return notOpened(failure.path, `it can't be read: ${failure.message}`)
    case "NotARunbook":
      return notOpened(
        failure.path,
        `it isn't a runbook. Drop a ${RUNBOOK_EXTENSIONS.map((extension) => `.${extension}`).join(" or ")} file, or a folder that holds ${RUNBOOK_FILE}.`,
      )
    case "UnknownFolder":
      return notOpened(
        failure.argument,
        "the folder Runbooks was started in can't be read, so a relative path names nothing. Give the runbook's full path.",
      )
    case "RemoteSourceError":
      return notOpened(failure.url, failure.message)
    case "RunbookUnreadable":
      return notOpened(failure.path, failure.message)
    // Main opens as a person, whom the engine refuses nothing; this says so if it ever does.
    case "Forbidden":
      return notOpened(
        "the runbook",
        `the engine refused ${failure.command} from its caller (${failure.origin}).`,
      )
    case "RpcClientError":
      return notOpened("the runbook", `the engine failed: ${failure.message}`)
    default: {
      const unhandled: never = failure
      throw new Error(`Unhandled launch failure: ${String(unhandled)}`)
    }
  }
}

/** That the engine failed opening `shown`: a defect, not an answer. */
const defectOf = (shown: string, cause: Cause.Cause<unknown>): NotOpened => {
  const defect = Cause.squash(cause)
  const reason = defect instanceof Error ? `${defect.name}: ${defect.message}` : String(defect)
  return { _tag: "Failed", what: shown, reason: `the engine failed: ${reason}` }
}

/** The lines main logs of `notOpened`: one with its reason, or one for the runbook and one for each of its errors. */
const linesOf = (notOpened: NotOpened): ReadonlyArray<string> =>
  notOpened._tag === "Failed"
    ? [`Runbooks could not open ${notOpened.what}: ${notOpened.reason}`]
    : [
        `Runbooks could not open ${notOpened.what}:`,
        ...notOpened.errors.map((error) => `  ${error}`),
      ]

/**
 * What a launch came to: it opened or answered a session (`shownChanged`:
 * the session the window shows is another now), there was nothing to
 * resume, or it didn't open.
 */
type Outcome =
  | { readonly _tag: "Opened"; readonly runbook: string; readonly shownChanged: boolean }
  | { readonly _tag: "NothingToResume" }
  | NotOpened

/**
 * At most this many of the errors that refused a runbook go in a notice
 * (`LaunchNotice`), the rest counted. The log has them all.
 */
export const MAX_NOTICE_ERRORS = 10

/**
 * At most this many characters of a line go in a notice: its path, and
 * each line of its detail. The rest is cut, and counted. The log has the
 * line whole.
 */
export const MAX_NOTICE_LINE = 300

const COUNT = new Intl.NumberFormat("en-US")

/**
 * `line` as a notice says it: without a secret (`redactSecrets`), each
 * invisible character, tab and line break marked (`markedOneLine`), so
 * none reorders what the person reads or passes for a space, then cut to
 * its first `MAX_NOTICE_LINE` characters and how many were cut. It is
 * redacted first: before it is cut, so a cut can't leave a secret's
 * start, and before it is marked, as a tab's mark after an Authorization
 * header's colon would pass for its credentials and leave the value.
 */
const noticeLine = (line: string): string => {
  const marked = markedOneLine(redactSecrets(line))
  if (marked.length <= MAX_NOTICE_LINE) return marked
  const kept = cutText(marked, MAX_NOTICE_LINE)
  return `${kept}… (${COUNT.format(marked.length - kept.length)} characters cut)`
}

/** `text` with its first letter a capital, as a sentence of its own starts. */
const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)

/**
 * What main tells the window of `launch`, which came to `outcome`
 * (`LaunchNotice`), as a box's `type`, `message` and `detail`: nothing for
 * one that opened alone.
 */
const noticeOf = (launch: Launch, outcome: Outcome): LaunchNotice | undefined => {
  const files = launch.dropped?.files ?? 1
  switch (outcome._tag) {
    case "Failed":
    case "Refused": {
      const more = outcome._tag === "Refused" ? outcome.errors.length - MAX_NOTICE_ERRORS : 0
      return {
        type: "error",
        message: `Runbooks could not open ${noticeLine(outcome.what)}`,
        detail: [
          ...(outcome._tag === "Failed"
            ? [sentence(outcome.reason)]
            : outcome.errors.slice(0, MAX_NOTICE_ERRORS)
          ).map(noticeLine),
          ...(more > 0 ? [`…and ${more} more.`] : []),
          ...(files > 1
            ? [
                `Runbooks opens one runbook at a time, so it tried only the first of the ${files} files dropped.`,
              ]
            : []),
        ].join("\n"),
      }
    }
    case "Opened":
      return files > 1
        ? {
            type: "info",
            message: `${files} files dropped; opened the first`,
            detail: `Runbooks opens one runbook at a time. It opened ${noticeLine(outcome.runbook)}.`,
          }
        : undefined
    case "NothingToResume":
      return undefined
    default: {
      const unhandled: never = outcome
      throw new Error(`Unhandled launch outcome: ${String(unhandled)}`)
    }
  }
}

/**
 * `show` for `Launches.tell`, one box at a time, `show` ending once its box
 * closes: a notice that comes while a box is up isn't shown. A failure is
 * counted, and once the box closes one box says how many came meanwhile;
 * that a drop opened its first file is left out, as the window shows the
 * runbook. A box `show` could not show frees the window as a closed one
 * does: `show` says why itself.
 */
export function oneBoxAtATime(
  show: (notice: LaunchNotice) => Promise<unknown>,
): (notice: LaunchNotice) => void {
  let up = false
  let missed = 0
  const tell = (notice: LaunchNotice) => {
    if (up) {
      if (notice.type === "error") missed += 1
      return
    }
    up = true
    const closed = () => {
      up = false
      if (missed === 0) return
      const count = missed
      missed = 0
      tell({
        type: "error",
        message: `${count} more ${count === 1 ? "runbook" : "runbooks"} could not open`,
        detail: "They came while the last box was up. Runbooks shows one box at a time.",
      })
    }
    show(notice).then(closed, closed)
  }
  return tell
}

/** The services cloning a remote source takes. */
type RemoteServices = VcsCredentials | GitClient | ProcessSpawner | Environment

/** The launches main opens runbooks for, and what it does with them. */
export interface Launches {
  /**
   * Takes the app's own launch: the runbook its command line names or a
   * file the OS gave first (`makeFileLaunches`), if any. `serveLaunch`
   * calls it once, as it starts.
   */
  readonly takeFirst: () => Launch | undefined
  /** The runbooks later launches name (`waitToOpen`). */
  readonly later: Queue.Dequeue<Launch>
  /** The watch mode each runbook opens in: the one the app's own command line asks for (`watchModeOf`). */
  readonly watch: WatchMode
  /** The folder a remote source is cloned into. */
  readonly clones: string
  /** Main's standard error, one line at a time. */
  readonly log: (line: string) => void
  /** Shows in the window the session a later launch opened or answered, once it is another than the window shows. */
  readonly show: () => void
  /** Tells the window why a later launch did not open, or that it was the first of several files dropped (`LaunchNotice`). */
  readonly tell: (notice: LaunchNotice) => void
  /** Keeps why the first launch did not open, for the window to take (`firstLaunchNotice`). */
  readonly keepFirst: (notice: LaunchNotice) => void
}

/**
 * Why the app's own launch did not open, kept for the window: `keep`, for
 * `Launches.keepFirst`, and `service`, which main gives its engine as
 * `FirstLaunch`, for `TakeLaunchNotice`. The first ask takes it; each
 * after gets `null`.
 */
export function firstLaunchNotice(): {
  readonly keep: (notice: LaunchNotice) => void
  readonly service: FirstLaunch["Service"]
} {
  const kept = Effect.runSync(Ref.make<LaunchNotice | null>(null))
  return {
    keep: (notice) => Effect.runSync(Ref.set(kept, notice)),
    service: { takeNotice: Ref.getAndSet(kept, null) },
  }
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
      waitToOpen(
        later,
        {
          argument: runbook,
          startedIn: undefined,
          inPlace: true,
          remote: redactSourceCredentials(source),
        },
        log,
      ),
    ),
  )

/** Whether `dropped` is a drop as the preload sends one (`Dropped`). */
const isDropped = (dropped: unknown): dropped is Dropped =>
  typeof dropped === "object" &&
  dropped !== null &&
  "path" in dropped &&
  typeof dropped.path === "string" &&
  "files" in dropped &&
  typeof dropped.files === "number" &&
  Number.isInteger(dropped.files) &&
  dropped.files >= 1

/**
 * Has the runbook file or folder dropped onto the window (`dropped`, as
 * the preload sends it on `DROPPED`, dropped.ts) open as File > Open
 * Runbook… has one chosen open: it waits with the later launches, and
 * opens in place of the runbook the window shows (`Launch.dropped`). Only
 * a drop of an absolute path and a count of files opens, as the preload
 * sends one; anything else the page could send, a remote source among it,
 * is ignored.
 */
export function openDropped(
  dropped: unknown,
  later: Queue.Enqueue<Launch>,
  log: (line: string) => void,
): void {
  if (!isDropped(dropped) || !path.isAbsolute(dropped.path)) return
  waitToOpen(
    later,
    {
      argument: dropped.path,
      startedIn: undefined,
      inPlace: true,
      dropped: { files: dropped.files },
    },
    log,
  )
}

/**
 * Opens each drop the app's page sends on `DROPPED` (`openDropped`). One
 * any other frame, page or sender sends (`isAppPage`) opens nothing: a
 * page the window navigated to, or an iframe in a runbook, could otherwise
 * name any path on the disk to open.
 */
export function followDropped(
  contents: WindowContents,
  page: URL,
  later: Queue.Enqueue<Launch>,
  log: (line: string) => void,
): void {
  contents.ipc.on(DROPPED, (event, dropped) => {
    if (isAppPage(event, contents, page)) openDropped(dropped, later, log)
  })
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
 * succeeds with what it came to (`Outcome`). A remote source is cloned
 * into `clones` first, and a dropped file that isn't a runbook by its name
 * is refused. What kept it from opening goes to `log`: a line for the
 * runbook, then one for each error the engine found in it. When the engine
 * fails instead of answering, as a runbook nested deep enough to overflow
 * its stack makes it, that is one line too, and main still serves the
 * page. Nothing to resume is no line: the page shows its welcome screen.
 */
const openLaunch = (
  launch: Launch,
  { clones, log, watch }: Launches,
): Effect.Effect<Outcome, never, EngineServed | FileSystem | RemoteServices> => {
  const say = (notOpened: NotOpened) => {
    for (const line of linesOf(notOpened)) log(redactSecrets(line))
    return notOpened
  }
  const { argument, launchedFrom } = launch
  const shown = shownLaunch(launch)
  return Effect.gen(function* () {
    const runbook =
      argument === undefined ? undefined : yield* runbookOf(argument, launch.startedIn, clones)
    if (launch.dropped !== undefined && runbook !== undefined && !isRunbookFile(runbook))
      return yield* Effect.fail<LaunchProblem>({ _tag: "NotARunbook", path: runbook })
    const client = yield* makeInProcessClient("person")
    const shownBefore = shownSession(yield* client.ListSessions())
    const replaced = launch.inPlace === true ? shownBefore : undefined
    // A clone Open from URL… made, or one this launch made of the source it names.
    const remote =
      launch.remote ??
      (argument !== undefined && isRemoteSource(argument)
        ? redactSourceCredentials(argument)
        : undefined)
    const result = yield* client.LaunchRunbook({
      ...(runbook === undefined ? {} : { path: runbook }),
      ...(runbook !== undefined && remote !== undefined ? { remote } : {}),
      ...(launchedFrom === undefined ? {} : { launchedFrom }),
      watch,
    })
    if (result._tag === "NothingToResume") return result
    if (result._tag === "Opened") {
      // The engine answers the session the shown runbook is open in with that session: it stays.
      if (replaced !== undefined && replaced.session !== result.session.session)
        yield* (
          client
            .CloseSession({ session: replaced.session })
            // Closed meanwhile: nothing is left to close.
            .pipe(Effect.catchTag("UnknownSession", () => Effect.void))
        )
      const shownAfter = shownSession(yield* client.ListSessions())
      return {
        _tag: "Opened",
        runbook: result.session.path,
        shownChanged: shownAfter?.session !== shownBefore?.session,
      } satisfies Outcome
    }
    return say({
      _tag: "Refused",
      what: argument === undefined || isRemoteSource(argument) ? shown : (runbook ?? shown),
      errors: result.errors.map(
        ({ location: { file, span }, message }) =>
          `${file}:${span.start.line}:${span.start.column}: ${message}`,
      ),
    })
  }).pipe(
    Effect.scoped,
    Effect.catch((failure) => Effect.sync((): Outcome => say(failureOf(failure)))),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        : Effect.sync((): Outcome => say(defectOf(shown, cause))),
    ),
  )
}

/**
 * Opens the runbook the first launch names, if any, and keeps why it did
 * not open for the window (`Launches.keepFirst`), then serves the page
 * over `protocol` until interrupted. The page's commands wait in the
 * protocol's queue until that open is done. Meanwhile it opens the runbooks
 * later launches name, one at a time, shows each that opens, and tells the
 * window why one did not, or that it opened the first of several files
 * dropped (`Launches.tell`).
 */
export const serveLaunch = (
  protocol: RpcServer.Protocol["Service"],
  launches: Launches,
): Effect.Effect<never, never, EngineServed | FileSystem | RemoteServices> =>
  Effect.gen(function* () {
    const first = launches.takeFirst()
    if (first !== undefined) {
      const notice = noticeOf(first, yield* openLaunch(first, launches))
      if (notice !== undefined) launches.keepFirst(notice)
    }
    yield* Queue.take(launches.later).pipe(
      Effect.flatMap((launch) =>
        Effect.flatMap(openLaunch(launch, launches), (outcome) =>
          Effect.sync(() => {
            if (outcome._tag === "Opened" && outcome.shownChanged) launches.show()
            const notice = noticeOf(launch, outcome)
            if (notice !== undefined) launches.tell(notice)
          }),
        ),
      ),
      Effect.forever,
      Effect.forkScoped,
    )
    return yield* serveEngineToPage(protocol)
  }).pipe(Effect.scoped)
