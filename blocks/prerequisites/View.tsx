/**
 * Prerequisites' view: the tools the block checks, each with its version
 * constraint, whether it is optional, its description and install hint,
 * and, for a tool whose version it reads, the command it runs to read it,
 * as it runs it (`versionCommand`). An `anyOf` list's tools are under
 * "Any one of these". It draws them before the session is trusted, so the
 * person sees what the block will run before they trust it.
 *
 * Once a check has ended, failed too, it marks each tool from what the
 * check found (`CheckFindings`, the block's findings): found, missing,
 * the wrong version, a version it couldn't read, or broken, with a line
 * that says where and which version, and a broken tool's error. A tool
 * the check found another of its `anyOf` list in place of is marked not
 * needed. A tool's install hint shows only when it has a problem, in room
 * kept for it, so the tools stay where they are as checks run and end. In
 * instruction mode, which checks nothing, it shows every install hint and
 * no marks. Descriptions and install hints are markdown, drawn from the
 * trees the engine sends (`ShownProps.nestedMarkdown`).
 *
 * Above them, a line says how the check stands, in the words of the
 * message props, or today's: running, passed, warned or failed. The line
 * is there in every status, empty before a run, so the list never moves.
 * The frame's task view below draws the button, the log and the outputs.
 * When PATH couldn't be read again before a check, the frame says so
 * under the block's description (`BlockView.notices`).
 *
 * It looks as today's (Prerequisites.tsx, ToolList.tsx): the line in small
 * bold type, blue while it runs, then green, amber or red, and the list in
 * the theme's colours, so the view follows dark mode.
 */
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

/** The markdown the view draws, where the window has a tree: its messages', and each text in the list's, by key. */
type Markdown = { readonly [K in Message | NestedMarkdownKey<Props>]?: ReactNode }

/** Today's messages, for a block that gives none of its own. */
export const MESSAGES: { readonly [M in Message]: string } = {
  successMessage: "The tools this runbook needs are installed.",
  warnMessage: "The required tools are installed. Some optional ones are missing or out of date.",
  failMessage: "Install or update the tools marked below, then check again.",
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

/** Each message's colour, as today's. */
const TONE: { readonly [M in Message]: string } = {
  successMessage: "text-success",
  warnMessage: "text-warning",
  failMessage: "text-destructive",
  runningMessage: "text-info",
}

/**
 * How a tool, or an `anyOf` list, is marked: not checked yet, found, not
 * needed (the check found another tool of its `anyOf` list), or not found,
 * which is a warning when it's optional.
 */
type Mark = "unchecked" | "found" | "notNeeded" | "warn" | "fail"

/** What the view draws from: the list's markdown, and what the latest check found of each tool. */
interface Drawing {
  readonly markdown: Markdown
  /**
   * Each tool's finding by name; none for a tool the latest check didn't
   * check, before one ends, or in instruction mode. A Map, so a tool named
   * like an object's key (`constructor`) finds nothing it wasn't given.
   */
  readonly found: ReadonlyMap<string, ToolFinding>
  /** Whether a check reads the list: false in instruction mode, which shows every install hint and no result line. */
  readonly checked: boolean
}

/** A text of the list as markdown, where the window has its tree, or as written. */
const textAt = (
  drawing: Drawing,
  place: ReadonlyArray<number>,
  text: ListText,
  written: string,
): ReactNode => drawing.markdown[nestedMarkdownKey<Props>("yaml", textKey(place, text))] ?? written

// The markup follows today's ToolList (web/src/components/mdx/Prerequisites/ToolList.tsx).

function OptionalBadge() {
  return <span className="rounded-sm bg-muted px-1.5 text-xs text-muted-foreground">optional</span>
}

/** A tool's mark: a bare tick or cross, so it isn't taken for the circled icon of the whole check. */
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

/** A finding's line, as today's: the words before the tool's path, the path, and the words after it. */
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

/**
 * The most characters of a tool's path the line says: Linux's PATH_MAX, so
 * every path a system opens is there whole. A folder on PATH is a name a
 * runbook's author may give, so a longer one is cut.
 */
const MAX_PATH_SHOWN = 4_096

/**
 * What the check found of a tool, in a line that's there before it has a
 * finding too. A line too long for the block is cut short, with all of it
 * on hover, so a long path doesn't push the tools below it down. The path
 * is marked where it holds an invisible character, a tab or a line break,
 * as one line.
 */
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

/**
 * One tool and what the check found. A tool that isn't `needed`, since the
 * check found another of its `anyOf` list, shows no problem or install hint.
 */
function ToolItem({
  tool,
  place,
  drawing,
  needed,
  inAnyOf = false,
}: {
  readonly tool: Tool
  /** Where it is in the list (`textKey`). */
  readonly place: ReadonlyArray<number>
  readonly drawing: Drawing
  readonly needed: boolean
  /** In an `anyOf` list, whose heading says whether it's optional. */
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
            {/* A script's line breaks stay, so a line after a `#` isn't read as part of the comment. */}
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
          // Room kept for it while it's hidden, so the tools below don't move when a check ends.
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

/**
 * An `anyOf` list: its tools under one heading, marked found when the check
 * found any of them. Then the others aren't needed, so they aren't problems.
 */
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
  /** What its latest check found, once it has ended (`CheckFindings`). */
  readonly findings?: CheckFindings
  readonly instructionMode: boolean
}) {
  const message = messageFor(status)
  const drawing: Drawing = {
    markdown,
    // Instruction mode checks nothing, so it marks each tool unchecked, as today's.
    found: new Map(instructionMode ? [] : Object.entries(findings?.tools ?? {})),
    checked: !instructionMode,
  }
  return (
    <div className="mb-3 grid gap-3">
      <p
        className={cn("m-0 min-h-lh text-sm font-semibold", message && TONE[message])}
        aria-live="polite"
      >
        {message === undefined ? null : (markdown[message] ?? props[message] ?? MESSAGES[message])}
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
