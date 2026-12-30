import { Check as Tick, Dot, Minus, X } from "lucide-react"
import type { ReactNode } from "react"
import {
  type NestedMarkdownKey,
  nestedMarkdownKey,
  type StringPropOf,
} from "@runbooks/blocks-core/contract"
import { markedInvisible } from "@runbooks/core/document/invisible"
import { markedOneLine } from "@runbooks/core/protocol"
import { cn } from "@runbooks/ui/cn"
import { prerequisitesShape } from "./shape.ts"
import { type ListText, type Requirement, type Tool, textKey, writtenVersion } from "./toolList.ts"

export type Props = typeof prerequisitesShape.props.Type
export type Markdown = {
  readonly [K in NestedMarkdownKey<Props> | StringPropOf<Props>]?: ReactNode
}
export interface Row {
  readonly tabIndex: -1
  readonly "aria-label": string
}

/** One id for a tool in each list that draws it, by which the window finds its controls again. */
export const rowId = (rows: string, place: ReadonlyArray<number>): string =>
  `${rows}-${place.join("-")}`

export const CODE = "rounded-none bg-transparent p-0 font-mono text-xs [overflow-wrap:anywhere]"
export const LINK = "cursor-pointer text-[var(--fgColor-accent)] underline underline-offset-2"
export const ROW =
  "m-0 flex items-start gap-2 rounded-sm focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring"

export const textAt = (
  markdown: Markdown,
  place: ReadonlyArray<number>,
  text: ListText,
  written: string,
): ReactNode =>
  markdown[nestedMarkdownKey<Props>("yaml", textKey(place, text))] ?? markedInvisible(written)

type Sign = "unchecked" | "passed" | "notNeeded" | "without" | "fix"

export function SignIcon({ sign }: { readonly sign: Sign }) {
  const className = "mt-0.5 size-4 flex-shrink-0"
  switch (sign) {
    case "unchecked":
      return <Dot aria-hidden strokeWidth={4} className={cn(className, "text-muted-foreground")} />
    case "passed":
      return (
        <Tick
          aria-hidden
          strokeWidth={3}
          className={cn(className, "text-success-muted-foreground")}
        />
      )
    case "notNeeded":
      return (
        <Minus aria-hidden strokeWidth={3} className={cn(className, "text-muted-foreground")} />
      )
    case "without":
      return <X aria-hidden strokeWidth={3} className={cn(className, "text-muted-foreground")} />
    case "fix":
      return <X aria-hidden strokeWidth={3} className={cn(className, "text-destructive")} />
  }
}

function OptionalBadge() {
  return <span className="rounded-sm bg-accent px-1.5 text-xs text-muted-foreground">optional</span>
}

export function ToolHead({
  tool,
  place,
  markdown,
  optional = false,
}: {
  readonly tool: Tool
  readonly place: ReadonlyArray<number>
  readonly markdown: Markdown
  readonly optional?: boolean
}) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-2">
      <code className={cn(CODE, "text-sm font-semibold text-foreground")}>{tool.name}</code>
      {tool.version === undefined ? null : (
        <span className="text-xs text-muted-foreground">
          needs <code className={CODE}>{markedOneLine(writtenVersion(tool.version))}</code>
        </span>
      )}
      {optional ? <OptionalBadge /> : null}
      {tool.description === undefined ? null : (
        <div className="min-w-0 text-muted-foreground">
          {textAt(markdown, place, "description", tool.description)}
        </div>
      )}
    </div>
  )
}

export function AnyOf({
  requirement,
  at,
  rows,
  markdown,
  sign,
  status,
  optional = false,
  row,
  children,
}: {
  readonly requirement: Extract<Requirement, { readonly _tag: "AnyOf" }>
  readonly at: number
  readonly rows: string
  readonly markdown: Markdown
  readonly sign: Sign
  readonly status: "unchecked" | "unmet"
  readonly optional?: boolean
  readonly row?: Row | undefined
  readonly children: ReactNode
}) {
  return (
    <li
      id={rowId(rows, [at])}
      data-testid={`any-of-${requirement.tools.map(({ name }) => name).join("-")}`}
      data-status={status}
      {...row}
      className={ROW}
    >
      <SignIcon sign={sign} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="font-semibold text-foreground">Any one of these</span>
          {optional ? <OptionalBadge /> : null}
          {requirement.description === undefined ? null : (
            <div className="min-w-0 text-muted-foreground">
              {textAt(markdown, [at], "description", requirement.description)}
            </div>
          )}
        </div>
        <ul
          aria-label="Any one of these"
          className="m-0 mt-2 grid list-none gap-2 border-l border-border pl-3"
        >
          {children}
        </ul>
      </div>
    </li>
  )
}

export function Hint({
  tool,
  place,
  markdown,
  label,
}: {
  readonly tool: Tool
  readonly place: ReadonlyArray<number>
  readonly markdown: Markdown
  readonly label: string
}) {
  return tool.install === undefined ? null : (
    <div data-testid={`install-${tool.name}`} className="text-foreground">
      {label}
      {textAt(markdown, place, "install", tool.install)}
    </div>
  )
}
