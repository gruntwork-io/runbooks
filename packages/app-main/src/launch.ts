import path from "node:path"
import { Cause, Deferred, Effect, Layer, Option, Predicate, Queue } from "effect"
import type { RpcClientError, RpcServer } from "effect/rpc"
import { cutText } from "@runbooks/core/cut-text"
import type { ConfigError } from "@runbooks/core/document/configError"
import { cleanedError } from "@runbooks/core/document/foundErrors"
import { isRunbookFile, NOT_A_RUNBOOK, RUNBOOK_FILE } from "@runbooks/core/document/runbookFile"
import { redactSecrets } from "@runbooks/core/domain/vcs/redact"
import type { FileNotFoundError, FileReadError, RemoteSourceError } from "@runbooks/core/errors"
import { errorMessage } from "@runbooks/core/errors/message"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import {
  eachOnce,
  type EngineClient,
  type EngineServed,
  type Forbidden,
  isNotARunbook,
  markedOneLine,
  type NotOpenedReason,
  runbookNameOf,
  type RunbookUnreadable,
  type SessionBusy,
  type SessionId,
  type SessionsUnreadable,
  shownSession,
  tallyProblems,
  type UnknownSession,
  unreadableReason,
  type WatchMode,
} from "@runbooks/core/protocol"
import { RemoteRunbooks } from "@runbooks/core/domain/system/remoteRunbooks"
import {
  isRemoteSource,
  redactSourceCredentials,
  sourceHasUnencodedPassword,
} from "@runbooks/core/remote-source"
import type { Environment } from "@runbooks/core/services/Environment"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import type { GitClient } from "@runbooks/core/services/GitClient"
import type { ProcessSpawner } from "@runbooks/core/services/ProcessSpawner"
import { DROPPED, type Dropped } from "./dropped.ts"
import { isAppPage, serveEngineToPage, type WindowContents } from "./ipcServer.ts"
import type { LaunchNotices, NotOpenedNotice } from "./launchNotices.ts"
import { resolveRemoteRunbook } from "./remoteRunbook.ts"
import { type DesktopFolders, launchFolder } from "./sessions/launchFolder.ts"
import type { ScriptsClient } from "./system/stopQuestion.ts"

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
  /** A URL as it was given, which can hold a secret, where `argument` is its download. */
  readonly source?: string
  /** Set on a launch that Try again runs once more, and done once the dialog it was in is closed. */
  readonly retryOf?: Deferred.Deferred<void>
  /** A saved session to resume, as Switch Session does, in place of a runbook to open. */
  readonly session?: { readonly id: SessionId; readonly name: string; readonly path: string }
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

