import type { DiffLine } from "@runbooks/core/protocol"

export const CONTEXT_LINES = 3

export interface NumberedLine {
  readonly line: DiffLine
  readonly before?: number
  readonly after?: number
}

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
