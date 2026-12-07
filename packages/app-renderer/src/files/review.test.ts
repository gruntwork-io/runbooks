import { describe, expect, it } from "bun:test"
import type { GeneratedFile } from "@runbooks/core/protocol"
import {
  firstChange,
  foldersHolding,
  lastChange,
  scrolledPast,
  summaryText,
  unmarked,
} from "./review.ts"

const hashOf = (letter: string) => letter.repeat(64)
const file = (path: string, hash?: string): GeneratedFile => ({
  path,
  size: 1,
  content: { _tag: "Text", text: "x" },
  ...(hash === undefined ? {} : { hash }),
  review: { _tag: "Added" },
})

describe("what the panel says of the review marks", () => {
  it("finds each folder holding a changed file, at any depth", () => {
    expect(Array.from(foldersHolding(["a/b/c.txt", "a/d.txt", "e.txt"]))).toEqual(["a", "a/b"])
  })

  it("drops the marks of the files reviewed with the hash the engine gave, or none when it gave none", () => {
    const generated = {
      folder: "/g",
      files: [file("a", hashOf("a")), file("b", hashOf("b")), file("c"), file("d", hashOf("d"))],
    }
    const after = unmarked(generated, [
      { path: "a", hash: hashOf("a") },
      // Changed since: it keeps its mark.
      { path: "b", hash: hashOf("x") },
      { path: "c" },
    ])
    expect(after.files.map(({ path, review }) => [path, review?._tag])).toEqual([
      ["a", undefined],
      ["b", "Added"],
      ["c", undefined],
      ["d", "Added"],
    ])
  })

  it("sums up a change, and finds its first line", () => {
    const lines = { additions: 2, deletions: 1, changed: [{ from: 4, to: 5 }], removedBefore: [3] }
    expect(summaryText({ _tag: "Added" })).toBe("Added")
    expect(summaryText({ _tag: "Modified" })).toBe("Modified")
    expect(summaryText({ _tag: "Modified", lines })).toBe("Modified +2 -1")
    expect(firstChange({ _tag: "Modified", lines })).toBe(3)
    expect(firstChange({ _tag: "Modified", lines: { ...lines, removedBefore: [] } })).toBe(4)
    expect(firstChange({ _tag: "Modified" })).toBeUndefined()
    expect(firstChange({ _tag: "Added" })).toBeUndefined()
  })

  it("finds a change's last line: a changed one, or one removed lines stood before, the end too", () => {
    const lines = { additions: 2, deletions: 1, changed: [{ from: 4, to: 5 }], removedBefore: [3] }
    expect(lastChange({ _tag: "Modified", lines })).toBe(5)
    expect(lastChange({ _tag: "Modified", lines: { ...lines, removedBefore: [3, 9] } })).toBe(9)
    expect(lastChange({ _tag: "Modified", lines: { ...lines, changed: [] } })).toBe(3)
    expect(lastChange({ _tag: "Modified" })).toBeUndefined()
    expect(lastChange({ _tag: "Added" })).toBeUndefined()
    expect(lastChange(undefined)).toBeUndefined()
  })
})

describe("the files a scroll down goes past", () => {
  const ends = new Map([
    ["a.tf", 100],
    ["b.tf", 300],
    ["c.tf", 500],
  ])
  const scroll = (from: number, to: number) => scrolledPast(ends, { from, to })

  it("are those whose end crossed the top of the panel", () => {
    expect(scroll(0, 99)).toEqual([])
    expect(scroll(99, 300)).toEqual(["a.tf", "b.tf"])
    expect(scroll(300, 500)).toEqual(["c.tf"])
  })

  it("leave out files already past, and are none for a scroll up", () => {
    expect(scroll(100, 200)).toEqual([])
    expect(scroll(400, 0)).toEqual([])
  })
})
