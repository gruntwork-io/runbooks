import { Mouse } from "lucide-react"
import type { EngineClient } from "@runbooks/core/protocol"
import { Logo } from "./logo.tsx"
import { InstallCliWay, OpenFromUrlWay, OpenRunbookWay } from "./system/welcomeWays.tsx"

/**
 * What the window shows with no runbook open, as today's WelcomeScreen.tsx: the
 * logo, how to open a runbook, a file dropped onto the window among them, and
 * the app's version. `openFromUrl` opens the Open from URL dialog.
 */
export function Welcome({
  engine,
  openFromUrl,
  version,
}: {
  readonly engine: EngineClient
  readonly openFromUrl: () => void
  /** The app's version, which the page is built with. */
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
        {/* The preload takes the drop, and main opens it (packages/app-main/src/dropped.ts). */}
        <div className="welcome-way">
          <Mouse />
          <div>
            <p className="welcome-way-title">Drag &amp; drop</p>
            <p>Drop a runbook file or directory onto this window</p>
          </div>
        </div>
      </div>
      <p className="welcome-version">Runbooks v{version}</p>
    </section>
  )
}
