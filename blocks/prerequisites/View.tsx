import { Check as Tick, Dot, Minus, X } from "lucide-react"
import type { ReactNode } from "react"
import { type NestedMarkdownKey, nestedMarkdownKey } from "@runbooks/blocks-core/contract"
import type { ViewPropsOf } from "@runbooks/blocks-core/registry"
import { markedOneLineWithin } from "@runbooks/core/protocol"
import { cn } from "@runbooks/ui/cn"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import type { prerequisites } from "./block.ts"
import type { CheckFindings, ToolFinding } from "./results.ts"
import { type ListText, type Requirement, type Tool, textKey, versionCommand } from "./toolList.ts"

type Props = ViewPropsOf<typeof prerequisites>
type Message = "successMessage" | "warnMessage" | "failMessage" | "runningMessage"

type Line = Message | "stopped"

type Markdown = { readonly [K in Message | NestedMarkdownKey<Props>]?: ReactNode }

export const MESSAGES: { readonly [L in Line]: string } = {
  successMessage: "The tools this runbook needs are installed.",
  warnMessage: "The required tools are installed. Some optional ones are missing or out of date.",
  failMessage: "Install or update the tools marked below, then check again.",
  runningMessage: "Checking the tools...",
  stopped: "You stopped the check, so there are no results.",
}

export function messageFor(
  status: BlockStatus | undefined,
  findings?: CheckFindings,
): Line | undefined {
  switch (status?._tag) {
    case "Running":
      return "runningMessage"
    case "Done":
      return status.outcome === "success" ? "successMessage" : "warnMessage"
    case "Failed":
      if (status.error._tag === "TaskCancelled") return "stopped"
      return findings === undefined ? undefined : "failMessage"
    case undefined:
    case "Idle":
    case "Blocked":
    case "NeedsInput":
    case "Misconfigured":
      return undefined
  }
}

const TONE: { readonly [L in Line]: string } = {
  successMessage: "text-success",
  warnMessage: "text-warning",
  failMessage: "text-destructive",
  runningMessage: "text-info",
  stopped: "text-destructive",
}

type Mark = "unchecked" | "found" | "notNeeded" | "warn" | "fail"

interface Drawing {
  readonly markdown: Markdown
  readonly found: ReadonlyMap<string, ToolFinding>
  readonly checked: boolean
}

const textAt = (
  drawing: Drawing,
  place: ReadonlyArray<number>,
  text: ListText,
  written: string,
): ReactNode => drawing.markdown[nestedMarkdownKey<Props>("yaml", textKey(place, text))] ?? written

function OptionalBadge() {
  return <span className="rounded-sm bg-muted px-1.5 text-xs text-muted-foreground">optional</span>
}

function MarkIcon({ mark }: { readonly mark: Mark }) {
  const className = "mt-0.5 size-4 flex-shrink-0"
  switch (mark) {
    case "unchecked":
      return <Dot aria-hidden strokeWidth={4} className={cn(className, "text-muted-foreground")} />
    case "found":
      return <Tick aria-hidden strokeWidth={3} className={cn(className, "text-success")} />
    case "notNeeded":
      return (
        <Minus aria-hidden strokeWidth={3} className={cn(className, "text-muted-foreground")} />
      )
    case "warn":
      return <X aria-hidden strokeWidth={3} className={cn(className, "text-warning")} />
    case "fail":
      return <X aria-hidden strokeWidth={3} className={cn(className, "text-destructive")} />
  }
}

function resultParts(tool: Tool, found: ToolFinding): readonly [string, string, string] {
  switch (found.status) {
    case "found":
      return [found.version === undefined ? "Found at " : `${found.version} at `, found.path, ""]
    case "missing":
      return ["Not found on PATH.", "", ""]
    case "wrongVersion":
      return [`${found.version} at `, found.path, ` doesn't meet ${tool.version ?? ""}.`]
    case "unknownVersion":
      return ["Found at ", found.path, ", but the check couldn't read its version. See the logs."]
    case "broken":
      return ["Found at ", found.path, ", but it doesn't run:"]
  }
}

/** Linux's PATH_MAX, as core's MAX_SHELL_WORD and GitClone's MAX_PATH_SHOWN are. */
const MAX_PATH_SHOWN = 4_096

function ResultLine({ tool, found }: { readonly tool: Tool; readonly found?: ToolFinding }) {
  const [before, path, after] = found === undefined ? ["", "", ""] : resultParts(tool, found)
  const shown = markedOneLineWithin(path, MAX_PATH_SHOWN)
  return (
    <div
      className="h-lh truncate text-xs text-muted-foreground"
      title={found === undefined ? undefined : `${before}${shown}${after}`}
    >
      {before}
      {path === "" ? null : <code className="font-mono whitespace-nowrap">{shown}</code>}
      {after}
    </div>
  )
}

