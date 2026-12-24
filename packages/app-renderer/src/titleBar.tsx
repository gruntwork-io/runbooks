import { type CSSProperties, type ReactNode, useEffect, useSyncExternalStore } from "react"
import {
  type DocumentView,
  type EngineClient,
  markedOneLine,
  type SessionSummary,
} from "@runbooks/core/protocol"
import {
  HeaderContents,
  HeaderContentsButton,
  useContentsShortcut,
} from "./contents/contentsButtons.tsx"
import { FilesButton } from "./files/filesButton.tsx"
import { FIND_IGNORE } from "./find/matches.ts"
import { useDocument, useOpening } from "./following.ts"
import { Logo } from "./logo.tsx"
import { NextStep } from "./nextStep.tsx"
import { HeaderMenu } from "./palette/headerMenu.tsx"
import { onMac } from "./palette/shortcut.ts"
import { Problems, ProgressBar, ProgressCount, StepPlace, useProgress } from "./progress.tsx"
import { ScriptText } from "./scriptText.tsx"
import type { WindowCommands } from "./palette/windowCommands.ts"
import { useSessionName } from "./sessions/following.ts"
import type { SessionRequests } from "./sessions/requests.ts"
import { SessionMenu } from "./sessions/sessionMenu.tsx"

const APP_TITLE = "Gruntwork Runbooks"

export function TitleBar({
  commands,
  children,
  right,
  below,
  counting,
}: {
  readonly commands: WindowCommands
  /** The steps' states aren't in, so the count would be wrong. */
  readonly counting?: boolean | undefined
  readonly children?: ReactNode
  readonly right?: ReactNode
  readonly below?: ReactNode
}) {
  const zoomPercent = useSyncExternalStore(commands.zoomPercent.subscribe, commands.zoomPercent.get)
  return (
    <header
      className="app-header"
      data-mac={onMac() ? "" : undefined}
      data-counting={counting ? "" : undefined}
      // macOS draws the window's buttons over the page, and they don't zoom with it.
      style={{ "--zoom-percent": zoomPercent } as CSSProperties}
      {...FIND_IGNORE}
    >
      <div className="title-bar-row">
        <div className="title-bar-left">
          <Logo className="app-logo" />
          {children}
        </div>
        <div className="title-bar-right">
          {right}
          <HeaderMenu commands={commands} />
        </div>
      </div>
      {below}
    </header>
  )
}

const folderName = (file: string): string | undefined => file.split(/[\\/]/).at(-2) || undefined

interface RunbookName {
  readonly name: string
  readonly tooltip: string
}

export function runbookNameOf(title: string | undefined, file: string): RunbookName | undefined {
  const folder = folderName(file)
  if (title !== undefined && title.trim() !== "")
    return {
      name: title,
      tooltip: [
        markedOneLine(title),
        ...(folder === undefined ? [] : [`Folder: ${markedOneLine(folder)}`]),
        `Path: ${markedOneLine(file)}`,
      ].join("\n"),
    }
  return folder === undefined ? undefined : { name: folder, tooltip: markedOneLine(folder) }
}

const windowTitleOf = (session: string, runbook: RunbookName | undefined): string =>
  `${runbook === undefined ? session : `${markedOneLine(runbook.name)} (${session})`} - ${APP_TITLE}`

export function RunbookTitle({
  commands,
  engine,
  session,
  document: opened,
  requests,
}: {
  readonly commands: WindowCommands
  readonly engine: EngineClient
  readonly session: SessionSummary
  readonly document: DocumentView
  readonly requests: SessionRequests
}) {
  const name = useSessionName() ?? session.name
  const progress = useProgress(opened)
  const { known } = useOpening()
  const document = useDocument() ?? opened
  const runbook = runbookNameOf(document.title, session.path)
  const title = windowTitleOf(name, runbook)
  useContentsShortcut(commands)
  useEffect(() => {
    const before = globalThis.document.title
    globalThis.document.title = title
    return () => {
      globalThis.document.title = before
    }
  }, [title])
  return (
    <TitleBar
      commands={commands}
      counting={!known}
      right={
        <>
          <NextStep document={document} progress={progress} />
          <FilesButton commands={commands} />
        </>
      }
      below={
        <>
          <StepPlace progress={progress} />
          {progress.total === 0 ? null : <ProgressBar progress={progress} />}
        </>
      }
    >
      {runbook === undefined ? null : (
        <span className="title-bar-runbook-name" title={runbook.tooltip} data-testid="runbook-name">
          <ScriptText text={runbook.name} oneLine />
        </span>
      )}
      {progress.total === 0 ? (
        <HeaderContentsButton />
      ) : (
        <ProgressCount progress={progress} within={HeaderContents} />
      )}
      <Problems progress={progress} />
      <SessionMenu
        commands={commands}
        engine={engine}
        session={session.session}
        name={name}
        path={session.path}
        requests={requests}
      />
    </TitleBar>
  )
}
