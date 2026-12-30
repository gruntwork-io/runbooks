import { Effect } from "effect"
import { type ReactNode, useEffect, useState } from "react"
import {
  type DocumentView,
  type EngineClient,
  type SessionSummary,
  type Settings,
  shownSession,
} from "@runbooks/core/protocol"
import { PathCopyingContext } from "@runbooks/ui/copy-path"
import { FollowingContext, followingOf, OpeningContext } from "./following.ts"
import { keepPressed } from "./pressed.ts"
import { makeOpening } from "./opening.ts"
import { makeRunLogStore, RunLogContext } from "./logs/runLog.ts"
import { catchUnlessInterrupted, failureLines } from "./defect.ts"
import { RunbookFileNotice } from "./fileNotice.tsx"
import { FilesSplit } from "./files/filesPanel.tsx"
import type { SessionLogs } from "./logs/commands.ts"
import { CommandPalette } from "./palette/palette.tsx"
import { useShortcut } from "./palette/shortcut.ts"
import {
  usePublished,
  type WindowCommands,
  WindowCommandsContext,
} from "./palette/windowCommands.ts"
import { type FilesKept, type Place, takeFiles, takePlace } from "./place.ts"
import { ignoreRepeatedClicks } from "@runbooks/ui/repeated-clicks"
import { Runbook } from "./runbook.tsx"
import { RunbookFileContext, showRunbookFile } from "./runbookFile.ts"
import { RunbookColumn } from "./runbookColumn.tsx"
import { OpenedNotice } from "./sessions/notices.tsx"
import type { SessionRequests } from "./sessions/requests.ts"
import { Sessions } from "./sessions/sessionsDialog.tsx"
import { LaunchNoticeDialog, launchNoticeOf } from "./system/launchNotice.tsx"
import { OpenFromUrlDialog } from "./system/openFromUrl.tsx"
import { PathNotice, pathNoticeOf } from "./system/pathNotice.tsx"
import { hostPlatform, pathCopying } from "./system/pathCopying.ts"
import { followWindowCommands } from "./system/windowCommands.ts"
import { RunbookTitle, TitleBar } from "./titleBar.tsx"
import type { SessionTrust } from "./trustCommands.ts"
import { makeStore } from "./store.ts"
import { Welcome } from "./welcome.tsx"

type Shown =
  | { readonly _tag: "Asking" }
  | { readonly _tag: "Welcome" }
  | {
      readonly _tag: "Runbook"
      readonly session: SessionSummary
      readonly document: DocumentView
      readonly settings: Settings
      readonly place?: Place | undefined
      readonly files?: FilesKept | undefined
      readonly opening?: number
    }
  | { readonly _tag: "Failed"; readonly message: string }

const NOT_SHOWN = failureLines(", so the window can't show the runbook")

const failed = (message: string) => Effect.succeed<Shown>({ _tag: "Failed", message })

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
  readonly commands: WindowCommands
  readonly version: string
}) {
  const [shown, setShown] = useState<Shown>({ _tag: "Asking" })
  const [asks, setAsks] = useState(0)
  const requests = commands.sessions
  const [pathsCopied] = useState(() => pathCopying(hostPlatform()))
  const [pathNotice] = useState(() => pathNoticeOf(engine))
  const [launchNotice] = useState(() =>
    launchNoticeOf(engine, () => {
      commands.setPalette(false)
      commands.setMenu(false)
    }),
  )
  const [findWords] = useState(() => makeStore(""))
  const [pressedIn] = useState(() => keepPressed(engine))
  useEffect(() => {
    const fiber = Effect.runFork(
      Effect.flatMap(ask(engine), (next) =>
        Effect.sync(() => {
          const session = next._tag === "Runbook" ? next.session.session : undefined
          const place = takePlace(session)
          const files = takeFiles(session)
          ignoreRepeatedClicks()
          setShown(next._tag === "Runbook" ? { ...next, place, files, opening: asks } : next)
        }),
      ),
    )
    return () => fiber.interruptUnsafe()
  }, [engine, asks])
  useEffect(() => {
    const fiber = Effect.runFork(
      followWindowCommands(engine, (command) => {
        if (command === "launchNotice") launchNotice.ask()
        else commands.run(command)
      }),
    )
    return () => fiber.interruptUnsafe()
  }, [engine, commands, launchNotice])
  // After the effect above, so no change between the two is missed.
  useEffect(() => launchNotice.ask(), [launchNotice])
  useEffect(() => commands.follow(), [commands])
  useShortcut("K", () => commands.run("commandPalette"))
  const openFromUrl = () => commands.setOpenFromUrl(true)
  const onOpened = () => setAsks((n) => n + 1)
  const sessions = (
    <Sessions
      engine={engine}
      current={shown._tag === "Runbook" ? shown.session : undefined}
      onOpened={onOpened}
      requests={requests}
    />
  )
  const notice = (
    <>
      <PathNotice control={pathNotice} />
    </>
  )
  return (
    <WindowCommandsContext value={commands}>
      <PathCopyingContext value={pathsCopied}>
        <div className="app">
          {shown._tag === "Runbook" ? (
            <Content
              engine={engine}
              shown={shown}
              commands={commands}
              sessions={sessions}
              notice={notice}
              requests={requests}
              openFromUrl={openFromUrl}
              onOpened={onOpened}
              version={version}
              findWords={findWords}
              pressedIn={pressedIn}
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
                  onOpened={onOpened}
                  version={version}
                  findWords={findWords}
                  pressedIn={pressedIn}
                />
              </main>
            </>
          )}
          <CommandPalette commands={commands} />
          <OpenFromUrlDialog engine={engine} commands={commands} />
          <LaunchNoticeDialog control={launchNotice} />
        </div>
      </PathCopyingContext>
    </WindowCommandsContext>
  )
}