const shownArgument = (argument: string): string => {
  if (!isRemoteSource(argument)) return argument
  return sourceHasUnencodedPassword(argument)
    ? "this web address"
    : redactSourceCredentials(argument)
}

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
): boolean {
  if (Queue.offerUnsafe(later, launch)) return true
  log(
    redactSecrets(
      `Runbooks could not open ${shownLaunch(launch)}: ${MAX_WAITING_LAUNCHES} launches already wait to open. Launch it again once they have.`,
    ),
  )
  return false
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
  | {
      readonly _tag: "Failed"
      readonly what: string
      readonly reason: string
      readonly why: Exclude<NotOpenedReason, { readonly _tag: "Invalid" }>
      readonly at?: string
    }
  | {
      readonly _tag: "Refused"
      readonly what: string
      readonly errors: readonly [ConfigError, ...ConfigError[]]
      readonly count: number
      readonly at?: string
    }

const failed = (
  what: string,
  reason: string,
  why: Extract<NotOpened, { readonly _tag: "Failed" }>["why"],
  at?: string,
): NotOpened => ({ _tag: "Failed", what, reason, why, ...(at === undefined ? {} : { at }) })

const engineFailed = (what: string, message: string): NotOpened =>
  failed(what, `the engine failed: ${message}`, { _tag: "Failed", message })

const failureOf = (failure: LaunchFailure, shown: string): NotOpened => {
  switch (failure._tag) {
    case "Missing":
      return failed(
        failure.path,
        "there is no file or folder there.",
        { _tag: "Missing" },
        failure.path,
      )
    case "NoRunbookInFolder":
      return failed(
        failure.folder,
        `the folder has no ${RUNBOOK_FILE}.`,
        { _tag: "NoRunbookInFolder" },
        failure.folder,
      )
    case "Unreadable":
      return failed(
        failure.path,
        `it can't be read: ${failure.message}`,
        { _tag: "Unreadable", message: failure.message },
        failure.path,
      )
    case "NotARunbook":
      return failed(failure.path, NOT_A_RUNBOOK, { _tag: "NotARunbook" }, failure.path)
    case "UnknownFolder":
      return failed(
        failure.argument,
        "the folder Runbooks was started in can't be read, so a relative path names nothing. Give the runbook's full path.",
        { _tag: "UnknownFolder" },
        failure.argument,
      )
    case "RemoteSourceError":
      return failed(shown, failure.message, { _tag: "Remote", message: failure.message })
    case "RunbookUnreadable":
      return failed(failure.path, failure.message, unreadableReason(failure), failure.path)
    case "UnknownSession":
      return failed("the session", "it is no longer saved.", { _tag: "NotSaved" })
    case "SessionBusy":
      return failed("the session", "it is still opening or closing. Try again in a moment.", {
        _tag: "Busy",
      })
    case "SessionsUnreadable":
      return failed("the session", `the saved sessions can't be read: ${failure.message}`, {
        _tag: "SessionsUnreadable",
        message: failure.message,
      })
    case "Forbidden": {
      const message = `the engine refused ${failure.command} from its caller (${failure.origin}).`
      return failed("the runbook", message, { _tag: "Failed", message })
    }
    case "RpcClientError":
      return engineFailed("the runbook", failure.message)
    default: {
      const unhandled: never = failure
      throw new Error(`Unhandled launch failure: ${String(unhandled)}`)
    }
  }
}

const defectOf = (shown: string, cause: Cause.Cause<unknown>): NotOpened => {
  const defect = Cause.squash(cause)
  const message = defect instanceof Error ? `${defect.name}: ${defect.message}` : String(defect)
  return engineFailed(shown, message)
}

const errorLine = ({ location: { file, span }, message }: ConfigError): string =>
  `${file}:${span.start.line}:${span.start.column}: ${message}`

const linesOf = (notOpened: NotOpened): ReadonlyArray<string> =>
  notOpened._tag === "Failed"
    ? [`Runbooks could not open ${notOpened.what}: ${notOpened.reason}`]
    : [
        `Runbooks could not open ${notOpened.what}:`,
        ...notOpened.errors.map((error) => `  ${errorLine(error)}`),
      ]

const lastPart = (url: string): string => {
  const [address = ""] = url.split(/[?#]/)
  return address.replace(/\/+$/, "").split("/").at(-1) ?? ""
}

const NO_RETRY: ReadonlySet<NotOpenedReason["_tag"]> = new Set([
  "NotARunbook",
  "UnknownFolder",
  "AgentHasIt",
  "NotSaved",
])

/** What the window is told of a launch that opened nothing, with every secret taken out. */
const partsOf = (launch: Launch, notOpened: NotOpened): NotOpenedNotice => {
  const { argument, session } = launch
  const given =
    launch.source ?? (argument !== undefined && isRemoteSource(argument) ? argument : undefined)
  const url = launch.remote ?? (given === undefined ? undefined : redactSourceCredentials(given))
  const clean = (text: string): string =>
    redactSecrets(
      given === undefined ? text : text.replaceAll(given, () => redactSourceCredentials(given)),
    )
  const rows = (errors: readonly [ConfigError, ...ConfigError[]]) => {
    const [first, ...others] = eachOnce(errors)
    return [
      cleanedError(first, clean),
      ...others.map((error) => cleanedError(error, clean)),
    ] as const
  }
  const reason: NotOpenedReason =
    notOpened._tag === "Refused"
      ? { _tag: "Invalid", errors: rows(notOpened.errors), count: notOpened.count }
      : "message" in notOpened.why
        ? { ...notOpened.why, message: clean(notOpened.why.message) }
        : notOpened.why
  const gone = reason._tag === "NotSaved"
  const file =
    notOpened._tag === "Refused"
      ? (notOpened.at ?? session?.path ?? notOpened.errors[0].location.file)
      : undefined
  const at = gone ? undefined : (notOpened.at ?? session?.path ?? file ?? argument)
  const hostUnclear = given !== undefined && sourceHasUnencodedPassword(given)
  const from = hostUnclear ? undefined : (url ?? at)
  const shownFrom = from === undefined ? undefined : clean(from)
  const name =
    shownFrom === undefined || gone
      ? undefined
      : (url === undefined ? runbookNameOf(shownFrom) : lastPart(shownFrom)) || shownFrom
  const files = launch.dropped?.files ?? 1
  return {
    _tag: "NotOpened",
    ...(name === undefined ? {} : { name }),
    ...(shownFrom === undefined || gone ? {} : { from: shownFrom }),
    ...(file === undefined ? {} : { runbook: clean(file) }),
    ...(url === undefined ? {} : { remote: true }),
    reason,
    ...(files > 1 ? { dropped: files } : {}),
    retry: NO_RETRY.has(reason._tag) ? "none" : "offered",
  }
}

type Outcome =
  | { readonly _tag: "Opened"; readonly runbook: string; readonly shownChanged: boolean }
  | { readonly _tag: "NothingToResume" }
  | { readonly _tag: "Stopped" }
  | { readonly _tag: "Kept" }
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

const boxOf = (launch: Launch, outcome: NotOpened): LaunchBox => {
  const files = launch.dropped?.files ?? 1
  const more = outcome._tag === "Refused" ? outcome.count - MAX_NOTICE_ERRORS : 0
  return {
    type: "error",
    message: `Runbooks could not open ${noticeLine(outcome.what)}`,
    detail: [
      ...(outcome._tag === "Failed"
        ? [sentence(outcome.reason)]
        : outcome.errors.slice(0, MAX_NOTICE_ERRORS).map(errorLine)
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

/** What a system message box says, which is used only when the window's page can't load. */
const openedBox = (launch: Launch, runbook: string): LaunchBox | undefined => {
  const files = launch.dropped?.files ?? 1
  return files > 1
    ? {
        type: "info",
        message: `${files} files dropped; opened the first`,
        detail: `Runbooks opens one runbook at a time. It opened ${noticeLine(runbook)}.`,
      }
    : undefined
}

export interface LaunchBox {
  readonly type: "error" | "info"
  readonly message: string
  readonly detail: string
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
  show: (box: LaunchBox | LaunchQuestion) => Promise<number | undefined>,
  notShown: (error: unknown) => void,
): {
  readonly tell: (notice: LaunchBox) => void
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
  const tell = (notice: LaunchBox) => {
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

type RemoteServices = GitClient | ProcessSpawner | Environment

export interface Launches {
  readonly takeFirst: () => Launch | undefined
  readonly later: Queue.Dequeue<Launch>
  readonly watch: WatchMode
  readonly clones: string
  readonly log: (line: string) => void
  readonly show: () => void
  readonly notices: LaunchNotices
  readonly mayReplace: (client: ScriptsClient, session: SessionId) => Effect.Effect<boolean>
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
    Effect.sync(() => {
      waitToOpen(
        later,
        {
          argument: runbook,
          startedIn: undefined,
          inPlace: true,
          remote: redactSourceCredentials(source),
          source,
        },
        log,
      )
    }),
  )

export const stopped = ({ retryOf }: Launch): boolean =>
  retryOf !== undefined && Deferred.isDoneUnsafe(retryOf)

const isDropped = (dropped: unknown): dropped is Dropped =>
  Predicate.isObjectOrArray(dropped) &&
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

const runbookOf = (
  argument: string,
  startedIn: string | undefined,
  clones: string,
): Effect.Effect<string, LaunchProblem | RemoteSourceError, FileSystem | RemoteServices> =>
  isRemoteSource(argument)
    ? resolveRemoteRunbook(argument, clones)
    : findLaunchRunbook(argument, startedIn)

const untilStopped = ({ retryOf }: Launch): Effect.Effect<undefined> =>
  retryOf === undefined ? Effect.never : Effect.as(Deferred.await(retryOf), undefined)

const keepsShown = (
  client: ScriptsClient & Pick<EngineClient, "CheckLaunch">,
  mayReplace: Launches["mayReplace"],
  shown: SessionId,
  payload: Parameters<EngineClient["CheckLaunch"]>[0],
) =>
  Effect.gen(function* () {
    const check = yield* Effect.option(client.CheckLaunch(payload))
    if (Option.isNone(check) || check.value._tag !== "WouldOpen") return false
    return check.value.session !== shown && !(yield* mayReplace(client, shown))
  })

const openLaunch = (
  launch: Launch,
  { clones, log, watch, mayReplace }: Launches,
): Effect.Effect<Outcome, never, EngineServed | FileSystem | RemoteServices> => {
  const say = (notOpened: NotOpened) => {
    for (const line of linesOf(notOpened)) log(redactSecrets(line))
    return notOpened
  }
  const { argument, launchedFrom } = launch
  const shown = shownLaunch(launch)
  return Effect.gen(function* () {
    const runbook =
      argument === undefined
        ? undefined
        : yield* Effect.raceFirst(
            Effect.suspend(() => runbookOf(argument, launch.startedIn, clones)),
            untilStopped(launch),
          )
    if (stopped(launch)) return { _tag: "Stopped" } satisfies Outcome
    if (runbook !== undefined && !isRunbookFile(runbook))
      return yield* Effect.fail<LaunchProblem>({ _tag: "NotARunbook", path: runbook })
    const client = yield* makeInProcessClient("person")
    const shownBefore = shownSession(yield* client.ListSessions())
    const replaced = launch.inPlace === true ? shownBefore : undefined
    const remote =
      launch.remote ??
      (argument !== undefined && isRemoteSource(argument)
        ? redactSourceCredentials(argument)
        : undefined)
    const kept =
      replaced !== undefined &&
      launch.session === undefined &&
      runbook !== undefined &&
      (yield* keepsShown(client, mayReplace, replaced.session, {
        path: runbook,
        ...(remote === undefined ? {} : { remote }),
      }))
    if (stopped(launch)) return { _tag: "Stopped" } satisfies Outcome
    if (kept) return { _tag: "Kept" } satisfies Outcome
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
      return say(
        failed(shown, "an agent has it open, so it can't be opened here.", { _tag: "AgentHasIt" }),
      )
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
    if (isNotARunbook(result.errors))
      return yield* Effect.fail<LaunchProblem>({
        _tag: "NotARunbook",
        path: result.errors[0].location.file,
      })
    return say({
      _tag: "Refused",
      what: argument === undefined || isRemoteSource(argument) ? shown : (runbook ?? shown),
      errors: result.errors,
      count: tallyProblems(result.errors).errors,
      ...(runbook === undefined ? {} : { at: runbook }),
    })
  }).pipe(
    Effect.scoped,
    Effect.catch((failure) => Effect.sync((): Outcome => say(failureOf(failure, shown)))),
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
    const { notices } = launches
    const settle = (launch: Launch, outcome: Outcome) => {
      switch (outcome._tag) {
        case "Failed":
        case "Refused":
          return notices.failed(launch, {
            notice: partsOf(launch, outcome),
            box: boxOf(launch, outcome),
          })
        case "Opened":
          return notices.opened(
            launch,
            redactSecrets(outcome.runbook),
            openedBox(launch, outcome.runbook),
          )
        case "Stopped":
          return
        case "Kept":
          return notices.kept(launch)
        case "NothingToResume": {
          if (launch.retryOf === undefined) return
          const nothing = engineFailed(shownLaunch(launch), "there is no session to resume.")
          return notices.failed(launch, {
            notice: partsOf(launch, nothing),
            box: boxOf(launch, nothing),
          })
        }
        default: {
          const unhandled: never = outcome
          throw new Error(`Unhandled launch outcome: ${String(unhandled)}`)
        }
      }
    }
    const window = yield* makeInProcessClient("person")
    yield* Queue.take(notices.changes).pipe(
      Effect.andThen(window.SendWindowCommand({ command: "launchNotice" })),
      Effect.catch((error) =>
        Effect.sync(() =>
          launches.log(
            `Runbooks could not tell the window why a runbook did not open: ${error.message}`,
          ),
        ),
      ),
      Effect.forever,
      Effect.forkScoped,
    )
    const first = launches.takeFirst()
    if (first !== undefined) settle(first, yield* openLaunch(first, launches))
    yield* Queue.take(launches.later).pipe(
      Effect.flatMap((launch) =>
        Effect.flatMap(openLaunch(launch, launches), (outcome) =>
          Effect.sync(() => {
            // The notice is gone before the page that would show it loads again.
            settle(launch, outcome)
            if (outcome._tag === "Opened" && outcome.shownChanged) launches.show()
          }),
        ),
      ),
      Effect.forever,
      Effect.forkScoped,
    )
    return yield* serveEngineToPage(protocol)
  }).pipe(Effect.scoped)
