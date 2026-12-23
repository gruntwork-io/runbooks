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
  type SessionBusy,
  type SessionId,
  type SessionsUnreadable,
  shownSession,
  tallyProblems,
  type UnknownSession,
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

export const RUNBOOK_FILE = "runbook.mdx"

export const RUNBOOK_EXTENSIONS = ["mdx", "md"] as const

const isRunbookFile = (file: string): boolean =>
  RUNBOOK_EXTENSIONS.some((extension) => path.extname(file).toLowerCase() === `.${extension}`)

export function launchArgument(
  argv: ReadonlyArray<string>,
  defaultApp: boolean,
): string | undefined {
  const positional = argv.slice(1).filter((argument) => !argument.startsWith("-"))
  const first = defaultApp ? 1 : 0
  return positional[positional[first] === "open" ? first + 1 : first]
}

const WATCH_FLAG = "--watch"

const DISABLE_LIVE_FILE_RELOAD_FLAG = "--disable-live-file-reload"

export function watchModeOf(argv: ReadonlyArray<string>): WatchMode {
  const flags = new Set(argv.slice(1))
  if (!flags.has(WATCH_FLAG)) return "notice"
  return flags.has(DISABLE_LIVE_FILE_RELOAD_FLAG) ? "runbook" : "runbookAndFiles"
}

export type LaunchProblem =
  | { readonly _tag: "Missing"; readonly path: string }
  | { readonly _tag: "NoRunbookInFolder"; readonly folder: string }
  | { readonly _tag: "UnknownFolder"; readonly argument: string }
  | { readonly _tag: "Unreadable"; readonly path: string; readonly message: string }
  | { readonly _tag: "NotARunbook"; readonly path: string }

const problemAt =
  (at: string, absent: LaunchProblem) =>
  (error: FileNotFoundError | FileReadError): LaunchProblem =>
    error._tag === "FileNotFoundError"
      ? absent
      : { _tag: "Unreadable", path: at, message: errorMessage(error.cause) }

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

export interface Launch {
  readonly argument?: string
  readonly startedIn: string | undefined
  readonly launchedFrom?: string
  readonly inPlace?: boolean
  readonly dropped?: { readonly files: number }
  readonly remote?: string
  /** A saved session to resume, as Switch Session does, in place of a runbook to open. */
  readonly session?: { readonly id: SessionId; readonly name: string }
}

export interface LaunchContext {
  readonly defaultApp: boolean
  readonly desktop: DesktopFolders
}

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

export function laterLaunch(
  argv: ReadonlyArray<string>,
  workingDirectory: string,
  context: LaunchContext,
): Launch | undefined {
  const folder = path.isAbsolute(workingDirectory) ? workingDirectory : undefined
  const later = launchOf(argv, folder, context)
  return later.argument === undefined && later.launchedFrom === undefined ? undefined : later
}

export const MAX_WAITING_LAUNCHES = 16

export const makeLaterLaunches = (): Effect.Effect<Queue.Queue<Launch>> =>
  Queue.dropping<Launch>(MAX_WAITING_LAUNCHES)

const shownArgument = (argument: string): string =>
  isRemoteSource(argument) ? redactSourceCredentials(argument) : argument

const shownLaunch = ({ argument, launchedFrom, session }: Launch): string => {
  if (session !== undefined) return `the session ${session.name}`
  if (argument !== undefined) return shownArgument(argument)
  return launchedFrom === undefined
    ? "the last session"
    : `the session last launched from ${launchedFrom}`
}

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

type LaunchFailure =
  | LaunchProblem
  | RemoteSourceError
  | RunbookUnreadable
  | UnknownSession
  | SessionBusy
  | SessionsUnreadable
  | Forbidden
  | RpcClientError.RpcClientError

type NotOpened =
  | { readonly _tag: "Failed"; readonly what: string; readonly reason: string }
  | {
      readonly _tag: "Refused"
      readonly what: string
      readonly errors: ReadonlyArray<string>
      readonly count: number
    }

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
    case "UnknownSession":
      return notOpened("the session", "it is no longer saved.")
    case "SessionBusy":
      return notOpened("the session", "it is being opened or closed elsewhere. Try again.")
    case "SessionsUnreadable":
      return notOpened("the session", `the saved sessions can't be read: ${failure.message}`)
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

const defectOf = (shown: string, cause: Cause.Cause<unknown>): NotOpened => {
  const defect = Cause.squash(cause)
  const reason = defect instanceof Error ? `${defect.name}: ${defect.message}` : String(defect)
  return { _tag: "Failed", what: shown, reason: `the engine failed: ${reason}` }
}

const linesOf = (notOpened: NotOpened): ReadonlyArray<string> =>
  notOpened._tag === "Failed"
    ? [`Runbooks could not open ${notOpened.what}: ${notOpened.reason}`]
    : [
        `Runbooks could not open ${notOpened.what}:`,
        ...notOpened.errors.map((error) => `  ${error}`),
      ]

