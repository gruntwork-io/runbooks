/**
 * The window: the app's header, with the Header menu, the runbook of the
 * session the engine opened last, or a welcome screen when none is open,
 * and the command palette (`palette/`), which Cmd+K on macOS and Ctrl+K
 * elsewhere opens and closes. Main opens a runbook the command line names before it
 * answers the page (packages/app-main/src/launch.ts), so `ListSessions`
 * finds it. A later launch's runbook opens while the page is up, and main
 * then reloads it. Each window command main sends (`system/windowCommands.ts`) runs the window's
 * command of its id (`WindowCommands.run`), and one it has none for does
 * nothing. Close Runbook (`SessionRequests.closeRunbook`) closes the
 * session the window shows, and the window then shows what is open. The
 * Open from URL dialog (`system/openFromUrl.tsx`) shows over it while
 * `WindowCommands.openFromUrl` says so.
 */
import { Effect } from "effect"
import { type ReactNode, useEffect, useState } from "react"
import {
  type DocumentView,
  type EngineClient,
  type SessionId,
  type SessionSummary,
  type Settings,
  shownSession,
} from "@runbooks/core/protocol"
import { FollowingContext, followingOf } from "./following.ts"
import { makeRunLogStore, RunLogContext } from "./logs/runLog.ts"
import { catchUnlessInterrupted, failureLines } from "./defect.ts"
import { FilesSplit } from "./files/filesPanel.tsx"
import { FindBar } from "./find/findBar.tsx"
import { FIND_IGNORE } from "./find/matches.ts"
import type { SessionLogs } from "./logs/commands.ts"
import { HeaderMenu } from "./palette/headerMenu.tsx"
import { CommandPalette } from "./palette/palette.tsx"
import { useShortcut } from "./palette/shortcut.ts"
import {
  usePublished,
  type WindowCommands,
  WindowCommandsContext,
} from "./palette/windowCommands.ts"
import { Runbook } from "./runbook.tsx"
import { SessionBar } from "./sessions/sessionBar.tsx"
import type { SessionRequests } from "./sessions/requests.ts"
import { Sessions } from "./sessions/sessionsDialog.tsx"
import { OpenFromUrlDialog } from "./system/openFromUrl.tsx"
import { followWindowCommands } from "./system/windowCommands.ts"
import { Welcome } from "./welcome.tsx"

type Shown =
  | { readonly _tag: "Asking" }
  | { readonly _tag: "Welcome" }
  | {
      readonly _tag: "Runbook"
      readonly session: SessionSummary
      readonly document: DocumentView
      readonly settings: Settings
    }
  | { readonly _tag: "Failed"; readonly message: string }

const NOT_SHOWN = failureLines(", so the window can't show the runbook")
const NOT_CLOSED = failureLines(", so the runbook stays open")

const failed = (message: string) => Effect.succeed<Shown>({ _tag: "Failed", message })

/**
 * What the engine has open, as the window shows it: the session a person
 * opened last (`shownSession`), not an agent's. When the engine fails instead of
 * answering, as a runbook nested deep enough to overflow its stack makes
 * it, the window says so rather than asking forever.
 *
 * `wanted` is a session a switch or a reset opened in place of the one the
 * window showed (sessions/sessionsDialog.tsx): the window shows that one
 * while it is open.
 */
export const ask = (engine: EngineClient, wanted?: SessionId): Effect.Effect<Shown> =>
  Effect.gen(function* () {
    const listed = yield* engine.ListSessions()
    const session = listed.find((open) => open.session === wanted) ?? shownSession(listed)
    if (session === undefined) return { _tag: "Welcome" } as const
    const document = yield* engine.GetDocument({ session: session.session })
    const { settings } = yield* engine.GetSettings()
    return { _tag: "Runbook", session, document, settings } as const
  }).pipe(
    Effect.catchTags({
      RpcClientError: (error) => failed(NOT_SHOWN.unanswered(error)),
      UnknownSession: () => failed(NOT_SHOWN.closed),
      Forbidden: (error) => failed(NOT_SHOWN.refused(error.command)),
    }),
    catchUnlessInterrupted((cause) => failed(NOT_SHOWN.failed(cause))),
  )

/**
 * Closes `session`, the one the window shows, as main's File > Close
 * Runbook does (packages/app-main/src/system/systemMenu.ts): whether it
 * closed, so the window asks again what is open. One the engine had closed
 * already counts; the console says why it closed none.
 */
const close = (engine: EngineClient, session: SessionId): Effect.Effect<boolean> =>
  engine.CloseSession({ session }).pipe(
    Effect.as(true),
    Effect.catchTags({
      UnknownSession: () => Effect.succeed(true),
      Forbidden: (error) => Effect.as(Effect.logWarning(NOT_CLOSED.refused(error.command)), false),
      RpcClientError: (error) => Effect.as(Effect.logWarning(NOT_CLOSED.unanswered(error)), false),
    }),
    catchUnlessInterrupted((cause) =>
      Effect.as(Effect.logWarning(NOT_CLOSED.failed(cause)), false),
    ),
  )

