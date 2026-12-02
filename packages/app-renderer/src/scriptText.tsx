/**
 * A script's text as a window draws it (`nextRun.tsx`, `sourceView.tsx`),
 * each invisible character a next run lists (`NextRunScript.invisible`)
 * drawn as a mark that names its code point, in its place. The character
 * itself is never drawn, so one that reorders the text around it (Trojan
 * Source, CVE-2021-42574) can't.
 */
import type { ReactNode } from "react"
import type { NextRun } from "@runbooks/core/protocol"

type Invisible = NextRun["scripts"][number]["invisible"][number]

/** A code point as Unicode names it: U+202E. */
export const codePointName = (codePoint: number): string =>
  `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`

/**
 * `text` with each invisible character `invisible` lists drawn as a mark
 * that names its code point, in its place. A listed one the text doesn't
 * hold there, as in a text of another document, is not marked.
 */
export function ScriptText({
  text,
  invisible,
}: {
  readonly text: string
  readonly invisible: ReadonlyArray<Invisible>
}): ReactNode {
  if (invisible.length === 0) return text
  const lineStarts = [0]
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1))
    lineStarts.push(at + 1)
  const drawn: ReactNode[] = []
  let from = 0
  for (const { line, column, codePoint } of invisible) {
    const lineStart = lineStarts[line - 1]
    if (lineStart === undefined) continue
    const at = lineStart + column - 1
    if (at < from || text.codePointAt(at) !== codePoint) continue
    const name = codePointName(codePoint)
    drawn.push(
      text.slice(from, at),
      <mark
        key={at}
        className="next-run-invisible"
        title={`An invisible character, ${name}, at line ${line}, column ${column}`}
      >
        {name}
      </mark>,
    )
    from = at + String.fromCodePoint(codePoint).length
  }
  drawn.push(text.slice(from))
  return drawn
}
