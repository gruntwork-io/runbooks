/**
 * Search in a run's log, as today's log view searches it
 * (web/src/lib/logSearch.ts): over each line's text as the view draws it
 * (`shownText`), colours and backspaces applied, so the count covers every
 * line the view holds, whatever is on screen.
 * Lines are named by their place in the run's log (`LogPage.offset` on),
 * so a match keeps its place while lines arrive or older ones are dropped.
 */
import type { LogLine } from "@runbooks/core/protocol"
import { shownText } from "./ansi.ts"

/** How a query matches: today's log search's toggles. */
export interface QueryOptions {
  /** Match upper and lower case exactly. */
  readonly matchCase: boolean
  /** Read the query as a regular expression. */
  readonly regex: boolean
}

/**
 * A \p{…}, \P{…} or \u{…} escape (not an escaped backslash before one),
 * which means something else outside Unicode mode: \p{L} matches "p{L}".
 */
const UNICODE_ESCAPE = /(?<!\\)(?:\\\\)*\\(?:[pP]|u\{)/

/**
 * The global pattern for `query`, or null for a blank one. By default it is
 * case-insensitive and reads every character literally, except that a run
 * of whitespace matches any run of whitespace. With `regex`, a query that
 * doesn't parse throws a SyntaxError.
 */
export function queryPattern(query: string, { matchCase, regex }: QueryOptions): RegExp | null {
  if (!query.trim()) return null
  const flags = matchCase ? "g" : "gi"
  if (regex) {
    // Unicode mode reads \p{…} and characters outside the BMP; the older
    // syntax also takes the stray escapes and braces people type, like \- or {.
    // A query with an escape only Unicode mode has stays there, so a mistake
    // in one, like \p{Letterz}, is an error, not a search for other text.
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

/** A place in a run's log: a line's place in it, and an offset in the line's text. */
export interface LogPosition {
  readonly line: number
  readonly start: number
}

/** A match in a run's log, from `start` to `end` of its line's text. */
export interface LogMatch extends LogPosition {
  readonly end: number
}

/**
 * The matches a search keeps. A pattern that matches nearly every character
 * of a full log would find millions, each drawn on the page; past this
 * many the count says "or more".
 */
export const MAX_MATCHES = 10_000

/** What a search found: its matches, in order, and whether it stopped at `MAX_MATCHES`. */
export interface Found {
  readonly matches: ReadonlyArray<LogMatch>
  readonly capped: boolean
}

export const NOTHING_FOUND: Found = { matches: [], capped: false }

/**
 * Every match of `pattern` (a global RegExp) in the text `lines` draw, the
 * first of which is line `first` of the run's log, up to `MAX_MATCHES`. An empty match, such
 * as one for `^` or `x*`, is skipped: there is nothing to show.
 */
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

/**
 * The index of the first match at or after `anchor`, so a search carries on
 * from its current match; past every match, the last one, which is the
 * closest. -1 without matches.
 */
export function matchAtOrAfter(matches: ReadonlyArray<LogMatch>, anchor: LogPosition): number {
  if (matches.length === 0) return -1
  const index = matches.findIndex(
    (m) => m.line > anchor.line || (m.line === anchor.line && m.start >= anchor.start),
  )
  return index < 0 ? matches.length - 1 : index
}

/** The first and last lines on screen in a log view. */
export interface LineSpan {
  readonly first: number
  readonly last: number
}

/**
 * Where a new search starts: the first match on screen, else the closest one
 * above the screen, since a log is mostly read from its end; else the first
 * one below. Without `view` (nothing laid out yet) that is the last match: a
 * log view opens at its end. -1 without matches.
 */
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

/** The lines with a match, each once, in order. */
export function matchingLines(matches: ReadonlyArray<LogMatch>): ReadonlySet<number> {
  return new Set(matches.map(({ line }) => line))
}

/**
 * Where the matches fall in a log of `lineCount` lines, the first line 0,
 * as fractions of its height. Matches close together share a mark, so
 * there are at most `marks` + 1 of them however many matches there are.
 */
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
