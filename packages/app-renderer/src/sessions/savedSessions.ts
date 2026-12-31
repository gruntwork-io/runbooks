import { type Duration, Effect } from "effect"
import type {
  EngineClient,
  NotOpenedReason,
  OpenResult,
  Origin,
  ResumeResult,
  RunbookUnreadable,
  SavedSessionSummary,
  SavedSessions,
  ScriptCheck,
  SessionId,
  SessionName,
  SessionsUnreadable,
  SessionSummary,
  ShellPlatform,
} from "@runbooks/core/protocol"
import {
  eachOnce,
  isNotARunbook,
  markedInvisible,
  markedOneLine,
  NOT_A_RUNBOOK,
  runbookNameOf,
  scriptsRunningIn,
  tallyProblems,
  unreadableReason,
} from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "../defect.ts"
import type { NotOpened } from "../system/cannotOpen.tsx"
import { hostPlatform } from "../system/pathCopying.ts"

export interface RunbookSessions {
  readonly path: string
  /** The title saved by the session used last that has one, else the name of the runbook's folder. */
  readonly title: string
  readonly sessions: ReadonlyArray<SavedSessionSummary>
}

export function groupByRunbook(
  sessions: ReadonlyArray<SavedSessionSummary>,
  query: string,
  openPath: string | undefined,
): ReadonlyArray<RunbookSessions> {
  const needle = query.trim().toLowerCase()
  const titles = new Map<string, string>()
  for (const { path, title } of sessions)
    if (title !== undefined && !titles.has(path)) titles.set(path, title)
  const titleOf = (path: string) => titles.get(path) ?? runbookNameOf(path)
  const groups = new Map<string, SavedSessionSummary[]>()
  for (const session of sessions) {
    const matches =
      needle === "" ||
      session.name.toLowerCase().includes(needle) ||
      session.path.toLowerCase().includes(needle) ||
      titleOf(session.path).toLowerCase().includes(needle)
    if (!matches) continue
    const group = groups.get(session.path)
    if (group === undefined) groups.set(session.path, [session])
    else group.push(session)
  }
  const ordered = Array.from(groups, ([path, of]) => ({
    path,
    title: titleOf(path),
    sessions: of,
  }))
  const open = ordered.findIndex(({ path }) => path === openPath)
  if (open > 0) ordered.unshift(...ordered.splice(open, 1))
  return ordered
}

type Row = Pick<SavedSessionSummary, "session" | "openedBy" | "runbookFound">

export type RowState = "onScreen" | "behind" | "agent" | "closed"

const OPEN_AWAY: Readonly<Record<Origin, RowState>> = { person: "behind", agent: "agent" }

export const rowState = ({ session, openedBy }: Row, onScreen: SessionId | undefined): RowState => {
  if (openedBy === undefined) return "closed"
  return session === onScreen ? "onScreen" : OPEN_AWAY[openedBy]
}

export const canChoose = (state: RowState, runbookFound: boolean): boolean =>
  state === "behind" || (state === "closed" && runbookFound)

/** The first three, in the order given, that can be chosen in place of the one on screen. */
export const sessionMenuRecent = (
  sessions: ReadonlyArray<SavedSessionSummary>,
  onScreen: SessionId,
): ReadonlyArray<SavedSessionSummary> =>
  sessions
    .filter(
      (each) => each.session !== onScreen && canChoose(rowState(each, onScreen), each.runbookFound),
    )
    .slice(0, 3)

export interface FocusTarget {
  readonly session: SessionId
  readonly part: "row" | "bin"
}

export function focusAfterDelete(
  rows: ReadonlyArray<Row>,
  deleted: SessionId,
  onScreen: SessionId | undefined,
): FocusTarget | undefined {
  const at = rows.findIndex(({ session }) => session === deleted)
  if (at < 0) return undefined
  const targetOf = (row: Row): FocusTarget | undefined => {
    const state = rowState(row, onScreen)
    if (canChoose(state, row.runbookFound)) return { session: row.session, part: "row" }
    return state === "closed" ? { session: row.session, part: "bin" } : undefined
  }
  return [...rows.slice(at + 1), ...rows.slice(0, at).reverse()]
    .map(targetOf)
    .find((target) => target !== undefined)
}

