import { describe, expect, it } from "bun:test"
import type { DiffLine } from "@runbooks/core/protocol"
import { diffSections } from "./diff.ts"

const context = (text: string): DiffLine => ({ kind: "context", text })
const deletion = (text: string): DiffLine => ({ kind: "deletion", text })
const addition = (text: string): DiffLine => ({ kind: "addition", text })

/** Lines `from` to `to` of an unchanged file, each its number. */
const unchanged = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => context(String(from + i)))

/** Each section's tag, and its lines' texts. */
const shape = (lines: ReadonlyArray<DiffLine>) =>
  diffSections(lines).map((section) => [
    section._tag === "Folded" ? `Folded ${section.at}` : "Shown",
    section.lines.map(({ line }) => line.text),
  ])

describe("a changed file's lines as the panel draws them", () => {
  it("numbers each line in the versions it is in", () => {
    const [shown] = diffSections([
      context("a"),
      deletion("b"),
      addition("B"),
      addition("C"),
      context("d"),
    ])
    expect(shown?.lines.map(({ before, after }) => [before, after])).toEqual([
      [1, 1],
      [2, undefined],
      [undefined, 2],
      [undefined, 3],
      [3, 4],
    ])
  })

  it("shows three unchanged lines either side of a change, and folds the rest at the start and the end", () => {
    const lines = [...unchanged(1, 5), deletion("x"), addition("y"), ...unchanged(6, 12)]
    expect(shape(lines)).toEqual([
      ["Folded start", ["1", "2"]],
      ["Shown", ["3", "4", "5", "x", "y", "6", "7", "8"]],
      ["Folded end", ["9", "10", "11", "12"]],
    ])
  })

  it("shows changes up to six unchanged lines apart together, and folds a longer run between them", () => {
    const together = [addition("a"), ...unchanged(1, 6), addition("b")]
    expect(shape(together)).toEqual([["Shown", ["a", ...unchanged(1, 6).map((l) => l.text), "b"]]])
    const apart = [addition("a"), ...unchanged(1, 8), addition("b")]
    expect(shape(apart)).toEqual([
      ["Shown", ["a", "1", "2", "3"]],
      ["Folded between", ["4", "5"]],
      ["Shown", ["6", "7", "8", "b"]],
    ])
  })

  it("is one fold for a file with no change, and nothing for no lines", () => {
    expect(shape(unchanged(1, 2))).toEqual([["Folded start", ["1", "2"]]])
    expect(diffSections([])).toEqual([])
  })

  it("shows a file of only additions whole", () => {
    expect(shape([addition("new file")])).toEqual([["Shown", ["new file"]]])
  })
})
