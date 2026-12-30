import { Effect } from "effect"
import { Bot, Loader2, X } from "lucide-react"
import {
  type ReactNode,
  type Ref,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import { createPortal } from "react-dom"
import {
  type AgentAction,
  type AgentListenerView,
  type CliState,
  shellQuote,
} from "@runbooks/core/protocol"
import { AppModal } from "@runbooks/ui/app-modal"
import { Button } from "@runbooks/ui/button"
import { DialogDescription, DialogHeader, DialogTitle } from "@runbooks/ui/dialog"
import { StepButton } from "@runbooks/ui/step-button"
import { catchUnlessInterrupted } from "../defect.ts"
import { ignoreHeldKey } from "../heldKey.ts"
import { FIND_IGNORE } from "../find/matches.ts"
import { CopyButton } from "../files/copy.tsx"
import type { CommandSource } from "../palette/commands.ts"
import type { Store } from "../store.ts"
import { INSTALL_CLI_LABEL } from "../system/commands.ts"
import type { AgentAccessControl, AgentAccessView } from "./control.ts"

export const agentAccessCommands =
  (control: AgentAccessControl): CommandSource =>
  () => [
    {
      _tag: "Action",
      id: "agentAccess",
      group: "Preferences",
      label: "AI Agent Access…",
      icon: Bot,
      headerMenu: "Preferences",
      run: control.open,
    },
  ]

const STDIO_COMMAND = "claude mcp add runbooks -- runbooks mcp --app"

const NO_FOOT: Store<HTMLElement | null> = { get: () => null, subscribe: () => () => {} }

/** The notice is drawn anew where it moves, so the button that had the focus takes it again. */
function useFocusKept(
  notice: RefObject<HTMLDivElement | null>,
  foot: Store<HTMLElement | null>,
  under: HTMLElement | null,
): void {
  const held = useRef(-1)
  // A store's listener runs before React takes the notice, and the focus in it, from the page.
  useEffect(
    () =>
      foot.subscribe(() => {
        const buttons = [...(notice.current?.querySelectorAll("button") ?? [])]
        const at = buttons.findIndex((each) => each === document.activeElement)
        if (at !== -1) held.current = at
      }),
    [foot, notice],
  )
  useLayoutEffect(() => {
    if (document.activeElement === document.body)
      notice.current?.querySelectorAll("button")[held.current]?.focus({ preventScroll: true })
    held.current = -1
  }, [under, notice])
}

export function AgentAccess({
  control,
  foot = NO_FOOT,
}: {
  readonly control: AgentAccessControl
  readonly foot?: Store<HTMLElement | null>
}) {
  useEffect(() => control.start(), [control])
  const view = useSyncExternalStore(control.view.subscribe, control.view.get)
  const under = useSyncExternalStore(foot.subscribe, foot.get)
  const notice = useRef<HTMLDivElement>(null)
  useFocusKept(notice, foot, under)
  return (
    <>
      {view.settings?.agentAccess !== true ? null : under === null ? (
        <Indicator ref={notice} view={view} control={control} />
      ) : (
        createPortal(<Indicator ref={notice} view={view} control={control} docked />, under)
      )}
      <AgentAccessDialog view={view} control={control} />
    </>
  )
}

interface Shown {
  readonly view: AgentAccessView
  readonly control: AgentAccessControl
}

export function actionWords({ command, block }: AgentAction): string {
  const named = block ?? "a step"
  switch (command) {
    case "OpenSession":
      return "Opened a runbook"
    case "CloseSession":
      return "Closed a runbook"
    case "SetValues":
      return `Asked to fill in ${named}`
    case "ConfirmValues":
      return `Asked to confirm ${named}`
    case "RunBlock":
      return `Asked to run ${named}`
    case "CancelBlock":
      return `Asked to stop ${named}`
    case "ResetBlock":
      return `Asked to reset ${named}`
    case "ActOnCredential":
      return `Acted on ${named}`
    default: {
      const unhandled: never = command
      throw new Error(`The window has no words for ${String(unhandled)}.`)
    }
  }
}

function indicatorLine({ agent, listener }: AgentAccessView): string {
  if (agent !== null)
    return agent.lastAction === null
      ? "AI agent connected"
      : `AI agent connected · ${actionWords(agent.lastAction)}`
  return listener?._tag === "CannotListen"
    ? "AI agent access is on, but no agent can reach the app"
    : "AI agent access is on"
}

function Indicator({
  view,
  control,
  docked,
  ref,
}: Shown & { readonly docked?: boolean; readonly ref: Ref<HTMLDivElement> }) {
  return (
    <div
      ref={ref}
      role="status"
      data-testid="agent-indicator"
      {...FIND_IGNORE}
      className={`flex flex-wrap items-center gap-x-2 border border-info/40 bg-info-muted px-3 py-1.5 text-sm ${
        docked === true
          ? "rounded-lg"
          : "fixed bottom-4 left-4 z-50 max-w-[calc(100%-2rem)] rounded-2xl shadow-md"
      }`}
    >
      <Bot aria-hidden className="size-4 text-info" />
      <button type="button" className="cursor-pointer hover:underline" onClick={control.open}>
        {indicatorLine(view)}
      </button>
      <button
        type="button"
        aria-label="Turn off AI agent access"
        title="Turn off AI agent access"
        disabled={view.changing}
        className="ml-1 cursor-pointer rounded p-0.5 hover:bg-accent disabled:cursor-default disabled:opacity-50"
        onClick={() => control.change({ agentAccess: false })}
      >
        <X aria-hidden className="size-3.5" />
      </button>
      {view.said === undefined ? null : <span className="text-destructive">{view.said}</span>}
    </div>
  )
}

function approvalSentence(confirmAgentRuns: boolean | undefined): string {
  switch (confirmAgentRuns) {
    case undefined:
      return ""
    case true:
      return " What it asks to run waits for you to approve it in its block, and so does stopping or resetting what you started."
    case false:
      return " It runs blocks and uses your logins without asking you first."
  }
}

function AgentAccessDialog({ view, control }: Shown) {
  const off = view.changing || view.settings === undefined
  return (
    <AppModal
      open={view.open}
      onClose={() => control.close()}
      backdrop="agent-access-backdrop"
      {...FIND_IGNORE}
      className="sm:max-w-2xl"
      data-testid="agent-access-dialog"
      footer={
        <div className="flex justify-end">
          <Button type="button" variant="outline" onClick={() => control.close()}>
            Done
          </Button>
        </div>
      }
    >
      <DialogHeader className="min-w-0 pr-6">
        <DialogTitle>AI Agent Access</DialogTitle>
        <DialogDescription>
          Let an AI agent such as Claude Code read and run the runbooks open in this window over the
          Model Context Protocol. Everything it does shows in the window.
          {approvalSentence(view.settings?.confirmAgentRuns)} The agent runs blocks with your
          credentials, so turn this on only for agents you trust.
        </DialogDescription>
      </DialogHeader>

      <div className="min-w-0 space-y-4 text-sm" data-testid="agent-access">
        <label className="flex items-start gap-2">
          <input
            type="checkbox"
            data-testid="agent-access-enabled"
            className="mt-1"
            checked={view.settings?.agentAccess ?? false}
            disabled={off}
            onChange={(event) => control.change({ agentAccess: event.target.checked })}
          />
          <span>
            <strong>Allow AI agents to connect</strong>
            <br />
            <span className="text-muted-foreground">
              Serves MCP on 127.0.0.1 only, with a token that changes every time Runbooks starts.
            </span>
          </span>
        </label>
        <label className="flex items-start gap-2">
          <input
            type="checkbox"
            data-testid="agent-access-confirm"
            className="mt-1"
            checked={view.settings?.confirmAgentRuns ?? true}
            disabled={off}
            onChange={(event) => control.change({ confirmAgentRuns: event.target.checked })}
          />
          <span>
            <strong>
              Ask me before an agent runs a block, uses a login, or stops or resets what I started
            </strong>
          </span>
        </label>

        {view.said === undefined ? null : (
          <p className="wrap-anywhere text-destructive">{view.said}</p>
        )}
        {view.settings?.agentAccess === true ? (
          <Reached listener={view.listener} control={control} />
        ) : null}
      </div>
    </AppModal>
  )
}

function Reached({
  listener,
  control,
}: {
  readonly listener: AgentListenerView | undefined
  readonly control: AgentAccessControl
}) {
  if (listener === undefined) return null
  switch (listener._tag) {
    case "NotListening":
      return <p className="text-muted-foreground">Getting ready for agents to connect…</p>
    case "CannotListen":
      return (
        <p className="wrap-anywhere text-destructive">
          No agent can reach the app: {listener.reason}
        </p>
      )
    case "Listening":
      return <Connect url={listener.url} headersFile={listener.headersFile} control={control} />
    default: {
      const unhandled: never = listener
      throw new Error(`The window has no view for ${JSON.stringify(unhandled)}.`)
    }
  }
}

function CopyBox({
  text,
  label,
  children,
  ref,
}: {
  readonly text: string
  readonly label: string
  readonly children: ReactNode
  readonly ref?: Ref<HTMLDivElement>
}) {
  return (
    <div ref={ref} className="copy-box">
      {children}
      <CopyButton text={text} label={label} />
    </div>
  )
}

function useCliNeed(
  control: AgentAccessControl,
  button: RefObject<HTMLButtonElement | null>,
  next: RefObject<HTMLDivElement | null>,
) {
  const [state, setState] = useState<CliState | undefined>(undefined)
  const [round, setRound] = useState(0)
  const cli = useSyncExternalStore(control.view.subscribe, () => control.view.get().cli)
  useEffect(() => {
    const fiber = Effect.runFork(
      control.engine.GetCliState().pipe(
        catchUnlessInterrupted(() => Effect.succeed<CliState>("unknown")),
        Effect.flatMap((answer) =>
          Effect.sync(() => {
            if (answer !== "notInstalled") {
              control.forgetInstallReason()
              if (document.activeElement === button.current)
                next.current?.querySelector("button")?.focus()
            }
            setState(answer)
          }),
        ),
      ),
    )
    return () => fiber.interruptUnsafe()
  }, [control, round, cli.ended, button, next])
  useEffect(() => {
    const again = () => setRound((last) => last + 1)
    window.addEventListener("focus", again)
    return () => window.removeEventListener("focus", again)
  }, [])
  const install = () => {
    ignoreHeldKey()
    control.install()
  }
  return { state, cli, install }
}

function CliNeed({
  state,
  cli: { installing, said },
  install,
  button,
}: ReturnType<typeof useCliNeed> & { readonly button: Ref<HTMLButtonElement> }) {
  switch (state) {
    case undefined:
    case "installed":
      return null
    case "notInstalled":
      return (
        <>
          <p className="text-muted-foreground">
            This needs the <code>runbooks</code> command, which is missing or from an earlier
            version of Runbooks.
          </p>
          <StepButton
            ref={button}
            variant="outline"
            size="sm"
            unavailable={installing}
            onPress={install}
          >
            {installing ? <Loader2 aria-hidden className="animate-spin" /> : null}
            {INSTALL_CLI_LABEL}
          </StepButton>
          {said === undefined ? null : (
            <p role="alert" className="wrap-anywhere text-destructive">
              {said}
            </p>
          )}
        </>
      )
    case "unknown":
      return (
        <p className="text-muted-foreground">
          This needs the <code>runbooks</code> command. If you haven't installed it yet, or did so
          with an earlier version of Runbooks, first choose <strong>{INSTALL_CLI_LABEL}</strong> in
          the command palette.
        </p>
      )
    default: {
      const unhandled: never = state
      throw new Error(`The window has no words for ${String(unhandled)}.`)
    }
  }
}

function Connect({
  url,
  headersFile,
  control,
}: {
  readonly url: string
  readonly headersFile: string
  readonly control: AgentAccessControl
}) {
  const install = useRef<HTMLButtonElement>(null)
  const command = useRef<HTMLDivElement>(null)
  const need = useCliNeed(control, install, command)
  const helper = `cat ${shellQuote(headersFile)}`
  const mcpJson = JSON.stringify(
    { mcpServers: { runbooks: { type: "http", url, headersHelper: helper } } },
    null,
    2,
  )
  return (
    <div className="space-y-3">
      <p>
        Agents reach the app at <code className="break-all">{url}</code>.
      </p>
      <div className="space-y-1">
        <p className="font-medium">Connect Claude Code</p>
        <CliNeed {...need} button={install} />
        <CopyBox ref={command} text={STDIO_COMMAND} label="Copy Claude Code command">
          <code className="block min-w-0 rounded bg-muted p-2 pr-9 text-xs break-all whitespace-pre-wrap select-text">
            {STDIO_COMMAND}
          </code>
        </CopyBox>
        <p className="text-muted-foreground">
          <code>runbooks mcp --app</code> forwards each call to this app, and keeps working when it
          starts again. If you started Runbooks with <code>--user-data-dir</code>, add the same{" "}
          <code>--user-data-dir</code> to the command.
        </p>
      </div>
      <div className="space-y-1">
        <p className="font-medium">Or connect over HTTP</p>
        <p className="text-muted-foreground">
          Add this to <code>.mcp.json</code> or <code>~/.claude.json</code>. Claude Code runs the{" "}
          <code>headersHelper</code> command to read the current token.
        </p>
        <CopyBox text={mcpJson} label="Copy HTTP configuration">
          <pre className="min-w-0 overflow-x-auto rounded bg-muted p-2 pr-9 text-xs break-all whitespace-pre-wrap select-text">
            {mcpJson}
          </pre>
        </CopyBox>
      </div>
    </div>
  )
}