export interface Said {
  readonly _tag: "Said"
  readonly message: string
  /** Set where the runbook itself is why, for the dialog that lists its errors. */
  readonly notOpened?: NotOpened
}

const said = (message: string): Said => ({ _tag: "Said", message })

const sessionsUnreadable = (error: SessionsUnreadable, so: string) =>
  said(`The saved sessions could not be read${so}: ${markedInvisible(error.message)}`)

const NOT_LISTED = failureLines(", so the sessions can't be listed")

export const listing = (
  engine: EngineClient,
  details: boolean,
): Effect.Effect<SavedSessions | Said> =>
  engine.ListSavedSessions(details ? { details } : {}).pipe(
    Effect.catchTags({
      RpcClientError: (error) => Effect.succeed(said(NOT_LISTED.unanswered(error))),
      Forbidden: (error) => Effect.succeed(said(NOT_LISTED.refused(error.command))),
      SessionsUnreadable: (error) =>
        Effect.succeed(sessionsUnreadable(error, ", so the sessions can't be listed")),
    }),
    catchUnlessInterrupted((cause) => Effect.succeed(said(NOT_LISTED.failed(cause)))),
  )

/**
 * The plain list first, which decrypts nothing, then the one with titles. A keychain can keep the
 * second one waiting, so at the deadline `draw` gets the plain list, or nothing if there is none.
 */
export const listingRecent = (
  engine: EngineClient,
  draw: (result: SavedSessions | Said | undefined, plain: boolean) => void,
  wait: Duration.Input = "1 second",
): Effect.Effect<void> =>
  Effect.gen(function* () {
    let plain: SavedSessions | undefined
    let due = false
    const atDeadline = Effect.sync(() => {
      due = true
      draw(plain, true)
    })
    yield* Effect.forkChild(Effect.andThen(Effect.sleep(wait), atDeadline), {
      startImmediately: true,
    })
    const first = yield* listing(engine, false)
    if ("_tag" in first) return draw(first, true)
    plain = first
    if (due) draw(plain, true)
    const full = yield* listing(engine, true)
    if (!("_tag" in full)) return draw(full, false)
    if (!due) draw(plain, true)
  })

export const scriptRunning = (
  engine: EngineClient,
  session: SessionId,
): Effect.Effect<ScriptCheck> =>
  engine.GetSession({ session }).pipe(
    Effect.map(({ blocks }): ScriptCheck => scriptsRunningIn(blocks)),
    Effect.catchTag("UnknownSession", () => Effect.succeed<ScriptCheck>(0)),
    catchUnlessInterrupted(() => Effect.succeed<ScriptCheck>("unknown")),
  )

export interface Switched {
  readonly _tag: "Switched"
  readonly session: SessionId
}

type Invalid = Extract<OpenResult, { readonly _tag: "Invalid" }>

const invalid = ({ errors }: Invalid, so: string) =>
  said(
    isNotARunbook(errors)
      ? `Can't open ${markedOneLine(runbookNameOf(errors[0].location.file))}: ${NOT_A_RUNBOOK}`
      : `The runbook has errors${so}: ${errors.map((error) => markedInvisible(error.message)).join(" ")}`,
  )

const opened = (result: OpenResult, so: string): Switched | Said =>
  result._tag === "Opened"
    ? { _tag: "Switched", session: result.session.session }
    : invalid(result, so)

const unreadable = (error: RunbookUnreadable, so: string) =>
  said(
    `The runbook ${markedOneLine(error.path)} could not be read${so}: ${markedInvisible(error.message)}`,
  )

type Shown = Pick<SessionSummary, "session" | "name">

const busy = (name: SessionName) =>
  said(`${name} is still opening or closing. Try again in a moment.`)

const NOT_SWITCHED = failureLines(", so the window shows the session it had")

