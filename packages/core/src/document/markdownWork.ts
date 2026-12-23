import type { Position } from "./configError.ts"

export const MAX_LIST_ITEMS = 5_000
export const MAX_INLINE_MARKS = 3_000

/** Plain markdown reads a fence indented four spaces as code, and the lines after as markdown. */
export type FencedCode = "skipped" | "counted"

export interface TooMuchMarkdown {
  readonly of: "listItems" | "marks"
  readonly at: Position
}

export interface NestedTooDeep {
  readonly of: "nesting"
  readonly at: Position
}

const isWord = (char: string | undefined) => char !== undefined && /\w/.test(char)

/** Any indent: MDX reads no indented code, so a fence may be indented as far as it likes. */
const FENCE = /^ *(`{3,}|~{3,})(.*)$/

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

function contentColumn(text: string, from: number): number {
  let column = 0
  for (let at = 0; at < text.length; at++) {
    const char = text[at]
    if (at >= from && char !== " " && char !== "\t" && char !== "\r") return column
    column = char === "\t" ? column + 4 - (column % 4) : column + 1
  }
  return Infinity
}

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

export interface MarkdownWork {
  readonly items: number
  readonly marks: number
  readonly over: TooMuchMarkdown | NestedTooDeep | undefined
}

export const tooMuchMarkdown = (
  source: string,
  mostLevels: number,
  fencedCode: FencedCode,
): MarkdownWork["over"] => markdownWork(source, mostLevels, fencedCode).over

/** micromark and mdast take quadratic time in list items, brackets, emphasis and tables, and micromark in a line's quotes. */
export function markdownWork(
  source: string,
  mostLevels: number,
  fencedCode: FencedCode,
): MarkdownWork {
  const ended = (over: MarkdownWork["over"]): MarkdownWork => ({ items, marks, over })
  let fence:
    | { readonly marker: string; readonly depth: number; readonly column: number }
    | undefined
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
        const closes = FENCE.exec(text.slice(inside.end))
        if (closes !== null && closes[1]!.startsWith(fence.marker) && closes[2]!.trim() === "") {
          fence = undefined
          continue
        }
        if (contentColumn(text, inside.end) >= fence.column) continue
        // A fence in a list item ends with the item, so a line indented less may be outside it.
        skipsFences = false
      }
      fence = undefined
    }

    const quoted = quoteMarkers(text, mostLevels + 1)
    if (quoted.depth > mostLevels) return ended({ of: "nesting", at: { line, column: quoted.end } })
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
          return ended({ of: "listItems", at: { line, column: quoted.end + from + 1 } })
        levels += 2
        from += marker
      }
      if (levels > mostLevels)
        return ended({ of: "nesting", at: { line, column: quoted.end + starts + 1 } })
    }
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
        return ended({ of: "marks", at: { line, column: quoted.end + at + 1 } })
    }
  }
  return ended(undefined)
}
