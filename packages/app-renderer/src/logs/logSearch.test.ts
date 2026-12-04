import { describe, expect, it } from "bun:test"
import { DateTime } from "effect"
import type { LogLine } from "@runbooks/core/protocol"
import {
  findLogMatches,
  type LogMatch,
  matchAtOrAfter,
  matchingLines,
  matchMarks,
  MAX_MATCHES,
  queryPattern,
  startMatch,
} from "./logSearch.ts"

// Search in a run's log. Today's tests (web/src/lib/logSearch.test.ts) are
// their specification; logView.test.tsx searches from the view.

/** When the lines were taken: no test reads it. */
const AT = DateTime.makeUnsafe(0)

const lines = (...texts: string[]): ReadonlyArray<LogLine> =>
  texts.map((text) => ({ stream: "stdout", text, at: AT }))

const PLAIN = { matchCase: false, regex: false }

/** Matches as [line, start, end] triples, to read at a glance. */
const triples = (matches: ReadonlyArray<LogMatch>) => matches.map((m) => [m.line, m.start, m.end])

describe("queryPattern", () => {
  it("reads a query literally, in any case, a run of whitespace as any", () => {
    const pattern = queryPattern("main[0]  (a)", PLAIN)
    expect(pattern?.test("MAIN[0] (A)")).toBe(true)
    expect(queryPattern("   ", PLAIN)).toBeNull()
  })

  it("matches case and reads regular expressions when asked, and throws on one that doesn't parse", () => {
    expect(queryPattern("Error", { matchCase: true, regex: false })?.test("error")).toBe(false)
    expect(queryPattern("^(error|warn)", { matchCase: false, regex: true })?.test("WARN: x")).toBe(
      true,
    )
    expect(() => queryPattern("main(", { matchCase: false, regex: true })).toThrow(SyntaxError)
    // Stray escapes outside Unicode mode are taken; a bad Unicode escape is not.
    expect(queryPattern("a\\-b", { matchCase: false, regex: true })?.test("a-b")).toBe(true)
    expect(() => queryPattern("\\p{Letterz}", { matchCase: false, regex: true })).toThrow(
      SyntaxError,
    )
  })
})

describe("findLogMatches", () => {
  it("matches each line's text as it is drawn, without its colour codes", () => {
    const log = lines("\u001b[32mCreation complete\u001b[0m", "nothing here", "creation complete")
    expect(triples(findLogMatches(log, 0, queryPattern("creation", PLAIN)).matches)).toEqual([
      [0, 0, 8],
      [2, 0, 8],
    ])
  })

  it("matches the text a coloured line draws, after its backspaces", () => {
    // Drawn as "Draf! Draft".
    const log = lines("\u001b[32mDraft\b!\u001b[0m Draft")
    expect(triples(findLogMatches(log, 0, queryPattern("Draft", PLAIN)).matches)).toEqual([
      [0, 6, 11],
    ])
  })

  it("matches the line at a place, whichever line is there now", () => {
    // Today's: a progress line that replaced another. Here, a new run's line
    // at the place an earlier run's was: nothing is kept from the earlier one.
    const first = lines("10% done", "nothing")
    expect(findLogMatches(first, 0, queryPattern("done", PLAIN)).matches).toHaveLength(1)
    const replaced = [first[0]!, ...lines("20% done, done")]
    expect(triples(findLogMatches(replaced, 0, queryPattern("done", PLAIN)).matches)).toEqual([
      [0, 4, 8],
      [1, 4, 8],
      [1, 10, 14],
    ])
  })

  it("finds several matches in a line, in order, each named by its line's place in the run's log", () => {
    const { matches, capped } = findLogMatches(
      lines("a nat, a nat", "none", "nat"),
      300,
      queryPattern("nat", PLAIN),
    )
    expect(triples(matches)).toEqual([
      [300, 2, 5],
      [300, 9, 12],
      [302, 0, 3],
    ])
    expect(capped).toBe(false)
  })

  it("matches case and regular expressions when asked", () => {
    const log = lines("Error: one", "error: two", "warning: three")
    const asked = (query: string, options: typeof PLAIN) =>
      triples(findLogMatches(log, 0, queryPattern(query, options)).matches)
    expect(asked("Error", { matchCase: true, regex: false })).toEqual([[0, 0, 5]])
    expect(asked("^(error|warning)", { matchCase: false, regex: true })).toEqual([
      [0, 0, 5],
      [1, 0, 5],
      [2, 0, 7],
    ])
  })

  it("skips empty matches, which have nothing to show", () => {
    const found = findLogMatches(
      lines("aab", "b"),
      0,
      queryPattern("a*", { matchCase: false, regex: true }),
    )
    expect(triples(found.matches)).toEqual([[0, 0, 2]])
  })

  it("matches nothing without a pattern", () => {
    expect(findLogMatches(lines("anything"), 0, null)).toEqual({ matches: [], capped: false })
  })

  it(`stops at ${MAX_MATCHES} matches, and says it did`, () => {
    const found = findLogMatches(lines("x".repeat(MAX_MATCHES + 5)), 0, queryPattern("x", PLAIN))
    expect(found.matches).toHaveLength(MAX_MATCHES)
    expect(found.capped).toBe(true)
  })
})