export const resuming = (
  engine: EngineClient,
  target: SavedSessionSummary,
  replacing: Shown | undefined,
): Effect.Effect<Switched | Said> => {
  const so = `, so ${target.name} can't be opened`
  const because = (reason: NotOpenedReason): { readonly notOpened: NotOpened } => ({
    notOpened: {
      _tag: "NotOpened",
      name: runbookNameOf(target.path),
      from: target.path,
      runbook: target.path,
      reason,
      retry: reason._tag === "NotARunbook" ? "none" : "offered",
    },
  })
  return engine
    .ResumeSession({
      session: target.session,
      ...(replacing === undefined ? {} : { replacing: replacing.session }),
    })
    .pipe(
      Effect.map((result: ResumeResult) => {
        if (result._tag === "SessionOpen")
          return said(`An agent has ${target.name} open, so it can't be opened here.`)
        if (result._tag === "Opened") return opened(result, so)
        const { errors } = result
        return {
          ...invalid(result, so),
          ...because(
            isNotARunbook(errors)
              ? { _tag: "NotARunbook" }
              : {
                  _tag: "Invalid",
                  errors: eachOnce(errors),
                  count: tallyProblems(errors).errors,
                },
          ),
        }
      }),
      Effect.catchTags({
        RpcClientError: (error) => Effect.succeed(said(NOT_SWITCHED.unanswered(error))),
        UnknownSession: (error) =>
          Effect.succeed(
            error.session === target.session
              ? said(`${target.name} is no longer saved, so it can't be opened.`)
              : said("The session on screen is already closed, so nothing was switched."),
          ),
        SessionBusy: (error) =>
          Effect.succeed(
            busy(
              replacing !== undefined && error.session === replacing.session
                ? replacing.name
                : target.name,
            ),
          ),
        RunbookUnreadable: (error) =>
          Effect.succeed({ ...unreadable(error, so), ...because(unreadableReason(error)) }),
        Forbidden: (error) => Effect.succeed(said(NOT_SWITCHED.refused(error.command))),
        SessionsUnreadable: (error) => Effect.succeed(sessionsUnreadable(error, so)),
      }),
      catchUnlessInterrupted((cause) => Effect.succeed(said(NOT_SWITCHED.failed(cause)))),
    )
}

const NOT_RESET = failureLines(", so no new session was started")

export const resetting = (engine: EngineClient, shown: Shown): Effect.Effect<Switched | Said> =>
  engine.ResetSession({ session: shown.session }).pipe(
    Effect.map((result) => opened(result, ", so no new session was started")),
    Effect.catchTags({
      RpcClientError: (error) => Effect.succeed(said(NOT_RESET.unanswered(error))),
      UnknownSession: () => Effect.succeed(said(NOT_RESET.closed)),
      SessionBusy: () => Effect.succeed(busy(shown.name)),
      RunbookUnreadable: (error) =>
        Effect.succeed(unreadable(error, ", so no new session was started")),
      Forbidden: (error) => Effect.succeed(said(NOT_RESET.refused(error.command))),
    }),
    catchUnlessInterrupted((cause) => Effect.succeed(said(NOT_RESET.failed(cause)))),
  )

export const deleting = (
  engine: EngineClient,
  target: Pick<SavedSessionSummary, "session" | "name">,
  platform: ShellPlatform = hostPlatform(),
): Effect.Effect<Said | undefined> => {
  const so = `, so ${target.name} was not deleted`
  const NOT_DELETED = failureLines(so)
  const gone = `${target.name}'s files are in ${platform === "win32" ? "the Recycle Bin" : "the Trash"}`
  return engine.DeleteSavedSession({ session: target.session }).pipe(
    Effect.map((result) => {
      switch (result._tag) {
        case "Deleted":
          return undefined
        case "SessionOpen":
          return said(
            `${target.name} is open, so it can't be deleted. Switch to another session first.`,
          )
        case "NotTrashed":
          return said(markedInvisible(result.message))
        case "FolderKept": {
          const why = markedOneLine(result.message)
          return said(
            `${gone}, but its folder ${markedOneLine(result.path)}, which may hold sign-in files, couldn't be deleted: ${why}${why.endsWith(".") ? "" : "."} The session is still listed. Delete it again.`,
          )
        }
        case "RowKept":
          return said(
            `${gone}, but the session couldn't be deleted, so it is still listed. Delete it again.`,
          )
      }
    }),
    Effect.catchTags({
      RpcClientError: (error) => Effect.succeed(said(NOT_DELETED.unanswered(error))),
      UnknownSession: () => Effect.succeed(undefined),
      Forbidden: (error) => Effect.succeed(said(NOT_DELETED.refused(error.command))),
      SessionsUnreadable: (error) => Effect.succeed(sessionsUnreadable(error, so)),
    }),
    catchUnlessInterrupted((cause) => Effect.succeed(said(NOT_DELETED.failed(cause)))),
  )
}
