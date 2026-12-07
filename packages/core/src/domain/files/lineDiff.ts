/**
 * The line diff of two texts, in hunks with a few lines of context
 * (`diffHunks`), or every line of both (`lineDiff`, `lineDiffHead`): what a
 * changed file shows, in the files a block names, a repository's changes
 * and the files a run gave. Pure, and it loads nothing but the protocol's
 * types, so a block's code may use it, as the files it reads are no I/O.
 *
 * The line diff is Myers' algorithm, ported from the app's
 * `web/src/lib/unifiedDiff.ts`, with the same bound on the edits it
 * searches for.
 */
import type { DiffHunk, DiffLine } from "../../engine/protocol.ts"

/**
 * Most deleted plus inserted lines the line diff searches for. Myers'
 * algorithm takes O((N+M)·D) time and O(D²) memory for D edits, so an
 * unbounded search on a large rewrite would hold the engine. Past it, the
 * changed region is all deletions followed by all additions.
 */
const MAX_EDIT_LENGTH = 1000

/** Lines of context a hunk shows before and after a change. */
const CONTEXT_LINES = 3

interface Op {
  readonly kind: DiffLine["kind"]
  readonly text: string
}

/**
 * A file's lines, as `readline` ends them: at `\n`, `\r\n` or a lone `\r`,
 * without the ending, the final one included. An empty text has none, so
 * texts that differ only in line endings or a final newline have the same.
 */
function linesOf(text: string): ReadonlyArray<string> {
  const lf = text.replace(/\r\n?/g, "\n")
  return lf === "" ? [] : lf.replace(/\n$/, "").split("\n")
}

/**
 * The hunks between `held`, the text the session holds, and `disk`: each
 * change with `CONTEXT_LINES` around it, changes no more than twice that
 * apart in one hunk. None when their lines are the same.
 */
export function diffHunks(
  held: string,
  disk: string,
  maxEditLength: number = MAX_EDIT_LENGTH,
): ReadonlyArray<DiffHunk> {
  const ops = diffLines(linesOf(held), linesOf(disk), maxEditLength)
  // Where each op is in each text, from 1.
  const heldAt: number[] = []
  const diskAt: number[] = []
  let heldLine = 1
  let diskLine = 1
  for (const op of ops) {
    heldAt.push(heldLine)
    diskAt.push(diskLine)
    if (op.kind !== "addition") heldLine++
    if (op.kind !== "deletion") diskLine++
  }
  // Each run of changes no more than twice the context apart, by its first and last op.
  const groups: Array<{ readonly first: number; last: number }> = []
  ops.forEach((op, index) => {
    if (op.kind === "context") return
    const group = groups.at(-1)
    if (group !== undefined && index - group.last <= 2 * CONTEXT_LINES + 1) group.last = index
    else groups.push({ first: index, last: index })
  })
  return groups.flatMap(({ first, last }) => {
    const from = Math.max(0, first - CONTEXT_LINES)
    const [line, ...rest] = ops.slice(from, last + CONTEXT_LINES + 1)
    return line === undefined
      ? []
      : [{ heldLine: heldAt[from] ?? 1, diskLine: diskAt[from] ?? 1, lines: [line, ...rest] }]
  })
}

/**
 * Every line of `before` and of `after`, in order, as the line diff finds
 * them: context in both, deletions only in `before`, additions only in
 * `after`. What a repository's changed file shows (`RepositoryDiff`).
 */
export function lineDiff(before: string, after: string): ReadonlyArray<DiffLine> {
  return diffLines(linesOf(before), linesOf(after), MAX_EDIT_LENGTH)
}

/** The first lines of a line diff, and what the whole of it holds. */
export interface LineDiffHead {
  /** The first `limit` lines of `lineDiff(before, after)`. */
  readonly lines: ReadonlyArray<DiffLine>
  /** How many lines `lineDiff(before, after)` has. */
  readonly total: number
  /** How many of them are additions, and how many deletions. */
  readonly additions: number
  readonly deletions: number
}

/**
 * The first `limit` lines of `lineDiff(before, after)`, with the counts of
 * all of it. A file of half a million lines with one changed line holds
 * half a million lines the same, which it never makes lines of: only those
 * the head holds.
 */
