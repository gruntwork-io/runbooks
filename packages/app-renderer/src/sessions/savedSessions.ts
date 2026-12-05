/**
 * What the Sessions dialog asks the engine (`sessionsDialog.tsx`), and how
 * it lists the answer. Each ask gives what it got, or the sentence to tell
 * the person when it got nothing: the dialog shows that sentence in
 * itself, as today's does, since none of these is a runbook's error.
 */
import { Effect } from "effect"
import type {
  EngineClient,
  OpenResult,
  ResumeResult,
  RunbookUnreadable,
  SavedSessionSummary,
  SavedSessions,
  SessionId,
  SessionsUnreadable,
  SessionSummary,
} from "@runbooks/core/protocol"
import { markedInvisible, markedOneLine } from "@runbooks/core/protocol"
import { statusOf } from "../byClass.ts"
import { catchUnlessInterrupted, failureLines } from "../defect.ts"

/** The sessions of one runbook, the most recently used first. */
export interface RunbookSessions {
  readonly path: string
  readonly sessions: ReadonlyArray<SavedSessionSummary>
}

/**
 * The sessions matching `query`, by session name or runbook path, ignoring
 * case, grouped by runbook: `openPath`'s first, the runbook the window
 * shows, then the others by their most recently used session, as the
 * engine lists them.
 */
export function groupByRunbook(
  sessions: ReadonlyArray<SavedSessionSummary>,
  query: string,
  openPath: string | undefined,
): ReadonlyArray<RunbookSessions> {
  const needle = query.trim().toLowerCase()
  const groups = new Map<string, SavedSessionSummary[]>()
  for (const session of sessions) {
    const matches =
      needle === "" ||
      session.name.toLowerCase().includes(needle) ||
      session.path.toLowerCase().includes(needle)
    if (!matches) continue
    const group = groups.get(session.path)
    if (group === undefined) groups.set(session.path, [session])
    else group.push(session)
  }
  const ordered = Array.from(groups, ([path, of]) => ({ path, sessions: of }))
  const open = ordered.findIndex(({ path }) => path === openPath)
  if (open > 0) ordered.unshift(...ordered.splice(open, 1))
  return ordered
}

/** What the person is told instead of an answer. */
export interface Said {
  readonly _tag: "Said"
  readonly message: string
}

const said = (message: string): Said => ({ _tag: "Said", message })

/** The engine's sessions database could not answer: `so`, what came of it, and why. */
const sessionsUnreadable = (error: SessionsUnreadable, so: string) =>
  said(`The saved sessions could not be read${so}: ${markedInvisible(error.message)}`)

const NOT_LISTED = failureLines(", so the sessions can't be listed")

/** The saved sessions, or why there are none to show. */
export const listing = (engine: EngineClient): Effect.Effect<SavedSessions | Said> =>
  engine.ListSavedSessions().pipe(
    Effect.catchTags({
      RpcClientError: (error) => Effect.succeed(said(NOT_LISTED.unanswered(error))),
      Forbidden: (error) => Effect.succeed(said(NOT_LISTED.refused(error.command))),
      SessionsUnreadable: (error) =>
        Effect.succeed(sessionsUnreadable(error, ", so the sessions can't be listed")),
    }),
    catchUnlessInterrupted((cause) => Effect.succeed(said(NOT_LISTED.failed(cause)))),
  )

/**
 * Whether a script is running in the open session `session`, as the engine
 * says: a switch or a reset closes it, which stops the script. None when
 * the engine can't say: there is then nothing it would stop.
 */
export const scriptRunning = (engine: EngineClient, session: SessionId): Effect.Effect<boolean> =>
  engine.GetSession({ session }).pipe(
    Effect.map(({ blocks }) => blocks.some((block) => statusOf(block)?._tag === "Running")),
    catchUnlessInterrupted(() => Effect.succeed(false)),
  )

/** The session that opened, by its id. */
export interface Switched {
  readonly _tag: "Switched"
  readonly session: SessionId
}

