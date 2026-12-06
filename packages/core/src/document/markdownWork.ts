/**
 * What a runbook's markdown may hold before reading it takes longer than a
 * runbook is given. micromark and mdast resolve a list's items, a link's
 * brackets, emphasis and a table's rows with work that grows with the
 * square of their number: 60,000 list items took 5.1 s, 16,000 nested `[`
 * 4.4 s, and a table of 16,000 rows 3.5 s, all under the 256 KiB a runbook
 * may be. A pass over the text counts them, and the parse refuses a runbook
 * that holds more than the limits, before it reads it.
 *
 * A fenced code block holds no markdown to resolve, so its lines are not
 * counted. A line is read after the `>` markers of the quotes that hold it,
 * and a fence in a quote ends where the quote does. A fence may be indented
 * as far as it likes, as MDX reads no indented code, so one under a list
 * item holds code too. Three things are not caught. A fence in a list item
 * that is never closed ends with the item to micromark, and at the end of
 * the runbook here. A line that is text to micromark and a fence here, in a
 * JSX attribute or a comment in an expression, leaves the rest of the
 * runbook uncounted. And a shape that is slow with no list item or mark in
 * it, such as a long run of autolink literals (`a.b.c.`), has no count. So
 * this is a guard on the shapes measured, not a bound on the time of a parse.
 */
import type { Position } from "./configError.ts"

/**
 * The most list items a runbook may hold, nested or not: 5,000 take 0.15 s
 * to read. The repository's runbooks and docs pages hold at most 134.
 */
export const MAX_LIST_ITEMS = 5_000

/**
 * The most of the characters `[`, `*`, `~`, `|` and `_` a runbook may hold,
 * that make links, emphasis, strikethrough and tables, not counting an `_`
 * inside a word: 3,000 of them in emphasis take at most 0.35 s to read. The
 * repository's runbooks hold at most 300, and its docs pages 902.
 */
export const MAX_INLINE_MARKS = 3_000

/** What a runbook holds too many of, and where it passes the limit. */
export interface TooMuchMarkdown {
  readonly of: "listItems" | "marks"
  readonly at: Position
}

const isWord = (char: string | undefined) => char !== undefined && /\w/.test(char)

/** The marker and length of the code fence a line opens, if it does: three or more backticks or tildes, indented by spaces. */
const FENCE = /^ *(`{3,}|~{3,})(.*)$/

/**
 * How many characters of a list marker start at `at` in `text`: `-`, `+`
 * or `*`, or up to nine digits and a `.` or `)`, followed by a space, a tab
 * or the end of the line. 0 for none.
 */
function listMarkerLength(text: string, at: number): number {
  let end = at
  if (text[end] === "-" || text[end] === "+" || text[end] === "*") end++
  else {
    while (end - at < 9 && text[end] !== undefined && text[end]! >= "0" && text[end]! <= "9") end++
    if (end === at || (text[end] !== "." && text[end] !== ")")) return 0
    end++
  }
  const next = text[end]
  return next === undefined || next === " " || next === "\t" || next === "\r" ? end - at : 0
}

/**
 * How many `>` markers of quotes start `text`, each with the spaces and tabs
 * before it, no more than `most`; and where the text after them starts.
 */
function quoteMarkers(
  text: string,
  most: number,
): { readonly depth: number; readonly end: number } {
  let depth = 0
  let end = 0
  for (let at = 0; depth < most; depth++) {
    while (text[at] === " " || text[at] === "\t") at++
    if (text[at] !== ">") break
    end = ++at
  }
  return { depth, end }
}

/** The first place `source` holds more of something than a runbook may, if it does. */
export function tooMuchMarkdown(source: string): TooMuchMarkdown | undefined {
  /** The fence a line is in: what closes it, and how many quotes hold it. */
  let fence: { readonly marker: string; readonly depth: number } | undefined
  let items = 0
  let marks = 0
  let line = 0
  for (let start = 0; start <= source.length;) {
    line++
    const found = source.indexOf("\n", start)
    const text = source.slice(start, found < 0 ? source.length : found)
    start = found < 0 ? source.length + 1 : found + 1

    if (fence !== undefined) {
      const inside = quoteMarkers(text, fence.depth)
      if (inside.depth === fence.depth) {
        // A closing fence: the same character, at least as long, and nothing after it.
        const closes = FENCE.exec(text.slice(inside.end))
        if (closes !== null && closes[1]!.startsWith(fence.marker) && closes[2]!.trim() === "")
          fence = undefined
        continue
      }
      // A line without the quote's marker is no part of it, nor of the fence it held.
      fence = undefined
    }

    const quoted = quoteMarkers(text, Infinity)
    const rest = text.slice(quoted.end)
    const opens = FENCE.exec(rest)
    if (opens !== null && !(opens[1]!.startsWith("`") && opens[2]!.includes("`"))) {
      fence = { marker: opens[1]!, depth: quoted.depth }
      continue
    }

    let from = rest.length - rest.trimStart().length
    const marker = listMarkerLength(rest, from)
    if (marker > 0) {
      if (++items > MAX_LIST_ITEMS)
        return { of: "listItems", at: { line, column: quoted.end + from + 1 } }
      from += marker
    }
    for (let at = from; at < rest.length; at++) {
      const char = rest[at]
      const isMark =
        char === "[" ||
        char === "*" ||
        char === "~" ||
        char === "|" ||
        (char === "_" && !(isWord(rest[at - 1]) && isWord(rest[at + 1])))
      if (isMark && ++marks > MAX_INLINE_MARKS)
        return { of: "marks", at: { line, column: quoted.end + at + 1 } }
    }
  }
  return undefined
}
