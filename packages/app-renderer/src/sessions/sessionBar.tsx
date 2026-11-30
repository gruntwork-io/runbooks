/**
 * The open session, above its runbook: its name, which a click renames
 * (`sessionName.tsx`), a button before it that copies it and one after it
 * that copies the session's folder (`copyButton.tsx`), and what the window
 * says of how it opened (`notices.tsx`). The window's title is the
 * session's name, as today's is.
 */
import { Cause, Effect } from "effect"
import { Copy, FolderOpen } from "lucide-react"
import { useEffect, useState } from "react"
import type { EngineClient, SessionId, SessionSummary } from "@runbooks/core/protocol"
import { failureLines } from "../defect.ts"
import { FIND_IGNORE } from "../find/matches.ts"
import { CopyButton } from "./copyButton.tsx"
import { useSessionName, useOpened } from "./following.ts"
import { SessionNotice } from "./notices.tsx"
import type { SessionRequests } from "./requests.ts"
import { SessionName } from "./sessionName.tsx"

/** The app's name, after the session's in the window's title. */
const APP_TITLE = "Gruntwork Runbooks"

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

export function SessionBar({
  engine,
  session,
  requests,
}: {
  readonly engine: EngineClient
  /** The session as the window opened it, whose name shows until the window reads it. */
  readonly session: SessionSummary
  /** The window's: what its menus ask of the sessions. */
  readonly requests: SessionRequests
}) {
  const name = useSessionName() ?? session.name
  const opened = useOpened()
  const [dismissed, setDismissed] = useState(false)
  // Read once: a notice says how long ago as of when it showed.
  const [now] = useState(() => Date.now())
  useEffect(() => {
    const before = document.title
    document.title = `${name} - ${APP_TITLE}`
    return () => {
      document.title = before
    }
  }, [name])
  return (
    <>
      {/* Always on screen, as the header is: find in page leaves it out (find/matches.ts). */}
      <div className="session-bar" {...FIND_IGNORE}>
        <span className="session-bar-label">Session</span>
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
      </div>
      {opened === undefined || dismissed ? null : (
        <SessionNotice
          name={name}
          opened={opened}
          now={now}
          onDismiss={() => setDismissed(true)}
          onStartOver={requests.resetSession}
          onSwitch={requests.switchSession}
        />
      )}
    </>
  )
}
