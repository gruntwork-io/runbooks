/**
 * The welcome screen's ways that main runs, as today's WelcomeScreen.tsx
 * has them: Open Runbook, which asks for a runbook in the OS's dialog as
 * File > Open Runbook… does, and Install command line tool, which installs
 * the `runbooks` command as the menu's item does and says how it went in
 * the OS's dialogs. Each sends its app command (`openRunbook`,
 * `installCli`), and main runs the menu's own action. Only a command the
 * engine did not take is said here. And Open from URL, which opens the
 * window's dialog for a link (openFromUrl.tsx), as File > Open from URL…
 * does.
 */
import { Effect } from "effect"
import { Download, FileText, Globe, Terminal } from "lucide-react"
import { type ReactNode, useState } from "react"
import type { AppCommand, EngineClient } from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "../defect.ts"

const NOT_SENT = failureLines(", so nothing was asked of Runbooks")

/** A way to open a runbook that is a button: it sends `command` to main. */
function AppCommandWay({
  engine,
  command,
  icon,
  children,
}: {
  readonly engine: EngineClient
  readonly command: AppCommand
  readonly icon: ReactNode
  readonly children: ReactNode
}) {
  const [said, setSaid] = useState<string | undefined>(undefined)
  const send = () => {
    setSaid(undefined)
    Effect.runFork(
      engine.SendAppCommand({ command }).pipe(
        Effect.catchTags({
          Forbidden: (error) => Effect.sync(() => setSaid(NOT_SENT.refused(error.command))),
          RpcClientError: (error) => Effect.sync(() => setSaid(NOT_SENT.unanswered(error))),
        }),
        catchUnlessInterrupted((cause) => Effect.sync(() => setSaid(NOT_SENT.failed(cause)))),
      ),
    )
  }
  return (
    <div>
      <button type="button" className="welcome-way" onClick={send}>
        {icon}
        <div>{children}</div>
      </button>
      {said !== undefined && (
        <p role="alert" className="welcome-said">
          {said}
        </p>
      )}
    </div>
  )
}

/** Open Runbook: the OS's dialog, as File > Open Runbook… shows it. */
export function OpenRunbookWay({ engine }: { readonly engine: EngineClient }) {
  return (
    <AppCommandWay engine={engine} command="openRunbook" icon={<FileText />}>
      <p className="welcome-way-title">Open Runbook</p>
      <p>
        Browse for a runbook file or directory, or press <kbd>&#8984;O</kbd>
      </p>
    </AppCommandWay>
  )
}

/** Open from URL: the window's dialog, which `open` opens, as File > Open from URL… does. */
export function OpenFromUrlWay({ open }: { readonly open: () => void }) {
  return (
    <div>
      <button type="button" className="welcome-way" onClick={open}>
        <Globe />
        <div>
          <p className="welcome-way-title">Open from URL</p>
          <p>Paste a GitHub or GitLab URL to a runbook</p>
        </div>
      </button>
    </div>
  )
}

/** Install command line tool: as the menu's Install 'runbooks' command in PATH. */
export function InstallCliWay({ engine }: { readonly engine: EngineClient }) {
  return (
    <AppCommandWay engine={engine} command="installCli" icon={<Terminal />}>
      <p className="welcome-way-title">
        Install command line tool <Download className="welcome-way-mark" />
      </p>
      <p>
        Install the <code>runbooks</code> command in your PATH to open runbooks from the terminal
      </p>
    </AppCommandWay>
  )
}
