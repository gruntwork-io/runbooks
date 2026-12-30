import { Effect } from "effect"
import { FolderOpen, Globe, Loader2, Terminal } from "lucide-react"
import { type ReactNode, useState } from "react"
import type { AppCommand, EngineClient } from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "../defect.ts"
import { ignoreHeldKey } from "../heldKey.ts"
import { shortcutOf } from "../palette/shortcut.ts"
import { installCli, NOT_INSTALLING } from "./installCli.ts"

const NOT_SENT = failureLines(", so nothing was asked of Runbooks")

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
  readonly said?: string | undefined
  readonly children: ReactNode
}) {
  return (
    <div>
      <button
        type="button"
        className="welcome-way"
        onClick={() => {
          if (!waiting) onClick()
        }}
        aria-disabled={waiting}
      >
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
  waiting,
  icon,
  children,
}: {
  readonly engine: EngineClient
  readonly command: AppCommand
  readonly waiting: boolean
  readonly icon: ReactNode
  readonly children: ReactNode
}) {
  const [said, setSaid] = useState<string | undefined>(undefined)
  const send = () => {
    ignoreHeldKey()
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
    <WayButton onClick={send} waiting={waiting} icon={icon} said={said}>
      {children}
    </WayButton>
  )
}

export function OpenRunbookWay({
  engine,
  waiting,
}: {
  readonly engine: EngineClient
  readonly waiting: boolean
}) {
  return (
    <AppCommandWay engine={engine} command="openRunbook" waiting={waiting} icon={<FolderOpen />}>
      <p className="welcome-way-title">Open Runbook…</p>
      <p>
        Choose a runbook file or its folder, or press <kbd>{shortcutOf("O")}</kbd>
      </p>
    </AppCommandWay>
  )
}

export function OpenFromUrlWay({
  open,
  waiting,
}: {
  readonly open: () => void
  readonly waiting: boolean
}) {
  return (
    <WayButton onClick={open} waiting={waiting} icon={<Globe />}>
      <p className="welcome-way-title">Open from URL…</p>
      <p>Paste a GitHub or GitLab URL to a runbook</p>
    </WayButton>
  )
}

export function useCliInstall(engine: EngineClient) {
  const [state, setState] = useState(NOT_INSTALLING)
  const install = () => {
    ignoreHeldKey()
    installCli(engine, setState)
  }
  return { ...state, install }
}

type CliInstall = ReturnType<typeof useCliInstall>

export function InstallCliWay({
  cli: { installing, said, install },
}: {
  readonly cli: CliInstall
}) {
  return (
    <WayButton onClick={install} waiting={installing} icon={<Terminal />} said={said}>
      <p className="welcome-way-title">
        <span>
          Install the <code>runbooks</code> command
        </span>
        {installing ? <Loader2 className="welcome-way-mark animate-spin" /> : null}
      </p>
      <p>Open runbooks from your terminal</p>
    </WayButton>
  )
}

export function InstallCliLine({
  cli: { installing, said, install },
  waiting,
}: {
  readonly cli: CliInstall
  readonly waiting: boolean
}) {
  const off = installing || waiting
  return (
    <div>
      <p className="welcome-line">
        {installing ? <Loader2 aria-hidden className="animate-spin" /> : <Terminal aria-hidden />}
        <button
          type="button"
          className="welcome-link"
          aria-disabled={off}
          onClick={() => {
            if (!off) install()
          }}
        >
          Install the <code>runbooks</code> command
        </button>{" "}
        to open runbooks from your terminal.
      </p>
      {said !== undefined && (
        <p role="alert" className="welcome-said">
          {said}
        </p>
      )}
    </div>
  )
}
