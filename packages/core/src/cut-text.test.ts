import { describe, expect, it } from "bun:test"
import { cutText, withFullStop } from "./cut-text.ts"

describe("cutText", () => {
  // U+1F600 is two code units: "\ud83d\ude00".
  const SMILE = "\u{1f600}"

  it("keeps at most the units asked for, and never the first half of a character past U+FFFF", () => {
    expect(cutText("abcdef", 3)).toBe("abc")
    expect(cutText(`ab${SMILE}c`, 3)).toBe("ab")
    expect(cutText(`ab${SMILE}c`, 4)).toBe(`ab${SMILE}`)
    expect(cutText(SMILE, 1)).toBe("")
  })

  it("keeps a high surrogate the text holds alone, at its end or before a unit that is no low half, and parts only a pair", () => {
    expect(cutText("ab\ud800", 100)).toBe("ab\ud800")
    expect(cutText("ab\ud800", 3)).toBe("ab\ud800")
    expect(cutText("ab\ud800c", 3)).toBe("ab\ud800")
    expect(cutText("\ud800", 1)).toBe("\ud800")
    expect(cutText(`ab${SMILE}`, 3)).toBe("ab")
    expect(cutText(`ab${SMILE}`, 4)).toBe(`ab${SMILE}`)
    expect(cutText(`ab\ud800${SMILE}`, 3)).toBe("ab\ud800")
  })

  // Only a high half (U+D800 to U+DBFF) before a low half (U+DC00 to U+DFFF) is a pair.
  it("parts a pair only by a high half before a low half, at the edges of both ranges", () => {
    for (const [high, low] of [
      ["\ud800", "\udc00"],
      ["\ud83d", "\ude00"],
      ["\udbff", "\udfff"],
    ] as const)
      expect(cutText(`ab${high}${low}`, 3)).toBe("ab")
    for (const next of ["\ud7ff", "\ue000", "\ufe0f", "\ud800", "\udbff", "a"])
      expect([next, cutText(`ab\ud83d${next}`, 3)]).toEqual([next, "ab\ud83d"])
    for (const last of ["\ud7ff", "\udc00", "\udfff", "\ue000"])
      expect([last, cutText(`ab${last}\udc00`, 3)]).toEqual([last, `ab${last}`])
  })

  it("keeps a text that fits whole, and nothing for no room", () => {
    expect(cutText(`a${SMILE}`, 3)).toBe(`a${SMILE}`)
    expect(cutText(`a${SMILE}`, 10)).toBe(`a${SMILE}`)
    expect(cutText("abc", 0)).toBe("")
    expect(cutText("abc", -2)).toBe("")
  })
})

describe("withFullStop", () => {
  it("adds a full stop, but not after one, a ! or a ?, or a cut's …", () => {
    const ended = ["Done.", "Stop!", "Why?", "cut off…"]
    expect(ended.map(withFullStop)).toEqual(ended)
    expect(["Bad Gateway", "(see above)", "a: b:", ""].map(withFullStop)).toEqual([
      "Bad Gateway.",
      "(see above).",
      "a: b:.",
      ".",
    ])
  })
})
