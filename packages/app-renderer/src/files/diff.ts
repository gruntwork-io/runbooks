/**
 * How the Files panel draws a changed file's lines, as the engine gives
 * them (`RepositoryDiff`'s `Lines`): each numbered in the committed version
 * and the one on disk, and the runs of unchanged lines more than a few away
 * from a change folded, as today's panel folds them
 * (web/src/lib/unifiedDiff.ts, `buildDiffSections`).
 */
import type { DiffLine } from "@runbooks/core/protocol"

/** Unchanged lines a change shows before and after it. */
export const CONTEXT_LINES = 3

/** A line, and its number in each version it is in, from 1. */
export interface NumberedLine {
  readonly line: DiffLine
  /** In the committed version: absent for an addition. */
  readonly before?: number
  /** On disk: absent for a deletion. */
  readonly after?: number
}

/**
 * The lines as the panel draws them: each change with `CONTEXT_LINES`
 * around it, changes no more than twice that apart shown together, and
 * each run of unchanged lines between them `Folded`, `at` the file's
 * start, its end, or between two changes. A file with no change is all
 * one fold.
 */
export type DiffSection =
  | { readonly _tag: "Shown"; readonly lines: ReadonlyArray<NumberedLine> }
  | {
      readonly _tag: "Folded"
      readonly lines: ReadonlyArray<NumberedLine>
      readonly at: "start" | "between" | "end"
    }

const numbered = (lines: ReadonlyArray<DiffLine>): ReadonlyArray<NumberedLine> => {
  let before = 0
  let after = 0
  return lines.map((line) => {
    if (line.kind === "addition") return { line, after: ++after }
    if (line.kind === "deletion") return { line, before: ++before }
    return { line, before: ++before, after: ++after }
  })
}

export function diffSections(lines: ReadonlyArray<DiffLine>): ReadonlyArray<DiffSection> {
  const all = numbered(lines)
  const changes = all.flatMap(({ line }, index) => (line.kind === "context" ? [] : [index]))
  if (changes.length === 0)
    return all.length === 0 ? [] : [{ _tag: "Folded", lines: all, at: "start" }]
  const sections: DiffSection[] = []
  let next = 0
  for (let i = 0; i < changes.length; i++) {
    const first = changes[i] ?? 0
    let last = first
    while (i + 1 < changes.length && (changes[i + 1] ?? 0) <= last + 2 * CONTEXT_LINES + 1)
      last = changes[++i] ?? last
    const from = Math.max(next, first - CONTEXT_LINES)
    const to = Math.min(all.length, last + CONTEXT_LINES + 1)
    if (from > next)
      sections.push({
        _tag: "Folded",
        lines: all.slice(next, from),
        at: next === 0 ? "start" : "between",
      })
    sections.push({ _tag: "Shown", lines: all.slice(from, to) })
    next = to
  }
  if (next < all.length) sections.push({ _tag: "Folded", lines: all.slice(next), at: "end" })
  return sections
}