type Outcome =
  | { readonly _tag: "Opened"; readonly runbook: string; readonly shownChanged: boolean }
  | { readonly _tag: "NothingToResume" }
  | NotOpened

export const MAX_NOTICE_ERRORS = 10

export const MAX_NOTICE_LINE = 300

const COUNT = new Intl.NumberFormat("en-US")

const noticeLine = (line: string): string => {
  const marked = markedOneLine(redactSecrets(line))
  if (marked.length <= MAX_NOTICE_LINE) return marked
  const kept = cutText(marked, MAX_NOTICE_LINE)
  return `${kept}… (${COUNT.format(marked.length - kept.length)} characters cut)`
}

const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)

const noticeOf = (launch: Launch, outcome: Outcome): LaunchNotice | undefined => {
  const files = launch.dropped?.files ?? 1
  switch (outcome._tag) {
    case "Failed":
    case "Refused": {
      const more = outcome._tag === "Refused" ? outcome.count - MAX_NOTICE_ERRORS : 0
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

export interface LaunchQuestion {
  readonly type: "info"
  readonly message: string
  readonly detail: string
  readonly buttons: string[]
  readonly defaultId: number
  readonly cancelId: number
  readonly noLink: boolean
}

/** `show` answers the index of the button pressed, or undefined when it showed no box. */
export function oneBoxAtATime(
  show: (box: LaunchNotice | LaunchQuestion) => Promise<number | undefined>,
  notShown: (error: unknown) => void,
): {
  readonly tell: (notice: LaunchNotice) => void
  readonly ask: (question: LaunchQuestion) => Promise<number | undefined>
} {
  let up = false
  let missed = 0
  const waiting: Array<() => void> = []
  const closed = () => {
    const question = waiting.shift()
    if (question !== undefined) return question()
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
  const tell = (notice: LaunchNotice) => {
    if (up) {
      if (notice.type === "error") missed += 1
      return
    }
    up = true
    show(notice).then(closed, (error: unknown) => {
      notShown(error)
      closed()
    })
  }
  const ask = (question: LaunchQuestion) =>
    new Promise<number | undefined>((resolve, reject) => {
      const put = () => {
        up = true
        show(question).then(
          (answer) => {
            resolve(answer)
            closed()
          },
          (error: unknown) => {
            reject(error)
            closed()
          },
        )
      }
      if (up) waiting.push(put)
      else put()
    })
  return { tell, ask }
}

type RemoteServices = VcsCredentials | GitClient | ProcessSpawner | Environment

export interface Launches {
  readonly takeFirst: () => Launch | undefined
  readonly later: Queue.Dequeue<Launch>
  readonly watch: WatchMode
  readonly clones: string
  readonly log: (line: string) => void
  readonly show: () => void
  readonly tell: (notice: LaunchNotice) => void
  readonly keepFirst: (notice: LaunchNotice) => void
}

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

export interface OpenFromUrlOptions {
  readonly later: Queue.Enqueue<Launch>
  readonly clones: string
  readonly log: (line: string) => void
}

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

const isDropped = (dropped: unknown): dropped is Dropped =>
  typeof dropped === "object" &&
  dropped !== null &&
  "path" in dropped &&
  typeof dropped.path === "string" &&
  "files" in dropped &&
  typeof dropped.files === "number" &&
  Number.isInteger(dropped.files) &&
  dropped.files >= 1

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

const runbookOf = (argument: string, startedIn: string | undefined, clones: string) =>
  isRemoteSource(argument)
    ? resolveRemoteRunbook(argument, clones)
    : findLaunchRunbook(argument, startedIn)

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
    const remote =
      launch.remote ??
      (argument !== undefined && isRemoteSource(argument)
        ? redactSourceCredentials(argument)
        : undefined)
    const result =
      launch.session === undefined
        ? yield* client.LaunchRunbook({
            ...(runbook === undefined ? {} : { path: runbook }),
            ...(runbook !== undefined && remote !== undefined ? { remote } : {}),
            ...(launchedFrom === undefined ? {} : { launchedFrom }),
            watch,
          })
        : yield* client.ResumeSession({
            session: launch.session.id,
            ...(replaced === undefined ? {} : { replacing: replaced.session }),
          })
    if (result._tag === "NothingToResume") return result
    if (result._tag === "SessionOpen")
      return say({
        _tag: "Failed",
        what: shown,
        reason: "an agent has it open, so it can't be opened here.",
      })
    if (result._tag === "Opened") {
      if (replaced !== undefined && replaced.session !== result.session.session)
        yield* client
          .CloseSession({ session: replaced.session })
          .pipe(Effect.catchTag("UnknownSession", () => Effect.void))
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
      count: tallyProblems(result.errors).errors,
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
