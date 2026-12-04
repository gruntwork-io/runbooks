import type { PlanResourceChange } from "@/lib/planSummary"
import { cn } from "@/lib/utils"
import { planLines, type TokenKind } from "./planNotation"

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

/**
 * A resource's change as OpenTofu's plan prints it, highlighted. A long line
 * wraps, and its next rows indent past the sign.
 */
export function PlanCode({ resource }: { resource: PlanResourceChange }) {
  return (
    <div
      aria-label="Change in OpenTofu plan notation"
      role="group"
      className="px-3 pt-2.5 pb-3.5 font-mono text-xs leading-[19px]"
    >
      {planLines(resource).map((line, i) => (
        <div
          // Lines have no identity of their own, and the list is rebuilt whole.
          key={i}
          className="whitespace-pre-wrap [overflow-wrap:anywhere]"
          style={{ paddingLeft: `${line.hang}ch`, textIndent: `-${line.hang}ch` }}
        >
          {line.tokens.map((token, j) => (
            <span key={j} className={cn(TOKEN_CLASS[token.kind])}>
              {token.text}
            </span>
          ))}
        </div>
      ))}
    </div>
  )
}
