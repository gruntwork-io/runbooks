/**
 * The open session, above its runbook: its name, which a click renames
 * (`sessionName.tsx`), and what the window says of how it opened
 * (`notices.tsx`). The window's title is the session's name, as today's
 * is.
 */
import { useEffect, useState } from "react"
import type { EngineClient, SessionSummary } from "@runbooks/core/protocol"
import { useSessionName, useOpened } from "./following.ts"
import { SessionNotice } from "./notices.tsx"
import { SessionName } from "./sessionName.tsx"

/** The app's name, after the session's in the window's title. */
const APP_TITLE = "Gruntwork Runbooks"

export function SessionBar({
  engine,
  session,
}: {
  readonly engine: EngineClient
  /** The session as the window opened it, whose name shows until the window reads it. */
  readonly session: SessionSummary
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
      <div className="session-bar">
        <span className="session-bar-label">Session</span>
        <SessionName engine={engine} session={session.session} name={name} />
      </div>
      {opened === undefined || dismissed ? null : (
        <SessionNotice name={name} opened={opened} now={now} onDismiss={() => setDismissed(true)} />
      )}
    </>
  )
}
