/**
 * The window's title bar, as today's app draws it (web/src/components/
 * layout/Header.tsx). The window has no frame (packages/app-main/src/
 * system/theme.ts), so the header is where the window is dragged from,
 * and each control in it, and the runbook's name, is not (`.app-header`
 * in app.css). Left to right:
 *
 * - the logo, past macOS's traffic lights (`logo.tsx`);
 * - for an open runbook (`RunbookTitle`): a button that copies the path
 *   of its file, its name, which is its folder's, and the session's name,
 *   which a click renames (`sessions/sessionName.tsx`), between a button
 *   that copies it and one that copies the session's folder
 *   (`sessions/copyButton.tsx`), then how many of the runbook's steps are
 *   done (`progress.tsx`). The window's title is the session's name and the
 *   app's, so the OS's window list names it;
 * - the Header menu (`palette/headerMenu.tsx`), clear of the window's
 *   controls that Windows and Linux draw at the right.
 *
 * A bar along its bottom edge fills in as the runbook's steps are done.
 * Below 768px wide only the session's part shows, and below 1024px its
 * "Session" label and the step count go too, so the runbook's name keeps
 * its room.
 */
import { Cause, Effect } from "effect"
import { Copy, FileText, FolderOpen } from "lucide-react"
import { type ReactNode, useEffect } from "react"
import {
  codePointName,
  type DocumentView,
  type EngineClient,
  markedInvisible,
  type SessionId,
  type SessionSummary,
} from "@runbooks/core/protocol"
import { failureLines } from "./defect.ts"
import { FIND_IGNORE } from "./find/matches.ts"
import { Logo } from "./logo.tsx"
import { HeaderMenu } from "./palette/headerMenu.tsx"
import { onMac } from "./palette/shortcut.ts"
import { ProgressBar, ProgressCount, useProgress } from "./progress.tsx"
import { ScriptText } from "./scriptText.tsx"
import type { WindowCommands } from "./palette/windowCommands.ts"
import { CopyButton } from "./sessions/copyButton.tsx"
import { useSessionName } from "./sessions/following.ts"
import type { SessionRequests } from "./sessions/requests.ts"
import { SessionName } from "./sessions/sessionName.tsx"

/** The app's name, after the session's in the window's title. */
const APP_TITLE = "Gruntwork Runbooks"

export function TitleBar({
  commands,
  children,
}: {
  readonly commands: WindowCommands
  /** The open runbook's part (`RunbookTitle`), when one is open. */
  readonly children?: ReactNode
}) {
  return (
    // Always on screen: find in page leaves it out (find/matches.ts).
    <header className="app-header" {...FIND_IGNORE}>
      <Logo />
      {children}
      <div className="title-bar-menu" data-mac={onMac() ? "" : undefined}>
        <HeaderMenu commands={commands} />
      </div>
    </header>
  )
}

/**
 * The name of the folder that holds the runbook: the runbook's name, as
 * today's title bar shows it. None for a runbook at the root, which shows
 * no name, as in today's. The engine's path is the system's: on Windows
 * its separator is `\`.
 */
const runbookName = (file: string): string | undefined => file.split(/[\\/]/).at(-2) || undefined

/**
 * The name as its tooltip says it: each invisible character, line break
 * and tab written as a mark that names it, as the name draws it
 * (`ScriptText`), so none can reorder or hide what the tooltip shows.
 */
const tooltipOf = (name: string) =>
  markedInvisible(name).replace(
    /[\t\n\r]/gu,
    (found) => `[${codePointName(found.codePointAt(0) ?? 0)}]`,
  )

const NOT_COPIED = failureLines(", so the session directory was not copied")

/** The session's folder, asked of the engine at each copy, or why it can't be copied. */
const folderOf = (engine: EngineClient, session: SessionId) =>
  engine.GetSessionFolder({ session }).pipe(
    Effect.map(({ folder }) => folder),
    Effect.catchTags({
      RpcClientError: (error) => Effect.fail(NOT_COPIED.unanswered(error)),
      UnknownSession: () => Effect.fail(NOT_COPIED.closed),
      Forbidden: (error) => Effect.fail(NOT_COPIED.refused(error.command)),
    }),
    Effect.catchDefect((defect) => Effect.fail(NOT_COPIED.failed(Cause.die(defect)))),
  )

/** The open runbook's part of the title bar, for the session the window follows. */
export function RunbookTitle({
  engine,
  session,
  document: opened,
  requests,
}: {
  readonly engine: EngineClient
  /** The session as the window opened it, whose name shows until the window reads it. */
  readonly session: SessionSummary
  /** The runbook as the window opened it, whose steps count until the window reads the session. */
  readonly document: DocumentView
  /** The window's: what its menus ask of the sessions. */
  readonly requests: SessionRequests
}) {
  const name = useSessionName() ?? session.name
  const progress = useProgress(opened)
  useEffect(() => {
    const before = document.title
    document.title = `${name} - ${APP_TITLE}`
    return () => {
      document.title = before
    }
  }, [name])
  const runbook = runbookName(session.path)
  return (
    <>
      <div className="title-bar-center">
        {runbook === undefined ? null : (
          <div className="title-bar-runbook">
            <CopyButton what="runbook path" icon={FileText} text={Effect.succeed(session.path)} />
            {/* Out of the drag region, which gets no hover: a cut-off name shows whole in its tooltip. */}
            <span
              className="title-bar-runbook-name"
              title={tooltipOf(runbook)}
              data-testid="runbook-name"
            >
              <ScriptText text={runbook} oneLine />
            </span>
            <span aria-hidden className="title-bar-divider" />
          </div>
        )}
        {/* Says what the second name is: both are short slugs. */}
        <span className="title-bar-session-label">Session</span>
        <CopyButton what="session name" icon={Copy} text={Effect.succeed(name)} />
        <SessionName
          engine={engine}
          session={session.session}
          name={name}
          onRenameRequest={requests.onRenameSession}
        />
        {/* Where its scripts start and its files are, for a remote runbook too. */}
        <CopyButton
          what="session directory"
          icon={FolderOpen}
          text={folderOf(engine, session.session)}
        />
        {progress.total === 0 ? null : (
          <div className="title-bar-steps">
            <ProgressCount progress={progress} />
          </div>
        )}
      </div>
      {progress.total === 0 ? null : <ProgressBar progress={progress} />}
    </>
  )
}
