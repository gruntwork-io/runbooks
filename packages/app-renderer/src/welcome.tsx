import { Mouse } from "lucide-react"
import type { EngineClient } from "@runbooks/core/protocol"
import { Logo } from "./logo.tsx"
import { RecentSessionsList } from "./sessions/recentSessions.tsx"
import type { SessionRequests } from "./sessions/requests.ts"
import { InstallCliWay, OpenFromUrlWay, OpenRunbookWay } from "./system/welcomeWays.tsx"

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
  return (
    <section className="welcome" aria-labelledby="welcome-heading">
      <Logo className="welcome-logo" />
      <h1 id="welcome-heading">Open a runbook to get started.</h1>
      <div className="welcome-ways">
        <OpenRunbookWay engine={engine} />
        <OpenFromUrlWay open={openFromUrl} />
        <InstallCliWay engine={engine} />
        <div className="welcome-way">
          <Mouse />
          <div>
            <p className="welcome-way-title">Drag &amp; drop</p>
            <p>Drop a runbook file or directory onto this window</p>
          </div>
        </div>
      </div>
      <RecentSessionsList engine={engine} requests={requests} onOpened={onOpened} />
      <p className="welcome-version">Runbooks v{version}</p>
    </section>
  )
}
