import type { LogLine } from "@runbooks/core/protocol"
import { shownText } from "./ansi.ts"

export interface QueryOptions {
  readonly matchCase: boolean
  readonly regex: boolean
}

const UNICODE_ESCAPE = /(?<!\\)(?:\\\\)*\\(?:[pP]|u\{)/

export function queryPattern(query: string, { matchCase, regex }: QueryOptions): RegExp | null {
  if (!query.trim()) return null
  const flags = matchCase ? "g" : "gi"
  if (regex) {
    try {
      return new RegExp(query, `${flags}u`)
    } catch (error) {
      if (UNICODE_ESCAPE.test(query)) throw error
      return new RegExp(query, flags)
    }
  }
  const source = query.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&").replace(/\s+/g, "\\s+")
  return new RegExp(source, `${flags}u`)
}

export interface LogPosition {
  readonly line: number
  readonly start: number
}

export interface LogMatch extends LogPosition {
  readonly end: number
}

export const MAX_MATCHES = 10_000

export interface Found {
  readonly matches: ReadonlyArray<LogMatch>
  readonly capped: boolean
}

export const NOTHING_FOUND: Found = { matches: [], capped: false }

export function findLogMatches(
  lines: ReadonlyArray<LogLine>,
  first: number,
  pattern: RegExp | null,
): Found {
  if (pattern === null) return NOTHING_FOUND
  const matches: LogMatch[] = []
  for (const [index, { text }] of lines.entries()) {
    for (const match of shownText(text).matchAll(pattern)) {
      if (!match[0]) continue
      if (matches.length === MAX_MATCHES) return { matches, capped: true }
      matches.push({ line: first + index, start: match.index, end: match.index + match[0].length })
    }
  }
  return { matches, capped: false }
}

export function matchAtOrAfter(matches: ReadonlyArray<LogMatch>, anchor: LogPosition): number {
  if (matches.length === 0) return -1
  const index = matches.findIndex(
    (m) => m.line > anchor.line || (m.line === anchor.line && m.start >= anchor.start),
  )
  return index < 0 ? matches.length - 1 : index
}

export interface LineSpan {
  readonly first: number
  readonly last: number
}

export function startMatch(matches: ReadonlyArray<LogMatch>, view: LineSpan | null): number {
  if (matches.length === 0) return -1
  if (view === null) return matches.length - 1
  let above = -1
  for (const [i, m] of matches.entries()) {
    if (m.line < view.first) above = i
    else return m.line <= view.last || above < 0 ? i : above
  }
  return above
}

export function matchingLines(matches: ReadonlyArray<LogMatch>): ReadonlySet<number> {
  return new Set(matches.map(({ line }) => line))
}

export function matchMarks(
  matches: ReadonlyArray<LogMatch>,
  lineCount: number,
  marks = 200,
): ReadonlyArray<number> {
  if (lineCount === 0) return []
  const buckets = new Set<number>()
  for (const { line } of matches) buckets.add(Math.round(((line + 0.5) / lineCount) * marks))
  return [...buckets].map((bucket) => bucket / marks)
}