const opened = (result: OpenResult, so: string): Switched | Said => {
  if (result._tag === "Opened") return { _tag: "Switched", session: result.session.session }
  const errors = result.errors.map((error) => markedInvisible(error.message)).join(" ")
  return said(`The runbook has errors${so}: ${errors}`)
}

const unreadable = (error: RunbookUnreadable, so: string) =>
  said(
    `The runbook ${markedOneLine(error.path)} could not be read${so}: ${markedInvisible(error.message)}`,
  )

/** The session the window shows, which a switch or a reset replaces. */
type Shown = Pick<SessionSummary, "session" | "name">

/**
 * The session `name` is being opened, reset or switched from by another command, which ends.
 * A session's name is one the engine gives or checks (`sessionNameProblem`: lowercase letters,
 * digits and hyphens), so it is said as it is, where a runbook's path and an error's words, which
 * hold any character, are written with their hidden characters as code points.
 */
const busy = (name: string) => said(`${name} is being opened or closed elsewhere. Try again.`)

const NOT_SWITCHED = failureLines(", so the window shows the session it had")

/**
 * Opens the saved session `target` in place of `replacing`, the session
 * the window shows, if any: the engine closes that one once `target` is
 * open, which stops its running scripts.
 */
export const resuming = (
  engine: EngineClient,
  target: SavedSessionSummary,
  replacing: Shown | undefined,
): Effect.Effect<Switched | Said> => {
  const so = `, so ${target.name} can't be opened`
  return engine
    .ResumeSession({
      session: target.session,
      ...(replacing === undefined ? {} : { replacing: replacing.session }),
    })
    .pipe(
      Effect.map((result: ResumeResult) =>
        result._tag === "SessionOpen"
          ? said(`An agent has ${target.name} open, so it can't be opened here.`)
          : opened(result, so),
      ),
      Effect.catchTags({
        RpcClientError: (error) => Effect.succeed(said(NOT_SWITCHED.unanswered(error))),
        UnknownSession: (error) =>
          Effect.succeed(
            error.session === target.session
              ? said(`${target.name} is no longer saved, so it can't be opened.`)
              : said(NOT_SWITCHED.closed),
          ),
        SessionBusy: (error) =>
          Effect.succeed(
            busy(
              replacing !== undefined && error.session === replacing.session
                ? replacing.name
                : target.name,
            ),
          ),
        RunbookUnreadable: (error) => Effect.succeed(unreadable(error, so)),
        Forbidden: (error) => Effect.succeed(said(NOT_SWITCHED.refused(error.command))),
        SessionsUnreadable: (error) => Effect.succeed(sessionsUnreadable(error, so)),
      }),
      catchUnlessInterrupted((cause) => Effect.succeed(said(NOT_SWITCHED.failed(cause)))),
    )
}

const NOT_RESET = failureLines(", so the session was not reset")

/** Starts the shown session's runbook over, in a new session in its place. */
export const resetting = (engine: EngineClient, shown: Shown): Effect.Effect<Switched | Said> =>
  engine.ResetSession({ session: shown.session }).pipe(
    Effect.map((result) => opened(result, ", so the session was not reset")),
    Effect.catchTags({
      RpcClientError: (error) => Effect.succeed(said(NOT_RESET.unanswered(error))),
      UnknownSession: () => Effect.succeed(said(NOT_RESET.closed)),
      SessionBusy: () => Effect.succeed(busy(shown.name)),
      RunbookUnreadable: (error) =>
        Effect.succeed(unreadable(error, ", so the session was not reset")),
      Forbidden: (error) => Effect.succeed(said(NOT_RESET.refused(error.command))),
    }),
    catchUnlessInterrupted((cause) => Effect.succeed(said(NOT_RESET.failed(cause)))),
  )

/**
 * Deletes the saved session `target`, which is not open: nothing once it
 * is gone, as it is when the engine no longer has it.
 */
export const deleting = (
  engine: EngineClient,
  target: SavedSessionSummary,
): Effect.Effect<Said | undefined> => {
  const so = `, so ${target.name} was not deleted`
  const NOT_DELETED = failureLines(so)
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
          return said(result.message)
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