export function lineDiffHead(before: string, after: string, limit: number): LineDiffHead {
  const held = linesOf(before)
  const { start, heldEnd, middle } = changedPart(held, linesOf(after), MAX_EDIT_LENGTH)
  const lines: DiffLine[] = []
  const take = (line: DiffLine) => {
    if (lines.length < limit) lines.push(line)
  }
  for (let at = 0; at < start && lines.length < limit; at++)
    take({ kind: "context", text: held[at] ?? "" })
  for (const op of middle) take(op)
  for (let at = heldEnd; at < held.length && lines.length < limit; at++)
    take({ kind: "context", text: held[at] ?? "" })
  return {
    lines,
    total: start + middle.length + (held.length - heldEnd),
    additions: middle.filter((op) => op.kind === "addition").length,
    deletions: middle.filter((op) => op.kind === "deletion").length,
  }
}

/** The lines of two texts that differ: the same lines at the start and the end are not in it. */
interface ChangedPart {
  /** How many lines at the start of both are the same, and where the same lines at the end of `held` begin. */
  readonly start: number
  readonly heldEnd: number
  /** The changes between them, in order. */
  readonly middle: ReadonlyArray<Op>
}

/**
 * Where `held` and `disk` differ: the common prefix and suffix are always
 * equal lines, and trimming them keeps the search small for the usual
 * localized edit to a large file.
 */
function changedPart(
  held: ReadonlyArray<string>,
  disk: ReadonlyArray<string>,
  maxEditLength: number,
): ChangedPart {
  let start = 0
  while (start < held.length && start < disk.length && held[start] === disk[start]) start++
  let heldEnd = held.length
  let diskEnd = disk.length
  while (heldEnd > start && diskEnd > start && held[heldEnd - 1] === disk[diskEnd - 1]) {
    heldEnd--
    diskEnd--
  }
  const heldMiddle = held.slice(start, heldEnd)
  const diskMiddle = disk.slice(start, diskEnd)
  const middle = myers(heldMiddle, diskMiddle, maxEditLength) ?? [
    ...heldMiddle.map((text): Op => ({ kind: "deletion", text })),
    ...diskMiddle.map((text): Op => ({ kind: "addition", text })),
  ]
  return { start, heldEnd, middle }
}

/**
 * A minimal line diff (Myers). Within each changed region, deletions come
 * before additions. A region that needs more than `maxEditLength` edits is
 * all deletions, then all additions.
 */
function diffLines(
  held: ReadonlyArray<string>,
  disk: ReadonlyArray<string>,
  maxEditLength: number,
): ReadonlyArray<Op> {
  const { start, heldEnd, middle } = changedPart(held, disk, maxEditLength)
  return [
    ...held.slice(0, start).map((text): Op => ({ kind: "context", text })),
    ...middle,
    ...held.slice(heldEnd).map((text): Op => ({ kind: "context", text })),
  ]
}

/** Myers' O(ND) diff. Undefined if it needs more than `maxEditLength` edits. */
function myers(
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>,
  maxEditLength: number,
): ReadonlyArray<Op> | undefined {
  const n = a.length
  const m = b.length
  const max = Math.min(n + m, maxEditLength)
  // v[offset + k] is the furthest x reached on diagonal k (where y = x - k).
  const offset = max + 1
  const v = new Int32Array(2 * max + 3)
  // trace[d] is v for diagonals -d-1..d+1 as it stood before step d: all the
  // backtrack needs to recover the edit taken at step d.
  const trace: Int32Array[] = []
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice(offset - d - 1, offset + d + 2))
    for (let k = -d; k <= d; k += 2) {
      // Move down from diagonal k+1 (an addition) or right from k-1 (a
      // deletion), whichever got further, then follow any run of equal lines.
      const fromAbove = v[offset + k + 1] ?? 0
      const fromLeft = v[offset + k - 1] ?? 0
      let x = k === -d || (k !== d && fromLeft < fromAbove) ? fromAbove : fromLeft + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
      }
      v[offset + k] = x
      if (x >= n && y >= m) return backtrack(a, b, trace)
    }
  }
  return undefined
}

function backtrack(
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>,
  trace: ReadonlyArray<Int32Array>,
): ReadonlyArray<Op> {
  const ops: Op[] = []
  let x = a.length
  let y = b.length
  // The walk retraces the path `myers` found, so every diagonal it reads is
  // within trace[d] and x, y stay within a and b.
  for (let d = trace.length - 1; d >= 0; d--) {
    const v = trace[d] ?? new Int32Array()
    const at = (k: number) => v[k + d + 1] ?? 0
    const k = x - y
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1
    const prevX = at(prevK)
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      x--
      y--
      ops.push({ kind: "context", text: a[x] ?? "" })
    }
    if (d > 0) {
      if (x === prevX) {
        y--
        ops.push({ kind: "addition", text: b[y] ?? "" })
      } else {
        x--
        ops.push({ kind: "deletion", text: a[x] ?? "" })
      }
    }
  }
  return ops.reverse()
}
