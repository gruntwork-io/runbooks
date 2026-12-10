import { Fragment } from "react"
import type { PlanResourceChange } from "@runbooks/core/protocol"
import { cn } from "@runbooks/ui/cn"
import { ScriptText } from "../scriptText.tsx"
import { planLines, type TokenKind } from "./planNotation.ts"
import { wrapParts } from "./planView.ts"

const TOKEN_CLASS: Record<TokenKind, string> = {
  plain: "",
  comment: "text-panel-muted-foreground",
  heading: "font-semibold text-foreground",
  keyword: "text-foreground",
  key: "text-foreground",
  punct: "text-panel-muted-foreground",
  string: "text-panel-info",
  number: "text-warning-foreground",
  unknown: "italic text-panel-muted-foreground",
  force: "font-semibold text-panel-destructive",
  add: "font-bold text-panel-success",
  update: "font-bold text-warning-foreground",
  delete: "font-bold text-panel-destructive",
  replace: "font-bold text-panel-destructive",
}

const WRAPS_INSIDE: ReadonlySet<TokenKind> = new Set(["string", "heading", "comment"])

export function Breakable({ text }: { text: string }) {
  return wrapParts(text).map((part, i) => (
    <Fragment key={i}>
      {i > 0 && <wbr />}
      {part.split(/(\S*-\S*)/).map((piece, j) =>
        j % 2 === 1 ? (
          <span key={j} className="whitespace-nowrap">
            <ScriptText text={piece} oneLine />
          </span>
        ) : (
          <ScriptText key={j} text={piece} oneLine />
        ),
      )}
    </Fragment>
  ))
}

export function PlanCode({ resource }: { resource: PlanResourceChange }) {
  return (
    <div
      aria-label="Change in OpenTofu plan notation"
      role="group"
      className="overflow-x-auto px-3 pt-2.5 pb-3.5 font-mono text-xs leading-[19px]"
    >
      {planLines(resource).map((line, i) => (
        <div
          key={i}
          className="whitespace-pre-wrap"
          style={{ paddingLeft: `${line.hang}ch`, textIndent: `-${line.hang}ch` }}
        >
          {line.tokens.map((token, j) => (
            <span key={j} className={cn(TOKEN_CLASS[token.kind])}>
              {WRAPS_INSIDE.has(token.kind) ? (
                <Breakable text={token.text} />
              ) : (
                <ScriptText text={token.text} oneLine />
              )}
            </span>
          ))}
        </div>
      ))}
    </div>
  )
}
