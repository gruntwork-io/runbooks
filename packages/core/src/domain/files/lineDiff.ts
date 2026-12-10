import type { DiffHunk, DiffLine } from "../../engine/protocol.ts"

const MAX_EDIT_LENGTH = 1000

const CONTEXT_LINES = 3

interface Op {
  readonly kind: DiffLine["kind"]
  readonly text: string
}

function linesOf(text: string): ReadonlyArray<string> {
  const lf = text.replace(/\r\n?/g, "\n")
  return lf === "" ? [] : lf.replace(/\n$/, "").split("\n")
}

export function diffHunks(
  held: string,
  disk: string,
  maxEditLength: number = MAX_EDIT_LENGTH,
): ReadonlyArray<DiffHunk> {
  const ops = diffLines(linesOf(held), linesOf(disk), maxEditLength)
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

export function lineDiff(before: string, after: string): ReadonlyArray<DiffLine> {
  return diffLines(linesOf(before), linesOf(after), MAX_EDIT_LENGTH)
}

export interface LineDiffHead {
  readonly lines: ReadonlyArray<DiffLine>
  readonly total: number
  readonly additions: number
  readonly deletions: number
}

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

interface ChangedPart {
  readonly start: number
  readonly heldEnd: number
  readonly middle: ReadonlyArray<Op>
}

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

function myers(
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>,
  maxEditLength: number,
): ReadonlyArray<Op> | undefined {
  const n = a.length
  const m = b.length
  const max = Math.min(n + m, maxEditLength)
  const offset = max + 1
  const v = new Int32Array(2 * max + 3)
  const trace: Int32Array[] = []
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice(offset - d - 1, offset + d + 2))
    for (let k = -d; k <= d; k += 2) {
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
