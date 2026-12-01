import { describe, expect, it } from "bun:test"
import { INVISIBLE_CHARACTER } from "./invisible.ts"

const invisible = (codePoint: number): boolean =>
  INVISIBLE_CHARACTER.test(String.fromCodePoint(codePoint))

// Each class the rule's two properties hold, and which way it goes (ruled
// 2026-11-30): every one is invisible, listed where a text is shown, but
// U+FE0F. A row per class, so a change to one fails its own row.
describe("which characters are invisible", () => {
  it.each([
    ["the zero-width space and joiner", [0x200b, 0x200d], true],
    ["the zero-width non-joiner Persian and Indic text use", [0x200c], true],
    [
      "direction marks, embeddings, overrides and isolates",
      [0x200e, 0x202a, 0x202e, 0x2066, 0x2069],
      true,
    ],
    ["the soft hyphen", [0x00ad], true],
    ["the word joiner and the deprecated format characters", [0x2060, 0x206a, 0x206f], true],
    ["the byte order mark", [0xfeff], true],
    ["the tag characters", [0xe0001, 0xe0041, 0xe007f], true],
    ["the combining grapheme joiner", [0x034f], true],
    ["the Hangul fillers", [0x115f, 0x1160, 0x3164, 0xffa0], true],
    ["the variation selectors a CJK ideograph's variant is picked with", [0xfe00, 0xfe0e], true],
    ["the supplementary variation selectors", [0xe0100, 0xe01ef], true],
    ["the Mongolian free variation selectors", [0x180b, 0x180f], true],
    ["U+FE0F, which asks for an emoji's colour form", [0xfe0f], false],
    [
      "visible characters and blanks that show as space",
      [0x41, 0xe9, 0x20, 0x200a, 0x2029, 0x2800, 0x2764, 0xfefe],
      false,
    ],
  ])("%s: %p is %p", (_, codePoints, expected) => {
    expect(codePoints.map((codePoint) => [codePoint, invisible(codePoint)])).toEqual(
      codePoints.map((codePoint) => [codePoint, expected]),
    )
  })

  it("keeps no state between calls, so a scan makes its own global copy", () => {
    expect(INVISIBLE_CHARACTER.flags).toBe("u")
    expect([invisible(0x200b), invisible(0x200b)]).toEqual([true, true])
  })
})
