/**
 * The window: its title bar (`titleBar.tsx`), with the Header menu, the
 * runbook of the session the engine lists last, or a welcome screen when
 * none is open,
 * and the command palette (`palette/`), which Cmd+K on macOS and Ctrl+K
 * elsewhere opens and closes. Main opens a runbook the command line names before it
 * answers the page (packages/app-main/src/launch.ts), so `ListSessions`
 * finds it. A later launch's runbook opens while the page is up, and main
 * then reloads it. Each window command main sends (`system/windowCommands.ts`) runs the window's
 * command of its id (`WindowCommands.run`), and one it has none for does
 * nothing. The window shows the session the engine says is shown
 * (`shownSession`), and nothing of its own: a switch or a reset in the
 * Sessions dialog opens a session the engine lists last, and the window
 * then asks again. So Close Runbook, from the Header menu or the palette,
 * asks main to close it (the `closeRunbook` app command,
 * sessions/windowCommands.ts), as File > Close Runbook does, and main
 * reloads the page, which shows what is open then. The Open from URL dialog (`system/openFromUrl.tsx`) shows over it while
 * `WindowCommands.openFromUrl` says so. While main can't read PATH again
 * from the login shell, a notice at the top of the pane says so
 * (`system/pathNotice.tsx`), on the welcome screen too. Over it, when the
 * runbook the app's own launch named did not open, a notice says why
 * (`system/launchNotice.tsx`).
 */
import { Effect } from "effect"
import { type ReactNode, useEffect, useState } from "react"
import {
  type DocumentView,
  type EngineClient,
  type SessionSummary,
  type Settings,
  shownSession,
} from "@runbooks/core/protocol"
import { FollowingContext, followingOf } from "./following.ts"
import { makeRunLogStore, RunLogContext } from "./logs/runLog.ts"
import { catchUnlessInterrupted, failureLines } from "./defect.ts"
import { FilesSplit } from "./files/filesPanel.tsx"
import { FindBar } from "./find/findBar.tsx"
import type { SessionLogs } from "./logs/commands.ts"
import { CommandPalette } from "./palette/palette.tsx"
import { useShortcut } from "./palette/shortcut.ts"
import {
  usePublished,
  type WindowCommands,
  WindowCommandsContext,
} from "./palette/windowCommands.ts"
import { Runbook } from "./runbook.tsx"
import { OpenedNotice } from "./sessions/notices.tsx"
import type { SessionRequests } from "./sessions/requests.ts"
import { Sessions } from "./sessions/sessionsDialog.tsx"
import { FirstLaunchNotice, firstLaunchNoticeOf } from "./system/launchNotice.tsx"
import { OpenFromUrlDialog } from "./system/openFromUrl.tsx"
import { PathNotice, pathNoticeOf } from "./system/pathNotice.tsx"
import { followWindowCommands } from "./system/windowCommands.ts"
import { RunbookTitle, TitleBar } from "./titleBar.tsx"
import type { SessionTrust } from "./trustCommands.ts"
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

const failed = (message: string) => Effect.succeed<Shown>({ _tag: "Failed", message })

/**
 * What the engine has open, as the window shows it: the last listed of the
 * sessions a person opened (`shownSession`), not an agent's, the one main's File >
 * Close Runbook closes. When the engine fails instead of answering, as a
 * runbook nested deep enough to overflow its stack makes it, the window
 * says so rather than asking forever.
 */
