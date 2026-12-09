/**
 * The window's agent access, as today's app draws it: the AI Agent Access
 * dialog (web/src/components/layout/AgentAccessDialog.tsx), which the
 * menu's "AI Agent Access…" opens (`AgentAccessControl.open`), and the
 * indicator at the bottom left (AgentBridgeContext.tsx's).
 *
 * - The dialog's two switches are the `agentAccess` and `confirmAgentRuns`
 *   settings. While access is on, it says where agents reach the app, with
 *   the command and the configuration that connect Claude Code, each with
 *   a copy icon at the top right of its box, or why no agent can.
 * - The indicator shows while access is on. For two minutes after an
 *   agent's last command it says so, as today's does, with what the agent
 *   last did that changes something, as the engine says it
 *   (`AgentAccessState.agent`): a command and a block. It opens the
 *   dialog, and its X turns access off.
 * - Neither shows the token. The HTTP configuration names the headers file,
 *   which a client's `headersHelper` reads, where today's dialog gave a
 *   command with the token in it.
 * - The dialog is the window's kind (`@runbooks/ui/app-modal`): a backdrop
 *   dims the page as today's does, and a click on it, Escape, the dialog's
 *   X or focus leaving it closes it.
 */
import { Bot, X } from "lucide-react"
import { type ReactNode, useEffect, useSyncExternalStore } from "react"
import type { AgentAction, AgentListenerView } from "@runbooks/core/protocol"
import { AppModal } from "@runbooks/ui/app-modal"
import { DialogDescription, DialogHeader, DialogTitle } from "@runbooks/ui/dialog"
import { FIND_IGNORE } from "../find/matches.ts"
import { CopyButton } from "../files/copy.tsx"
import type { CommandSource } from "../palette/commands.ts"
import type { AgentAccessControl, AgentAccessView } from "./control.ts"

/**
 * The Header menu's AI Agent Access… item, as today's (Header.tsx): it
 * opens the dialog. Today's palette doesn't list it, nor does this one.
 */
export const agentAccessCommands =
  (control: AgentAccessControl): CommandSource =>
  () => [
    {
      _tag: "Action",
      id: "agentAccess",
      group: "Help",
      label: "AI Agent Access…",
      icon: Bot,
      unlisted: true,
      headerMenu: "Connections",
      run: control.open,
    },
  ]

/** Connects Claude Code through `runbooks mcp --app`, which reads the app's endpoint file at each call. */
const STDIO_COMMAND = "claude mcp add runbooks -- runbooks mcp --app"

export function AgentAccess({ control }: { readonly control: AgentAccessControl }) {
  useEffect(() => control.start(), [control])
  const view = useSyncExternalStore(control.view.subscribe, control.view.get)
  return (
    <>
      {view.settings?.agentAccess === true ? <Indicator view={view} control={control} /> : null}
      <AgentAccessDialog view={view} control={control} />
    </>
  )
}

interface Shown {
  readonly view: AgentAccessView
  readonly control: AgentAccessControl
}

/** What an agent last did, in today's words where today's app has them (AgentBridgeContext.tsx). */
export function actionWords({ command, block }: AgentAction): string {
  const named = block ?? "a block"
  switch (command) {
    case "OpenSession":
      return "Opened a runbook"
    case "CloseSession":
      return "Closed a runbook"
    case "SetValues":
      return `Filled in ${named}`
    case "ConfirmValues":
      return `Confirmed ${named}`
    case "RunBlock":
      return `Asked to run ${named}`
    case "CancelBlock":
      return `Stopped ${named}`
    case "ResetBlock":
      return `Reset ${named}`
    case "ActOnCredential":
      return `Acted on ${named}`
    default: {
      const unhandled: never = command
      throw new Error(`The window has no words for ${String(unhandled)}.`)
    }
  }
}

/** The indicator's line: an agent acting, as today's says it, or that access is on. */
function indicatorLine({ agent, listener }: AgentAccessView): string {
  if (agent !== null)
    return agent.lastAction === null
      ? "AI agent connected"
      : `AI agent connected · ${actionWords(agent.lastAction)}`
  return listener?._tag === "CannotListen"
    ? "AI agent access is on, but no agent can reach the app"
    : "AI agent access is on"
}

function Indicator({ view, control }: Shown) {
  return (
    <div
      role="status"
      data-testid="agent-indicator"
      {...FIND_IGNORE}
      className="fixed bottom-4 left-4 z-50 flex max-w-[calc(100%-2rem)] flex-wrap items-center gap-x-2 rounded-2xl border border-info/40 bg-info-muted px-3 py-1.5 text-sm shadow-md"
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

/**
 * Whether an agent waits for the person, as "Ask me before an agent runs a
 * block or uses a login" says: nothing until the settings are read.
 */
function approvalSentence(confirmAgentRuns: boolean | undefined): string {
  switch (confirmAgentRuns) {
    case undefined:
      return ""
    case true:
      return " What it asks to run waits for you to approve it in its block."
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
      // One column that can shrink below its content, so long commands wrap
      // inside their boxes instead of widening the dialog past its edge.
      className="grid-cols-[minmax(0,1fr)] sm:max-w-2xl"
      data-testid="agent-access-dialog"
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
            <strong>Ask me before an agent runs a block or uses a login</strong>
          </span>
        </label>

        {view.said === undefined ? null : <p className="text-destructive">{view.said}</p>}
        {view.settings?.agentAccess === true ? <Reached listener={view.listener} /> : null}
      </div>
    </AppModal>
  )
}

/** Where agents reach the app, while access is on. */
function Reached({ listener }: { readonly listener: AgentListenerView | undefined }) {
  if (listener === undefined) return null
  switch (listener._tag) {
    case "NotListening":
      return <p className="text-muted-foreground">Starting to listen for agents.</p>
    case "CannotListen":
      return <p className="text-destructive">No agent can reach the app: {listener.reason}</p>
    case "Listening":
      return <Connect url={listener.url} headersFile={listener.headersFile} />
    default: {
      const unhandled: never = listener
      throw new Error(`The window has no view for ${JSON.stringify(unhandled)}.`)
    }
  }
}

/**
 * A command or configuration with a copy icon at its box's top right. The
 * box leaves room for the icon, so it covers none of the text; a copy the
 * clipboard refuses says why under the box.
 */
function CopyBox({
  text,
  label,
  children,
}: {
  readonly text: string
  readonly label: string
  readonly children: ReactNode
}) {
  return (
    <div className="copy-box">
      {children}
      <CopyButton text={text} label={label} />
    </div>
  )
}

function Connect({ url, headersFile }: { readonly url: string; readonly headersFile: string }) {
  // Single-quoted for the shell, with any ' in the path closed, escaped and reopened
  const helper = `cat '${headersFile.replaceAll("'", "'\\''")}'`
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
        {/* Tailwind's `block` by its property: app.css's `.block` is a block's frame. */}
        <CopyBox text={STDIO_COMMAND} label="Copy Claude Code command">
          <code className="min-w-0 rounded bg-muted p-2 pr-9 text-xs break-all whitespace-pre-wrap select-text [display:block]">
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
