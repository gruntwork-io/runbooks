import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { type GeneratedFile, GeneratedFiles } from "../../engine/protocol.ts"
import { hashOf } from "./generated.ts"
import {
  emptyReview,
  MAX_REVIEWED_CHARS,
  markGenerated,
  type ReviewState,
  reviewFiles,
  reviewLines,
} from "./review.ts"

const FOLDER = "/work/s1/generated"

/** A text file as the engine reads it. */
const text = (path: string, of: string): GeneratedFile => ({
  path,
  size: of.length,
  content: { _tag: "Text", text: of },
  hash: hashOf(of),
})

/** What the engine gives of `files`, marked, and the state after. */
const mark = (state: ReviewState, files: ReadonlyArray<GeneratedFile>, truncated = false) =>
  markGenerated(state, { folder: FOLDER, files, ...(truncated ? { truncated: true } : {}) })

/** Each file's path and its mark. */
const marks = (state: ReviewState, files: ReadonlyArray<GeneratedFile>) =>
  mark(state, files).generated.files.map(({ path, review }) => [path, review])

/** The state once `files` are given and the person reviewed each as given. */
const reviewedAll = (files: ReadonlyArray<GeneratedFile>, from = emptyReview) => {
  const given = mark(from, files).state
  return reviewFiles(
    given,
    files.map(({ path, hash }) => (hash === undefined ? { path } : { path, hash })),
  )
}

describe("the lines a file changed by", () => {
  it("are each run of lines added or changed, as the file is now, and the lines removed lines stood before", () => {
    expect(reviewLines("a\nb\nc\n", "a\nB\nc\n")).toEqual({
      additions: 1,
      deletions: 1,
      changed: [{ from: 2, to: 2 }],
      removedBefore: [],
    })
    expect(reviewLines("a\nd\n", "a\nb\nc\nd\ne\n")).toEqual({
      additions: 3,
      deletions: 0,
      changed: [
        { from: 2, to: 3 },
        { from: 5, to: 5 },
      ],
      removedBefore: [],
    })
    // Removed before line 2, and at the end: one past the last line.
    expect(reviewLines("a\nx\nb\nc\ny\n", "a\nb\nc\n")).toEqual({
      additions: 0,
      deletions: 2,
      changed: [],
      removedBefore: [2, 4],
    })
  })

  it("are none for a change of line endings or of the final newline", () => {
    expect(reviewLines("a\nb\n", "a\r\nb")).toEqual({
      additions: 0,
      deletions: 0,
      changed: [],
      removedBefore: [],
    })
  })
})

