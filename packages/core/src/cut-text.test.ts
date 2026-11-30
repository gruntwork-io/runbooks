import { describe, expect, it } from "bun:test"
import { cutText } from "./cut-text.ts"

describe("cutText", () => {
  // U+1F600 is two code units: "\ud83d\ude00".
  const SMILE = "\u{1f600}"

  it("keeps at most the units asked for, and never the first half of a character past U+FFFF", () => {
    expect(cutText("abcdef", 3)).toBe("abc")
    expect(cutText(`ab${SMILE}c`, 3)).toBe("ab")
    expect(cutText(`ab${SMILE}c`, 4)).toBe(`ab${SMILE}`)
    expect(cutText(SMILE, 1)).toBe("")
  })

  it("keeps a text that fits whole, and nothing for no room", () => {
    expect(cutText(`a${SMILE}`, 3)).toBe(`a${SMILE}`)
    expect(cutText(`a${SMILE}`, 10)).toBe(`a${SMILE}`)
    expect(cutText("abc", 0)).toBe("")
    expect(cutText("abc", -2)).toBe("")
  })
})
