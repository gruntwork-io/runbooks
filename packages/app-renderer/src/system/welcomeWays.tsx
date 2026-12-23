import { Effect } from "effect"
import type { RpcClientError } from "effect/rpc"
import { Download, FolderOpen, Globe, Loader2, Terminal } from "lucide-react"
import { type ReactNode, useState } from "react"
import type { AppCommand, CliInstallError, EngineClient, Forbidden } from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "../defect.ts"

const NOT_SENT = failureLines(", so nothing was asked of Runbooks")
const NOT_INSTALLED = failureLines(", so nothing was installed")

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

function WayButton({
  onClick,
  waiting = false,
  icon,
  said,
  children,
}: {
  readonly onClick: () => void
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

export function OpenRunbookWay({ engine }: { readonly engine: EngineClient }) {
  return (
    <AppCommandWay engine={engine} command="openRunbook" icon={<FolderOpen />}>
      <p className="welcome-way-title">Open Runbook</p>
      <p>
        Browse for a runbook file or directory, or press <kbd>&#8984;O</kbd>
      </p>
    </AppCommandWay>
  )
}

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