describe("marking the generated files", () => {
  it("marks each file added until the person reviews it, and none they reviewed as it is", () => {
    const files = [text("README.md", "# App\n"), text("config/app.yaml", "name: alpha\n")]
    expect(marks(emptyReview, files)).toEqual([
      ["README.md", { _tag: "Added" }],
      ["config/app.yaml", { _tag: "Added" }],
    ])
    expect(marks(reviewedAll(files), files)).toEqual([
      ["README.md", undefined],
      ["config/app.yaml", undefined],
    ])
    // What the engine gives, the protocol takes.
    const given = mark(emptyReview, files).generated
    expect(Schema.decodeUnknownSync(GeneratedFiles)(given)).toEqual(given)
  })

  it("marks a file modified since it was reviewed, with its lines when the engine has both texts", () => {
    const state = reviewedAll([text("README.md", "# App\nalpha\n"), text("logo.png", "\0a")])
    const binary: GeneratedFile = {
      path: "logo.png",
      size: 2,
      content: { _tag: "Binary" },
      hash: hashOf("\0b"),
    }
    expect(marks(state, [text("README.md", "# App\nbeta\n"), binary])).toEqual([
      [
        "README.md",
        {
          _tag: "Modified",
          lines: { additions: 1, deletions: 1, changed: [{ from: 2, to: 2 }], removedBefore: [] },
        },
      ],
      // Not text now: no lines.
      ["logo.png", { _tag: "Modified" }],
    ])
    // Not text then: no lines.
    expect(marks(reviewedAll([binary]), [text("logo.png", "now text")])).toEqual([
      ["logo.png", { _tag: "Modified" }],
    ])
  })

  it("marks no file whose change has no lines, nor one with no hash now; one reviewed with none is modified once it has one", () => {
    const tooLarge = (path: string): GeneratedFile => ({
      path,
      size: 1_000_000,
      content: { _tag: "TooLarge" },
    })
    const state = reviewedAll([text("a.txt", "a\nb\n"), text("b.txt", "b"), tooLarge("c.log")])
    expect(
      marks(state, [text("a.txt", "a\r\nb"), tooLarge("b.txt"), text("c.log", "small")]),
    ).toEqual([
      ["a.txt", undefined],
      ["b.txt", undefined],
      // Too large when reviewed: what it was is not known, so it shows no lines.
      ["c.log", { _tag: "Modified" }],
    ])
    // Still too large: nothing to tell it by.
    expect(marks(state, [tooLarge("c.log")])).toEqual([["c.log", undefined]])
  })

  it("forgets a file that is gone from a listing that holds them all, so it is added when it comes back", () => {
    const files = [text("a.txt", "a"), text("b.txt", "b")]
    const state = reviewedAll(files)
    // A listing cut short may only have left it out.
    const cut = mark(state, [files[0]!], true).state
    expect(marks(cut, files)).toEqual([
      ["a.txt", undefined],
      ["b.txt", undefined],
    ])
    const gone = mark(state, [files[0]!]).state
    expect(marks(gone, files)).toEqual([
      ["a.txt", undefined],
      ["b.txt", { _tag: "Added" }],
    ])
  })
})

describe("reviewing files", () => {
  const files = [text("a.txt", "a"), text("b.txt", "b"), text("c.txt", "c")]
  const given = mark(emptyReview, files).state

  it("reviews each file as the engine last gave it, and not one that changed since or it never gave", () => {
    const state = reviewFiles(given, [
      { path: "a.txt", hash: hashOf("a") },
      // Changed since the window read it.
      { path: "b.txt", hash: hashOf("old b") },
      { path: "c.txt" },
      { path: "d.txt", hash: hashOf("d") },
    ])
    expect(marks(state, files)).toEqual([
      ["a.txt", undefined],
      ["b.txt", { _tag: "Added" }],
      // The engine gave it a hash: one named without it changed since.
      ["c.txt", { _tag: "Added" }],
    ])
    expect(Array.from(state.reviewed.keys())).toEqual(["a.txt"])
  })

  it("reviews a file the engine gave no hash by its path", () => {
    const large: GeneratedFile = { path: "big.log", size: 1_000_000, content: { _tag: "TooLarge" } }
    const state = reviewFiles(mark(emptyReview, [large]).state, [{ path: "big.log" }])
    expect(marks(state, [large])).toEqual([["big.log", undefined]])
    // A hash the engine never gave names nothing.
    const named = reviewFiles(mark(emptyReview, [large]).state, [
      { path: "big.log", hash: hashOf("x") },
    ])
    expect(marks(named, [large])).toEqual([["big.log", { _tag: "Added" }]])
  })

  it("keeps the texts reviewed up to its bound, and past it a file's hash alone, so its change shows no lines", () => {
    const half = "x".repeat(MAX_REVIEWED_CHARS / 2)
    const big = [text("a.txt", half), text("b.txt", half), text("c.txt", "c\n")]
    const state = reviewedAll(big)
    expect(state.reviewed.get("b.txt")?.text).toBe(half)
    expect(state.reviewed.get("c.txt")).toEqual({ hash: hashOf("c\n") })
    expect(marks(state, [text("c.txt", "d\n")])).toEqual([["c.txt", { _tag: "Modified" }]])
    // Reviewed again, a file's own text makes room for its new one.
    const next = `${half.slice(1)}y`
    const again = reviewFiles(mark(state, [text("a.txt", next), ...big.slice(1)]).state, [
      { path: "a.txt", hash: hashOf(next) },
    ])
    expect(again.reviewed.get("a.txt")).toEqual({ hash: hashOf(next), text: next })
  })
})