function ToolItem({
  tool,
  place,
  drawing,
  needed,
  inAnyOf = false,
}: {
  readonly tool: Tool
  readonly place: ReadonlyArray<number>
  readonly drawing: Drawing
  readonly needed: boolean
  readonly inAnyOf?: boolean
}) {
  const command = versionCommand(tool)
  const found = drawing.found.get(tool.name)
  const notFound = found !== undefined && found.status !== "found"
  const problem = notFound && needed
  const mark: Mark =
    found === undefined
      ? "unchecked"
      : !notFound
        ? "found"
        : !needed
          ? "notNeeded"
          : tool.optional
            ? "warn"
            : "fail"
  const install =
    tool.install === undefined ? undefined : textAt(drawing, place, "install", tool.install)
  return (
    <li
      data-testid={`tool-${tool.name}`}
      data-status={found?.status ?? "unchecked"}
      className="flex items-start gap-2"
    >
      <MarkIcon mark={mark} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <code className="font-mono text-sm font-semibold text-foreground">{tool.name}</code>
          {tool.version === undefined ? null : (
            <span className="font-mono text-xs text-muted-foreground">{tool.version}</span>
          )}
          {tool.optional && !inAnyOf ? <OptionalBadge /> : null}
        </div>
        {tool.description === undefined ? null : (
          <div className="text-sm text-muted-foreground">
            {textAt(drawing, place, "description", tool.description)}
          </div>
        )}
        {command === undefined ? null : (
          <div className="text-xs text-muted-foreground">
            Reads its version with{" "}
            <code className="font-mono whitespace-pre-wrap break-words">{command}</code>
          </div>
        )}
        {drawing.checked ? (
          <ResultLine tool={tool} {...(found === undefined ? {} : { found })} />
        ) : null}
        {drawing.checked && problem && found.status === "broken" ? (
          <pre
            data-testid={`tool-error-${tool.name}`}
            className="my-1 overflow-x-auto whitespace-pre-wrap break-words rounded-sm bg-muted px-2 py-1 font-mono text-xs text-foreground"
          >
            {found.error}
          </pre>
        ) : null}
        {install === undefined ? null : (
          <div
            className={cn("text-sm text-foreground", drawing.checked && !problem && "invisible")}
            aria-hidden={drawing.checked && !problem ? true : undefined}
            data-testid={`install-${tool.name}`}
          >
            Install: {install}
          </div>
        )}
      </div>
    </li>
  )
}

function AnyOfItem({
  requirement,
  at,
  drawing,
}: {
  readonly requirement: Extract<Requirement, { readonly _tag: "AnyOf" }>
  readonly at: number
  readonly drawing: Drawing
}) {
  const findings = requirement.tools.map(({ name }) => drawing.found.get(name))
  const met = findings.some((found) => found?.status === "found")
  const checkedAny = findings.some((found) => found !== undefined)
  const mark: Mark = !checkedAny
    ? "unchecked"
    : met
      ? "found"
      : requirement.optional
        ? "warn"
        : "fail"
  return (
    <li
      data-testid={`any-of-${requirement.tools.map(({ name }) => name).join("-")}`}
      data-status={checkedAny ? (met ? "met" : "unmet") : "unchecked"}
      className="flex items-start gap-2"
    >
      <MarkIcon mark={mark} />
      <div className="min-w-0 flex-1 space-y-2">
        <div>
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-sm font-semibold text-foreground">Any one of these</span>
            {requirement.optional ? <OptionalBadge /> : null}
          </div>
          {requirement.description === undefined ? null : (
            <div className="text-sm text-muted-foreground">
              {textAt(drawing, [at], "description", requirement.description)}
            </div>
          )}
        </div>
        <ul className="m-0 list-none space-y-2 border-l border-border pl-3">
          {requirement.tools.map((tool, inList) => (
            <ToolItem
              key={tool.name}
              tool={tool}
              place={[at, inList]}
              drawing={drawing}
              needed={!met}
              inAnyOf
            />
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
  findings,
  instructionMode,
}: {
  readonly props: Props
  readonly markdown: Markdown
  readonly status: BlockStatus | undefined
  readonly findings?: CheckFindings
  readonly instructionMode: boolean
}) {
  const message = messageFor(status, findings)
  const said =
    message === undefined
      ? null
      : message === "stopped"
        ? MESSAGES.stopped
        : (markdown[message] ?? props[message] ?? MESSAGES[message])
  const drawing: Drawing = {
    markdown,
    found: new Map(instructionMode ? [] : Object.entries(findings?.tools ?? {})),
    checked: !instructionMode,
  }
  return (
    <div className="mb-3 grid gap-3">
      <p
        className={cn("m-0 min-h-lh text-sm font-semibold", message && TONE[message])}
        aria-live="polite"
      >
        {said}
      </p>
      <ul className="m-0 list-none space-y-2 pl-0" aria-label="Tools">
        {props.yaml.requirements.map((requirement, at) =>
          requirement._tag === "Tool" ? (
            <ToolItem
              key={requirement.tool.name}
              tool={requirement.tool}
              place={[at]}
              drawing={drawing}
              needed
            />
          ) : (
            <AnyOfItem
              key={requirement.tools.map(({ name }) => name).join(" ")}
              requirement={requirement}
              at={at}
              drawing={drawing}
            />
          ),
        )}
      </ul>
    </div>
  )
}
