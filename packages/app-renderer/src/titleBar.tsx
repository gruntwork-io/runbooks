import { Effect } from "effect"
import { Copy, FileText } from "lucide-react"
import { type CSSProperties, type ReactNode, useEffect, useSyncExternalStore } from "react"
import {
  type DocumentView,
  type EngineClient,
  markedOneLine,
  type SessionSummary,
} from "@runbooks/core/protocol"
import { CopyPath } from "@runbooks/ui/copy-path"
import { FIND_IGNORE } from "./find/matches.ts"
import { useDocument } from "./following.ts"
import { Logo } from "./logo.tsx"
import { NextStep } from "./nextStep.tsx"
import { HeaderMenu } from "./palette/headerMenu.tsx"
import { onMac } from "./palette/shortcut.ts"
import { Problems, ProgressBar, ProgressCount, StepPlace, useProgress } from "./progress.tsx"
import { ScriptText } from "./scriptText.tsx"
import type { WindowCommands } from "./palette/windowCommands.ts"
import { CopyButton } from "./sessions/copyButton.tsx"
import { useSessionName } from "./sessions/following.ts"
import { OpenFolderButton } from "./sessions/openFolderButton.tsx"
import type { SessionRequests } from "./sessions/requests.ts"
import { SessionName } from "./sessions/sessionName.tsx"

const APP_TITLE = "Gruntwork Runbooks"

export function TitleBar({
  commands,
  children,
  right,
  below,
}: {
  readonly commands: WindowCommands
  readonly children?: ReactNode
  readonly right?: ReactNode
  readonly below?: ReactNode
}) {
  const zoomPercent = useSyncExternalStore(commands.zoomPercent.subscribe, commands.zoomPercent.get)
  return (
    <header
      className="app-header"
      data-mac={onMac() ? "" : undefined}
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
  const document = useDocument() ?? opened
  const runbook = runbookNameOf(document.title, session.path)
  const title = windowTitleOf(name, runbook)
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
      right={<NextStep document={document} progress={progress} />}
      below={
        <>
          <StepPlace progress={progress} />
          {progress.total === 0 ? null : <ProgressBar progress={progress} />}
        </>
      }
    >
      {runbook === undefined ? null : (
        <>
          <CopyPath
            path={session.path}
            shown={markedOneLine(session.path)}
            label="Copy runbook path"
            icon={FileText}
            className="session-copy"
          />
          <span
            className="title-bar-runbook-name"
            title={runbook.tooltip}
            data-testid="runbook-name"
          >
            <ScriptText text={runbook.name} oneLine />
          </span>
        </>
      )}
      {progress.total === 0 ? null : <ProgressCount progress={progress} />}
      <Problems progress={progress} />
      <div className="title-bar-session">
        <span className="title-bar-session-label">Session</span>
        <CopyButton what="session name" icon={Copy} text={Effect.succeed(name)} />
        <SessionName
          engine={engine}
          session={session.session}
          name={name}
          onRenameRequest={requests.onRenameSession}
        />
        <OpenFolderButton engine={engine} session={session.session} />
      </div>
    </TitleBar>
  )
}
