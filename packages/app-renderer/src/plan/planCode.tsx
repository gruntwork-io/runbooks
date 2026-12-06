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

/** The tokens whose long words may wrap at their separators: values, addresses and notes. */
const WRAPS_INSIDE: ReadonlySet<TokenKind> = new Set(["string", "heading", "comment"])

/**
 * Text that wraps only at its spaces, and after a / . - _ or : in a long
 * word. A browser would also wrap a short word at its hyphen, as in-place, so
 * a word with one is kept whole. Each invisible character, line break and tab
 * in it is drawn as a mark, as the text is one line (`ScriptText`).
 */
export function Breakable({ text }: { text: string }) {
  return wrapParts(text).map((part, i) => (
    // The parts are the text's own, in order, and never move.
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

/**
 * A resource's change as OpenTofu's plan prints it, highlighted. A long line
 * wraps at a space or a long word's separator, and its next rows indent past
 * the sign. A word that still doesn't fit scrolls the code sideways, since
 * OpenTofu's own output never wraps.
 */
export function PlanCode({ resource }: { resource: PlanResourceChange }) {
  return (
    <div
      aria-label="Change in OpenTofu plan notation"
      role="group"
      className="overflow-x-auto px-3 pt-2.5 pb-3.5 font-mono text-xs leading-[19px]"
    >
      {planLines(resource).map((line, i) => (
        <div
          // Lines have no identity of their own, and the list is rebuilt whole.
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
