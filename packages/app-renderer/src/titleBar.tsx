import { Effect } from "effect"
import { Copy, FileText } from "lucide-react"
import { type ReactNode, useEffect } from "react"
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
import { HeaderMenu } from "./palette/headerMenu.tsx"
import { onMac } from "./palette/shortcut.ts"
import { CantRun, ProgressBar, ProgressCount, StepPlace, useProgress } from "./progress.tsx"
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
}: {
  readonly commands: WindowCommands
  readonly children?: ReactNode
}) {
  return (
    <header className="app-header" {...FIND_IGNORE}>
      <Logo className="app-logo" />
      {children}
      <div className="title-bar-menu" data-mac={onMac() ? "" : undefined}>
        <HeaderMenu commands={commands} />
      </div>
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
  [session, ...(runbook === undefined ? [] : [markedOneLine(runbook.name)]), APP_TITLE].join(" - ")

export function RunbookTitle({
  engine,
  session,
  document: opened,
  requests,
}: {
  readonly engine: EngineClient
  readonly session: SessionSummary
  readonly document: DocumentView
  readonly requests: SessionRequests
}) {
  const name = useSessionName() ?? session.name
  const progress = useProgress(opened)
  const runbook = runbookNameOf((useDocument() ?? opened).title, session.path)
  const title = windowTitleOf(name, runbook)
  useEffect(() => {
    const before = document.title
    document.title = title
    return () => {
      document.title = before
    }
  }, [title])
  return (
    <>
      <div className="title-bar-center">
        {runbook === undefined ? null : (
          <div className="title-bar-runbook">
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
            <span aria-hidden className="title-bar-divider" />
          </div>
        )}
        <span className="title-bar-session-label">Session</span>
        <CopyButton what="session name" icon={Copy} text={Effect.succeed(name)} />
        <SessionName
          engine={engine}
          session={session.session}
          name={name}
          onRenameRequest={requests.onRenameSession}
        />
        <OpenFolderButton engine={engine} session={session.session} />
        {progress.total === 0 ? null : (
          <div className="title-bar-steps">
            <ProgressCount progress={progress} />
            {progress.cantRun === 0 ? null : (
              <span aria-hidden className="title-bar-steps-dot">
                ·
              </span>
            )}
          </div>
        )}
        <CantRun progress={progress} />
        <StepPlace progress={progress} />
      </div>
      {progress.total === 0 ? null : <ProgressBar progress={progress} />}
    </>
  )
}
