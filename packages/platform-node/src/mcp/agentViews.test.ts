import { describe, expect, it } from "bun:test"
import { markedJson } from "./agentViews.ts"

describe("markedJson", () => {
  it("marks each string and each key, however deep, and leaves a number, a boolean and null alone", () => {
    expect(
      markedJson({
        "a\u200b": ["b\u202e", { c: "d\u{e0041}", n: 1, t: true, z: null }],
      }),
    ).toEqual({
      "a[U+200B]": ["b[U+202E]", { c: "d[U+E0041]", n: 1, t: true, z: null }],
    })
  })

  it("changes nothing in a result it already marked", () => {
    const once = markedJson({ "a\u200b": "b\u202e" })
    expect(markedJson(once)).toEqual(once)
  })

  it("keeps two keys that mark alike as two, the later one's name ending in (2)", () => {
    expect(markedJson({ "a\u200b": 1, "a[U+200B]": 2 })).toEqual({
      "a[U+200B]": 1,
      "a[U+200B] (2)": 2,
    })
  })
})
