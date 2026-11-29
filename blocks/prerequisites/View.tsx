/**
 * Prerequisites' view: the tools the block checks, each with its version
 * constraint, whether it is optional, its description and install hint,
 * and, for a tool whose version it reads, the command it runs to read it,
 * as it runs it (`versionCommand`). An `anyOf` list's tools are under
 * "Any one of these". It draws them before the session is trusted, so the
 * person sees what the block will run before they trust it.
 *
 * Above them, a line says how the check stands, in the words of the
 * message props, or today's: running, passed, warned or failed. The line
 * is there in every status, empty before a run, so the list never moves.
 * The frame's task view below draws the button, the log and the outputs.
 */
import type { ReactNode } from "react"
import type { ViewPropsOf } from "@runbooks/blocks-core/registry"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import type { prerequisites } from "./block.ts"
import { type Requirement, type Tool, versionCommand } from "./toolList.ts"

type Props = ViewPropsOf<typeof prerequisites>
type Message = "successMessage" | "warnMessage" | "failMessage" | "runningMessage"

/** Today's messages, for a block that gives none of its own. */
export const MESSAGES: { readonly [M in Message]: string } = {
  successMessage: "The tools this runbook needs are installed.",
  warnMessage: "The required tools are installed. Some optional ones are missing or out of date.",
  failMessage: "Install or update the tools the log names, then check again.",
  runningMessage: "Checking the tools...",
}

/** The message `status` says, if any: none before a run. */
export function messageFor(status: BlockStatus | undefined): Message | undefined {
  switch (status?._tag) {
    case "Running":
      return "runningMessage"
    case "Done":
      return status.outcome === "success" ? "successMessage" : "warnMessage"
    case "Failed":
      return "failMessage"
    case undefined:
    case "Idle":
    case "Blocked":
    case "NeedsInput":
    case "Misconfigured":
      return undefined
  }
}

const TONE: { readonly [M in Message]: string } = {
  successMessage: "text-green-700",
  warnMessage: "text-amber-700",
  failMessage: "text-red-700",
  runningMessage: "text-zinc-500",
}

// The markup follows today's ToolList (web/src/components/mdx/Prerequisites/ToolList.tsx),
// without its marks and result lines, which need each tool's result (the report's R1).

function OptionalBadge() {
  return <span className="rounded-sm bg-zinc-100 px-1.5 text-xs text-zinc-500">optional</span>
}

/** One tool: its name, constraint and badge, then what it is for, how to install it and what the check runs. */
function ToolItem({ tool, inAnyOf = false }: { readonly tool: Tool; readonly inAnyOf?: boolean }) {
  const command = versionCommand(tool)
  return (
    <li data-testid={`tool-${tool.name}`} className="flex items-start gap-2">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <code className="font-mono text-sm font-semibold text-zinc-900">{tool.name}</code>
          {tool.version === undefined ? null : (
            <span className="font-mono text-xs text-zinc-500">{tool.version}</span>
          )}
          {tool.optional && !inAnyOf ? <OptionalBadge /> : null}
        </div>
        {tool.description === undefined ? null : (
          <div className="text-sm text-zinc-500">{tool.description}</div>
        )}
        {command === undefined ? null : (
          <div className="text-xs text-zinc-500">
            Reads its version with <code className="font-mono">{command}</code>
          </div>
        )}
        {tool.install === undefined ? null : (
          <div className="text-sm text-zinc-900">Install: {tool.install}</div>
        )}
      </div>
    </li>
  )
}

/** An `anyOf` list: its tools under one heading. */
function AnyOfItem({
  requirement,
}: {
  readonly requirement: Extract<Requirement, { readonly _tag: "AnyOf" }>
}) {
  return (
    <li
      data-testid={`any-of-${requirement.tools.map(({ name }) => name).join("-")}`}
      className="flex items-start gap-2"
    >
      <div className="min-w-0 flex-1 space-y-2">
        <div>
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-sm font-semibold text-zinc-900">Any one of these</span>
            {requirement.optional ? <OptionalBadge /> : null}
          </div>
          {requirement.description === undefined ? null : (
            <div className="text-sm text-zinc-500">{requirement.description}</div>
          )}
        </div>
        <ul className="space-y-2 border-l border-zinc-200 pl-3">
          {requirement.tools.map((tool) => (
            <ToolItem key={tool.name} tool={tool} inAnyOf />
          ))}
        </ul>
      </div>
    </li>
  )
}

export function PrerequisitesView({
  props,
  markdown,
  status,
}: {
  readonly props: Props
  /** The messages drawn as markdown, where the window has a tree of one. */
  readonly markdown: { readonly [M in Message]?: ReactNode }
  readonly status: BlockStatus | undefined
}) {
  const message = messageFor(status)
  return (
    <div className="mb-3 grid gap-3">
      <p className={`min-h-lh ${message === undefined ? "" : TONE[message]}`} aria-live="polite">
        {message === undefined ? null : (markdown[message] ?? props[message] ?? MESSAGES[message])}
      </p>
      <ul className="space-y-2" aria-label="Tools">
        {props.yaml.requirements.map((requirement) =>
          requirement._tag === "Tool" ? (
            <ToolItem key={requirement.tool.name} tool={requirement.tool} />
          ) : (
            <AnyOfItem
              key={requirement.tools.map(({ name }) => name).join(" ")}
              requirement={requirement}
            />
          ),
        )}
      </ul>
    </div>
  )
}

export const view = { Prerequisites: PrerequisitesView }
