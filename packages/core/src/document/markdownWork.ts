/**
 * What a runbook's markdown may hold before reading it takes longer than a
 * runbook is given. micromark and mdast resolve a list's items, a link's
 * brackets, emphasis and a table's rows with work that grows with the
 * square of their number: 60,000 list items took 5.1 s, 16,000 nested `[`
 * 4.4 s, and a table of 16,000 rows 3.5 s, all under the 256 KiB a runbook
 * may be. A pass over the text counts them, and the parse refuses a runbook
 * that holds more than the limits, before it reads it.
 *
 * micromark also reads the quotes and list items one line opens with work
 * that grows with the square of their number: a line of 16,000 `- ` took
 * 18.5 s, and of 120,000 `>` 18.2 s, before the tree was refused as nested
 * too deep. So the pass counts each quote and list item a line opens at its
 * start, a list item as two levels, its list and itself, and refuses a line
 * that opens more than a runbook may nest, as the parse would.
 *
 * A fenced code block holds no markdown to resolve, so a runbook's lines in
 * one are not counted (`FencedCode`). A line is read after the `>` markers
 * of the quotes that hold it, and a fence in a quote ends where the quote
 * does. A fence may be indented as far as it likes, as MDX reads no
 * indented code. A fence in a list item ends where the item does, at a line
 * indented less than the item's text, and that line is no less indented
 * than the fence is, so a line indented less than its fence may be one the
 * fence does not hold. The pass cannot tell whether the fence's container
 * ended there, and a wrong guess would skip text micromark reads as
 * markdown, so from that line on it counts every line, fenced or not.
 *
 * A text read as plain markdown (CommonMark), such as a pull request's
 * description in a preview, counts every line. There four spaces before
 * three backticks are indented code, no fence, and a fence in a list item
 * ends with the item, so a line taken for code can be markdown to the
 * parser: such a text took 2 to 15 s to read with its marks skipped.
 *
 * Two things are not caught. A line that is text to micromark and a fence
 * here, in a JSX attribute or a comment in an expression, leaves the rest of
 * the runbook uncounted. And a shape that is slow with no list item or mark
 * in it, such as a long run of autolink literals (`a.b.c.`), has no count.
 * So this is a guard on the shapes measured, not a bound on the time of a
 * parse.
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

/**
 * How the lines of a fenced code block are read: `skipped`, as a runbook's
 * MDX holds no markdown there, or `counted`, for a text the parser reads as
 * plain markdown, where a line taken for code can be markdown.
 */
export type FencedCode = "skipped" | "counted"

/** What a runbook holds too many of, and where it passes the limit. */
export interface TooMuchMarkdown {
  readonly of: "listItems" | "marks"
  readonly at: Position
}

/** The quote or list item where a line first opens more levels than a runbook may nest. */
export interface NestedTooDeep {
  readonly of: "nesting"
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

/**
 * The column where `text` has its first character that is not a space, tab
 * or carriage return, at or after `from`, a tab counting to the next
 * multiple of four. Infinity when the rest of the line is blank, which no
 * line is indented less than.
 */
function contentColumn(text: string, from: number): number {
  let column = 0
  for (let at = 0; at < text.length; at++) {
    const char = text[at]
    if (at >= from && char !== " " && char !== "\t" && char !== "\r") return column
    column = char === "\t" ? column + 4 - (column % 4) : column + 1
  }
  return Infinity
}

/**
 * Where a thematic break that ends `text` starts, if one does: three or
 * more of one of `-`, `*` and `_`, with spaces and tabs between and after
 * them. A list marker there starts the break, not a list.
 */
function thematicBreakFrom(text: string): number | undefined {
  let from = text.length
  let char: string | undefined
  let count = 0
  for (; from > 0; from--) {
    const before = text[from - 1]
    if (before === " " || before === "\t" || before === "\r") continue
    if (char === undefined && (before === "-" || before === "*" || before === "_")) char = before
    if (before !== char) break
    count++
  }
  return count >= 3 ? from : undefined
}

/**
 * The first place `source` holds more of something than a runbook may, if
 * it does, or where a line opens more quotes and list items than
 * `mostLevels`, the levels a runbook may nest. `fencedCode` says whether the
 * lines of a fenced code block count.
 */
export function tooMuchMarkdown(
  source: string,
  mostLevels: number,
  fencedCode: FencedCode,
): TooMuchMarkdown | NestedTooDeep | undefined {
  /** The fence a line is in: what closes it, how many quotes hold it, and where its text starts in the line. */
  let fence:
    | { readonly marker: string; readonly depth: number; readonly column: number }
    | undefined
  /** Whether a fence's lines are skipped. Turns off for good at a line the fence may not hold. */
  let skipsFences = fencedCode === "skipped"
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
        if (closes !== null && closes[1]!.startsWith(fence.marker) && closes[2]!.trim() === "") {
          fence = undefined
          continue
        }
        if (contentColumn(text, inside.end) >= fence.column) continue
        // Indented less than the fence: the list item that held it may have ended here.
        skipsFences = false
      }
      // A line without the quote's marker is no part of it, nor of the fence it held.
      fence = undefined
    }

    const quoted = quoteMarkers(text, mostLevels + 1)
    if (quoted.depth > mostLevels) return { of: "nesting", at: { line, column: quoted.end } }
    const rest = text.slice(quoted.end)
    const opens = FENCE.exec(rest)
    if (skipsFences && opens !== null && !(opens[1]!.startsWith("`") && opens[2]!.includes("`"))) {
      fence = {
        marker: opens[1]!,
        depth: quoted.depth,
        column: contentColumn(text, quoted.end),
      }
      continue
    }

    // The quotes and list items the line opens after its first quotes.
    const breakFrom = thematicBreakFrom(rest)
    let levels = quoted.depth
    let from = 0
    let thematicBreak = false
    for (;;) {
      while (rest[from] === " " || rest[from] === "\t") from++
      const starts = from
      if (rest[from] === ">") {
        levels += 1
        from++
      } else {
        if (breakFrom !== undefined && from >= breakFrom) {
          thematicBreak = true
          break
        }
        const marker = listMarkerLength(rest, from)
        if (marker === 0) break
        if (++items > MAX_LIST_ITEMS)
          return { of: "listItems", at: { line, column: quoted.end + from + 1 } }
        levels += 2
        from += marker
      }
      if (levels > mostLevels)
        return { of: "nesting", at: { line, column: quoted.end + starts + 1 } }
    }
    // A thematic break holds no text, so its characters make no emphasis.
    if (thematicBreak) continue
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