export const ask = (engine: EngineClient): Effect.Effect<Shown> =>
  Effect.gen(function* () {
    const session = shownSession(yield* engine.ListSessions())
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

export function App({
  engine,
  commands,
  version,
}: {
  readonly engine: EngineClient
  /** The window's commands, which the application menu runs too (`WindowCommands.run`). */
  readonly commands: WindowCommands
  /** The app's version, which the page is built with: the welcome screen says it. */
  readonly version: string
}) {
  const [shown, setShown] = useState<Shown>({ _tag: "Asking" })
  // Each switch or reset asks again what is shown.
  const [asks, setAsks] = useState(0)
  const requests = commands.sessions
  // The page's, so a notice dismissed stays so while the pane changes.
  const [pathNotice] = useState(() => pathNoticeOf(engine))
  const [launchNotice] = useState(() => firstLaunchNoticeOf(engine))
  useEffect(() => {
    const fiber = Effect.runFork(
      Effect.flatMap(ask(engine), (next) => Effect.sync(() => setShown(next))),
    )
    return () => fiber.interruptUnsafe()
  }, [engine, asks])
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
      onOpened={() => setAsks((n) => n + 1)}
      requests={requests}
    />
  )
  const notice = (
    <>
      <FirstLaunchNotice control={launchNotice} />
      <PathNotice control={pathNotice} />
    </>
  )
  return (
    <WindowCommandsContext value={commands}>
      <div className="app">
        {shown._tag === "Runbook" ? (
          // The title bar with the runbook's part, and the runbook's pane
          // with the Files panel beside it (`Followed`).
          <Content
            engine={engine}
            shown={shown}
            commands={commands}
            sessions={sessions}
            notice={notice}
            requests={requests}
            openFromUrl={openFromUrl}
            version={version}
          />
        ) : (
          <>
            <TitleBar commands={commands} />
            <main className="app-main">
              {sessions}
              {notice}
              <Content
                engine={engine}
                shown={shown}
                commands={commands}
                sessions={sessions}
                notice={notice}
                requests={requests}
                openFromUrl={openFromUrl}
                version={version}
              />
            </main>
          </>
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
  commands,
  sessions,
  notice,
  requests,
  openFromUrl,
  version,
}: {
  readonly engine: EngineClient
  readonly shown: Shown
  readonly commands: WindowCommands
  /** The Sessions dialog and its alert, which the runbook's pane draws at its top. */
  readonly sessions: ReactNode
  /**
   * Why the launch's runbook did not open, and the notice that main can't
   * read PATH again, which the runbook's pane draws under the notice of
   * how the session opened.
   */
  readonly notice: ReactNode
  readonly requests: SessionRequests
  /** Opens the Open from URL dialog, which the welcome screen offers. */
  readonly openFromUrl: () => void
  readonly version: string
}) {
  switch (shown._tag) {
    case "Asking":
      return <p className="asking">Asking the engine.</p>
    case "Welcome":
      return <Welcome engine={engine} openFromUrl={openFromUrl} version={version} />
    case "Runbook":
      return (
        <Followed
          key={shown.session.session}
          engine={engine}
          session={shown.session}
          document={shown.document}
          settings={shown.settings}
          commands={commands}
          sessions={sessions}
          notice={notice}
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

/**
 * The title bar with the runbook's part, and the runbook, and each block in
 * it, as the engine has them now, beside the Files panel.
 */
function Followed({
  engine,
  session,
  document,
  settings,
  commands,
  sessions,
  notice,
  requests,
}: {
  readonly engine: EngineClient
  readonly session: SessionSummary
  /** As the window read them when it opened the runbook. */
  readonly document: DocumentView
  readonly settings: Settings
  readonly commands: WindowCommands
  readonly sessions: ReactNode
  readonly notice: ReactNode
  /** The window's: what its menus ask of the sessions. */
  readonly requests: SessionRequests
}) {
  const [following] = useState(() => followingOf(engine, session.session, { document, settings }))
  const [runLogs] = useState(() => makeRunLogStore(engine, session.session, following.live))
  const [logs] = useState<SessionLogs>(() => ({ store: runLogs, live: following.live }))
  usePublished("logs", logs)
  const [trust] = useState<SessionTrust>(() => ({
    live: following.live,
    forget: following.forgetTrust,
  }))
  usePublished("trust", trust)
  useEffect(() => following.start(), [following])
  return (
    <FollowingContext value={following}>
      <RunLogContext value={runLogs}>
        <TitleBar commands={commands}>
          <RunbookTitle engine={engine} session={session} document={document} requests={requests} />
        </TitleBar>
        <FilesSplit engine={engine} session={session.session}>
          <main className="app-main">
            {sessions}
            <OpenedNotice name={session.name} requests={requests} />
            {notice}
            <Runbook session={session} document={document} />
          </main>
        </FilesSplit>
      </RunLogContext>
    </FollowingContext>
  )
}