describe("matchAtOrAfter", () => {
  const matches: LogMatch[] = [
    { line: 2, start: 0, end: 3 },
    { line: 2, start: 6, end: 9 },
    { line: 7, start: 1, end: 4 },
  ]

  it("finds the match at or after a position, else the last one", () => {
    expect(matchAtOrAfter(matches, { line: 2, start: 6 })).toBe(1)
    expect(matchAtOrAfter(matches, { line: 2, start: 1 })).toBe(1)
    expect(matchAtOrAfter(matches, { line: 0, start: 0 })).toBe(0)
    expect(matchAtOrAfter(matches, { line: 9, start: 0 })).toBe(2)
    expect(matchAtOrAfter([], { line: 0, start: 0 })).toBe(-1)
  })
})

describe("startMatch", () => {
  // Matches on lines 5, 40, 41 and 90.
  const matches: LogMatch[] = [5, 40, 41, 90].map((line) => ({ line, start: 0, end: 1 }))

  it("starts on the first match on screen", () => {
    expect(startMatch(matches, { first: 30, last: 60 })).toBe(1)
  })

  it("takes the closest match above when none is on screen", () => {
    expect(startMatch(matches, { first: 50, last: 80 })).toBe(2)
    expect(startMatch(matches, { first: 95, last: 120 })).toBe(3)
  })

  it("takes the first match below when none is on screen or above", () => {
    expect(startMatch(matches, { first: 0, last: 3 })).toBe(0)
  })

  it("starts on the last match without a view, as a log opens at its end", () => {
    expect(startMatch(matches, null)).toBe(3)
  })

  it("has no start without matches", () => {
    expect(startMatch([], { first: 0, last: 10 })).toBe(-1)
  })
})

describe("matchingLines", () => {
  it("lists each line with a match once", () => {
    const matches: LogMatch[] = [
      { line: 1, start: 0, end: 1 },
      { line: 1, start: 4, end: 5 },
      { line: 3, start: 0, end: 1 },
    ]
    expect([...matchingLines(matches)]).toEqual([1, 3])
  })
})

describe("matchMarks", () => {
  it("places each match's line as a fraction of the log", () => {
    expect(matchMarks([{ line: 0, start: 0, end: 1 }], 2, 100)).toEqual([0.25])
  })

  it("merges matches too close together to tell apart", () => {
    const matches: LogMatch[] = Array.from({ length: 1000 }, (_, line) => ({
      line,
      start: 0,
      end: 1,
    }))
    const marks = matchMarks(matches, 1000, 200)
    expect(marks.length).toBeLessThanOrEqual(201)
    expect(marks[0]).toBe(0)
    expect(marks.at(-1)).toBe(1)
  })

  it("has no marks for an empty log", () => {
    expect(matchMarks([], 0)).toEqual([])
  })
})