export function App({
  engine,
  commands,
}: {
  readonly engine: EngineClient
  /** The window's commands, which the application menu runs too (`WindowCommands.run`). */
  readonly commands: WindowCommands
}) {
  const [shown, setShown] = useState<Shown>({ _tag: "Asking" })
  const [wanted, setWanted] = useState<SessionId | undefined>(undefined)
  // Each close asks again what is open.
  const [closes, setCloses] = useState(0)
  const requests = commands.sessions
  useEffect(() => {
    const fiber = Effect.runFork(
      Effect.flatMap(ask(engine, wanted), (next) => Effect.sync(() => setShown(next))),
    )
    return () => fiber.interruptUnsafe()
  }, [engine, wanted, closes])
  const showing = shown._tag === "Runbook" ? shown.session.session : undefined
  useEffect(
    () =>
      requests.onCloseRunbook(() => {
        if (showing === undefined) return
        Effect.runFork(
          Effect.flatMap(close(engine, showing), (closed) =>
            closed
              ? Effect.sync(() => {
                  setWanted(undefined)
                  setCloses((n) => n + 1)
                })
              : Effect.void,
          ),
        )
      }),
    [requests, engine, showing],
  )
  useEffect(() => {
    const fiber = Effect.runFork(
      followWindowCommands(engine, (command) => {
        commands.run(command)
      }),
    )
    return () => fiber.interruptUnsafe()
  }, [engine, commands])
  useEffect(() => commands.follow(), [commands])
  useShortcut("K", () => commands.run("commandPalette"))
  const openFromUrl = () => commands.setOpenFromUrl(true)
  const sessions = (
    <Sessions
      engine={engine}
      current={shown._tag === "Runbook" ? shown.session : undefined}
      onOpened={setWanted}
      requests={requests}
    />
  )
  return (
    <WindowCommandsContext value={commands}>
      <div className="app">
        <header className="app-header" {...FIND_IGNORE}>
          <span className="app-title">Runbooks</span>
          <HeaderMenu commands={commands} />
        </header>
        {shown._tag === "Runbook" ? (
          // The runbook's pane, with the Files panel beside it (`Followed`).
          <Content
            engine={engine}
            shown={shown}
            sessions={sessions}
            requests={requests}
            openFromUrl={openFromUrl}
          />
        ) : (
          <main className="app-main">
            {sessions}
            <Content
              engine={engine}
              shown={shown}
              sessions={sessions}
              requests={requests}
              openFromUrl={openFromUrl}
            />
          </main>
        )}
        <FindBar />
        <CommandPalette commands={commands} />
        <OpenFromUrlDialog engine={engine} commands={commands} />
      </div>
    </WindowCommandsContext>
  )
}

function Content({
  engine,
  shown,
  sessions,
  requests,
  openFromUrl,
}: {
  readonly engine: EngineClient
  readonly shown: Shown
  /** The Sessions dialog and its alert, which the runbook's pane draws at its top. */
  readonly sessions: ReactNode
  readonly requests: SessionRequests
  /** Opens the Open from URL dialog, which the welcome screen offers. */
  readonly openFromUrl: () => void
}) {
  switch (shown._tag) {
    case "Asking":
      return <p className="asking">Asking the engine.</p>
    case "Welcome":
      return <Welcome engine={engine} openFromUrl={openFromUrl} />
    case "Runbook":
      return (
        <Followed
          key={shown.session.session}
          engine={engine}
          session={shown.session}
          document={shown.document}
          settings={shown.settings}
          sessions={sessions}
          requests={requests}
        />
      )
    case "Failed":
      return <p className="failed">{shown.message}</p>
    default: {
      const unhandled: never = shown
      throw new Error(`The window has no view for ${JSON.stringify(unhandled)}.`)
    }
  }
}

/** The runbook, and each block in it, as the engine has them now, beside the Files panel. */
function Followed({
  engine,
  session,
  document,
  settings,
  sessions,
  requests,
}: {
  readonly engine: EngineClient
  readonly session: SessionSummary
  /** As the window read them when it opened the runbook. */
  readonly document: DocumentView
  readonly settings: Settings
  readonly sessions: ReactNode
  /** The window's: what its menus ask of the sessions. */
  readonly requests: SessionRequests
}) {
  const [following] = useState(() => followingOf(engine, session.session, { document, settings }))
  const [runLogs] = useState(() => makeRunLogStore(engine, session.session, following.live))
  const [logs] = useState<SessionLogs>(() => ({ store: runLogs, live: following.live }))
  usePublished("logs", logs)
  useEffect(() => following.start(), [following])
  return (
    <FollowingContext value={following}>
      <RunLogContext value={runLogs}>
        <FilesSplit engine={engine} session={session.session}>
          <main className="app-main">
            {sessions}
            <SessionBar engine={engine} session={session} requests={requests} />
            <Runbook session={session} document={document} />
          </main>
        </FilesSplit>
      </RunLogContext>
    </FollowingContext>
  )
}
