import { Terminal } from "lucide-react"
import type { EngineClient } from "@runbooks/core/protocol"
import { InstallCliWay, OpenRunbookWay } from "./system/welcomeWays.tsx"

/** What the window shows with no runbook open: how to open one, in today's words (WelcomeScreen.tsx). */
export function Welcome({ engine }: { readonly engine: EngineClient }) {
  return (
    <section className="welcome" aria-labelledby="welcome-heading">
      <h1 id="welcome-heading">Open a runbook to get started.</h1>
      <div className="welcome-ways">
        <OpenRunbookWay engine={engine} />
        <div className="welcome-way">
          <Terminal />
          <div>
            <p>
              Start Runbooks with a runbook on the command line: the path to its{" "}
              <code>runbook.mdx</code>, or to the folder that holds it.
            </p>
            <pre>
              <code>runbooks path/to/runbook</code>
            </pre>
          </div>
        </div>
        <InstallCliWay engine={engine} />
      </div>
    </section>
  )
}
