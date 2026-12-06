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
 * counted. A fence is read as CommonMark reads one at the top of a line:
 * another that a list or a quote holds is counted, which counts too much.
 * A text that reads as a fence here and not to micromark, such as one inside
 * an HTML block, is left uncounted, so this is a guard on the shapes
 * measured, not a bound on the time of a parse.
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

/** The marker and length of the code fence a line opens, if it does: three or more backticks or tildes, indented at most 3. */
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/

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

/** The first place `source` holds more of something than a runbook may, if it does. */
export function tooMuchMarkdown(source: string): TooMuchMarkdown | undefined {
  let fence: string | undefined
  let items = 0
  let marks = 0
  let line = 0
  for (let start = 0; start <= source.length;) {
    line++
    const found = source.indexOf("\n", start)
    const text = source.slice(start, found < 0 ? source.length : found)
    start = found < 0 ? source.length + 1 : found + 1

    const opens = FENCE.exec(text)
    if (fence !== undefined) {
      // A closing fence: the same character, at least as long, and nothing after it.
      if (opens !== null && opens[1]!.startsWith(fence) && opens[2]!.trim() === "")
        fence = undefined
      continue
    }
    if (opens !== null && !(opens[1]!.startsWith("`") && opens[2]!.includes("`"))) {
      fence = opens[1]![0]!.repeat(opens[1]!.length)
      continue
    }

    let from = text.length - text.trimStart().length
    const marker = listMarkerLength(text, from)
    if (marker > 0) {
      if (++items > MAX_LIST_ITEMS) return { of: "listItems", at: { line, column: from + 1 } }
      from += marker
    }
    for (let at = from; at < text.length; at++) {
      const char = text[at]
      const isMark =
        char === "[" ||
        char === "*" ||
        char === "~" ||
        char === "|" ||
        (char === "_" && !(isWord(text[at - 1]) && isWord(text[at + 1])))
      if (isMark && ++marks > MAX_INLINE_MARKS) return { of: "marks", at: { line, column: at + 1 } }
    }
  }
  return undefined
}