function Opening() {
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    const fiber = Effect.runFork(
      Effect.andThen(
        Effect.sleep("500 millis"),
        Effect.sync(() => setSlow(true)),
      ),
    )
    return () => fiber.interruptUnsafe()
  }, [])
  return slow ? <p className="asking">Opening…</p> : null
}

function Content({
  engine,
  shown,
  commands,
  sessions,
  notice,
  requests,
  openFromUrl,
  onOpened,
  version,
  findWords,
  pressedIn,
}: {
  readonly engine: EngineClient
  readonly shown: Shown
  readonly commands: WindowCommands
  readonly sessions: ReactNode
  readonly notice: ReactNode
  readonly requests: SessionRequests
  readonly openFromUrl: () => void
  readonly onOpened: () => void
  readonly version: string
  readonly findWords: ReturnType<typeof makeStore<string>>
  readonly pressedIn: ReturnType<typeof keepPressed>
}) {
  switch (shown._tag) {
    case "Asking":
      return <Opening />
    case "Welcome":
      return (
        <Welcome
          engine={engine}
          requests={requests}
          openFromUrl={openFromUrl}
          onOpened={onOpened}
          version={version}
        />
      )
    case "Runbook":
      return (
        <Followed
          key={`${shown.session.session} ${shown.opening}`}
          engine={engine}
          session={shown.session}
          document={shown.document}
          settings={shown.settings}
          place={shown.place}
          files={shown.files}
          commands={commands}
          sessions={sessions}
          notice={notice}
          requests={requests}
          findWords={findWords}
          pressedIn={pressedIn}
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

function Followed({
  engine,
  session,
  document,
  settings,
  place,
  files,
  commands,
  sessions,
  notice,
  requests,
  findWords,
  pressedIn,
}: {
  readonly engine: EngineClient
  readonly session: SessionSummary
  readonly document: DocumentView
  readonly settings: Settings
  readonly place: Place | undefined
  readonly files: FilesKept | undefined
  readonly commands: WindowCommands
  readonly sessions: ReactNode
  readonly notice: ReactNode
  readonly requests: SessionRequests
  readonly findWords: ReturnType<typeof makeStore<string>>
  readonly pressedIn: ReturnType<typeof keepPressed>
}) {
  const [following] = useState(() =>
    followingOf(engine, session.session, { document, settings }, pressedIn(session.session)),
  )
  const [runLogs] = useState(() => makeRunLogStore(engine, session.session, following.live))
  const [logs] = useState<SessionLogs>(() => ({ store: runLogs, live: following.live }))
  usePublished("logs", logs)
  const [trust] = useState<SessionTrust>(() => ({
    live: following.live,
    forget: following.forgetTrust,
  }))
  usePublished("trust", trust)
  const [showFile] = useState(() => showRunbookFile(engine, session.session))
  const [opening] = useState(() => makeOpening({ live: following.live, place }))
  useEffect(() => following.start(), [following])
  useEffect(() => opening.start(), [opening])
  return (
    <FollowingContext value={following}>
      <OpeningContext value={opening}>
        <RunLogContext value={runLogs}>
          <RunbookTitle
            commands={commands}
            engine={engine}
            session={session}
            document={document}
            requests={requests}
          />
          <RunbookFileNotice document={document} session={session}>
            {(fileNotice) => (
              <FilesSplit
                engine={engine}
                session={session.session}
                document={document}
                kept={files}
              >
                <OpenedNotice
                  name={session.name}
                  session={session.session}
                  document={document}
                  requests={requests}
                >
                  {(above, inPage) => (
                    <RunbookColumn findWords={findWords} notice={fileNotice ?? above}>
                      {sessions}
                      {inPage}
                      {notice}
                      <RunbookFileContext value={showFile}>
                        <Runbook session={session} document={document} place={place} />
                      </RunbookFileContext>
                    </RunbookColumn>
                  )}
                </OpenedNotice>
              </FilesSplit>
            )}
          </RunbookFileNotice>
        </RunLogContext>
      </OpeningContext>
    </FollowingContext>
  )
}
