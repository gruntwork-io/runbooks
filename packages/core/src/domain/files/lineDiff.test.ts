import { describe, expect, it } from "bun:test"
import { Arbitrary } from "effect"
import { holds, oneOf, textOf } from "../../test-utils/holds.ts"
import { diffHunks, lineDiff, lineDiffHead } from "./lineDiff.ts"

const linesOf = (text: string): ReadonlyArray<string> => {
  const lines = text.split(/\r\n|\r|\n/)
  return lines.at(-1) === "" ? lines.slice(0, -1) : lines
}

/** The most lines two texts share in order, from the whole table of their starts. */
const shared = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): number => {
  let above = Array.from({ length: b.length + 1 }, () => 0)
  for (const line of a) {
    const row = [0]
    for (const [at, other] of b.entries())
      row.push(line === other ? above[at]! + 1 : Math.max(above[at + 1]!, row[at]!))
    above = row
  }
  return above.at(-1)!
}

const text = textOf(["a", "\n", "\n", "b\n", "a\n", "c", "\r\n", "\r"], 14)
const pair = Arbitrary.map(
  Arbitrary.all([text, text, oneOf(["", "a\n\nb\nc\n".repeat(3)]), text, text]),
  ([before, after, same, beforeEnd, afterEnd]) => ({
    before: before + same + beforeEnd,
    after: after + same + afterEnd,
  }),
)

describe("a diff of two texts' lines", () => {
  it("gives both texts back, and changes the fewest lines that can", () =>
    holds(pair, { runs: 3_000, size: 40, least: { changed: 2_000 } }, ({ before, after }) => {
      const [old, now] = [linesOf(before), linesOf(after)]
      const lines = lineDiff(before, after)
      const but = (kind: string) =>
        lines.filter((line) => line.kind !== kind).map((line) => line.text)
      expect({ old: but("addition"), now: but("deletion") }).toEqual({
        old: [...old],
        now: [...now],
      })
      const changed = lines.filter((line) => line.kind !== "context").length
      expect(changed).toBe(old.length + now.length - 2 * shared(old, now))
      return changed > 0 ? "changed" : undefined
    }))

  it("has a head of its first lines, which counts them all", () =>
    holds(
      Arbitrary.all({ texts: pair, limit: oneOf([0, 1, 3, 1_000]) }),
      { runs: 1_000, size: 40, least: { cut: 400 } },
      ({ texts: { before, after }, limit }) => {
        const lines = lineDiff(before, after)
        const of = (kind: string) => lines.filter((line) => line.kind === kind).length
        expect(lineDiffHead(before, after, limit)).toEqual({
          lines: lines.slice(0, limit),
          total: lines.length,
          additions: of("addition"),
          deletions: of("deletion"),
        })
        return lines.length > limit ? "cut" : undefined
      },
    ))

  it("makes the first text the second by its hunks, each at the lines it says, however few edits it looks for", () =>
    holds(
      Arbitrary.all({ texts: pair, edits: oneOf([1_000, 0, 1, 2, 5]) }),
      { runs: 2_000, size: 40, least: { "more than one hunk": 150 } },
      ({ texts: { before, after }, edits }) => {
        const old = linesOf(before)
        const made: string[] = []
        let at = 0
        const hunks = diffHunks(before, after, edits)
        for (const { heldLine, diskLine, lines } of hunks) {
          made.push(...old.slice(at, heldLine - 1))
          at = heldLine - 1
          expect(diskLine).toBe(made.length + 1)
          for (const { kind, text: line } of lines) {
            if (kind !== "addition") expect(old[at++]).toBe(line)
            if (kind !== "deletion") made.push(line)
          }
        }
        expect([...made, ...old.slice(at)]).toEqual([...linesOf(after)])
        return hunks.length > 1 ? "more than one hunk" : undefined
      },
    ))
})
