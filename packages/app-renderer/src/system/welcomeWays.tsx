/**
 * The welcome screen's ways that main runs, as today's WelcomeScreen.tsx
 * has them: Open Runbook, which asks for a runbook in the OS's dialog as
 * File > Open Runbook… does, and Install command line tool, which installs
 * the `runbooks` command as the menu's item does. Open Runbook sends its
 * app command (`openRunbook`), and main runs the menu's own action: only a
 * command the engine did not take is said here. Install command line tool
 * asks main to install (`InstallCli`) and waits for its answer, as
 * today's did: main says an install in its own dialog, as the menu's item
 * does, and why it couldn't install shows here, under the button, as an
 * alert, in main's words, as today's showed it. And Open from URL, which
 * opens the window's dialog for a link (openFromUrl.tsx), as File > Open
 * from URL… does.
 */
import { Effect } from "effect"
import type { RpcClientError } from "effect/rpc"
import { Download, FileText, Globe, Loader2, Terminal } from "lucide-react"
import { type ReactNode, useState } from "react"
import type { AppCommand, CliInstallError, EngineClient, Forbidden } from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "../defect.ts"

const NOT_SENT = failureLines(", so nothing was asked of Runbooks")
const NOT_INSTALLED = failureLines(", so nothing was installed")

/** Why main installed nothing, as the welcome screen says it: main's own words for its reason. */
const notInstalled = (
  error: CliInstallError | Forbidden | RpcClientError.RpcClientError,
): string => {
  switch (error._tag) {
    case "CliInstallError":
      return error.message
    case "Forbidden":
      return NOT_INSTALLED.refused(error.command)
    case "RpcClientError":
      return NOT_INSTALLED.unanswered(error)
  }
}

/** A way that is a button, and what came of the last click under it, as an alert. */
function WayButton({
  onClick,
  waiting = false,
  icon,
  said,
  children,
}: {
  readonly onClick: () => void
  /** Disables it while what it asked runs. */
  readonly waiting?: boolean
  readonly icon: ReactNode
  readonly said: string | undefined
  readonly children: ReactNode
}) {
  return (
    <div>
      <button type="button" className="welcome-way" onClick={onClick} disabled={waiting}>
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
    <WayButton onClick={send} icon={icon} said={said}>
      {children}
    </WayButton>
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

/**
 * Install command line tool: as the menu's Install 'runbooks' command in
 * PATH, but why main couldn't install shows under it, and it waits, with a
 * spinner, until main answers.
 */
export function InstallCliWay({ engine }: { readonly engine: EngineClient }) {
  const [installing, setInstalling] = useState(false)
  const [said, setSaid] = useState<string | undefined>(undefined)
  const install = () => {
    setSaid(undefined)
    setInstalling(true)
    Effect.runFork(
      engine.InstallCli().pipe(
        Effect.catch((error) => Effect.sync(() => setSaid(notInstalled(error)))),
        catchUnlessInterrupted((cause) => Effect.sync(() => setSaid(NOT_INSTALLED.failed(cause)))),
        Effect.ensuring(Effect.sync(() => setInstalling(false))),
      ),
    )
  }
  return (
    <WayButton onClick={install} waiting={installing} icon={<Terminal />} said={said}>
      <p className="welcome-way-title">
        Install command line tool{" "}
        {installing ? (
          <Loader2 className="welcome-way-mark animate-spin" />
        ) : (
          <Download className="welcome-way-mark" />
        )}
      </p>
      <p>
        Install the <code>runbooks</code> command in your PATH to open runbooks from the terminal
      </p>
    </WayButton>
  )
}
