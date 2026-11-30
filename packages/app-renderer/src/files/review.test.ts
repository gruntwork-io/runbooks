import { describe, expect, it } from "bun:test"
import type { GeneratedFile } from "@runbooks/core/protocol"
import { firstChange, foldersHolding, summaryText, unmarked } from "./review.ts"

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
})
