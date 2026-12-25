import { Mouse } from "lucide-react"
import type { EngineClient } from "@runbooks/core/protocol"
import { Logo } from "./logo.tsx"
import { RecentSessions, useRecentSessions } from "./sessions/recentSessions.tsx"
import type { SessionRequests } from "./sessions/requests.ts"
import { CannotOpenDialog } from "./system/cannotOpen.tsx"
import {
  InstallCliLine,
  InstallCliWay,
  OpenFromUrlWay,
  OpenRunbookWay,
  useCliInstall,
} from "./system/welcomeWays.tsx"

export function Welcome({
  engine,
  requests,
  openFromUrl,
  onOpened,
  version,
}: {
  readonly engine: EngineClient
  readonly requests: SessionRequests
  readonly openFromUrl: () => void
  readonly onOpened: () => void
  readonly version: string
}) {
  const sessions = useRecentSessions(engine, requests, onOpened)
  const cli = useCliInstall(engine)
  // Nothing before the list, or the buttons would move when it comes.
  if (sessions.waiting) return null
  const { opening, unlisted } = sessions
  const returning = sessions.recent.length > 0
  return (
    <section
      className={returning ? "welcome welcome-returning" : "welcome"}
      aria-labelledby={returning ? undefined : "welcome-heading"}
    >
      <Logo className="welcome-logo" />
      {returning ? (
        <RecentSessions {...sessions} openAll={requests.switchSession} />
      ) : (
        <h1 id="welcome-heading">Open a runbook to get started.</h1>
      )}
      {returning ? <h2 className="welcome-open">Open a runbook</h2> : null}
      <div className="welcome-ways">
        <OpenRunbookWay engine={engine} waiting={opening} />
        <OpenFromUrlWay open={openFromUrl} waiting={opening} />
        {returning ? null : (
          <>
            <InstallCliWay cli={cli} />
            <div className="welcome-way" data-testid="welcome-way">
              <Mouse />
              <div>
                <p className="welcome-way-title">Drag &amp; drop</p>
                <p>Drop a runbook file or its folder onto this window</p>
              </div>
            </div>
          </>
        )}
      </div>
      {returning ? (
        <>
          <p className="welcome-line">Or drop a runbook file or its folder onto this window.</p>
          <InstallCliLine cli={cli} waiting={opening} />
        </>
      ) : null}
      {unlisted === undefined ? null : (
        <p role="alert" className="welcome-said">
          {unlisted}
        </p>
      )}
      <p className="welcome-version">Runbooks v{version}</p>
      <CannotOpenDialog
        notice={sessions.notOpened}
        onClose={sessions.close}
        onRetry={sessions.retry}
      />
    </section>
  )
}
