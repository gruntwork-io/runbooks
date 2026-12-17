import { describe, expect, it } from "bun:test"
import { RECOMMENDED_SEQUENCES, taggedFlag } from "./emoji.ts"

describe("the emoji the tests write", () => {
  it.each(RECOMMENDED_SEQUENCES)(
    "%s is a recommended emoji sequence as Unicode lists it",
    (_, text) => {
      expect(new RegExp("^\\p{RGI_Emoji}$", "v").test(text)).toBe(true)
    },
  )

  it("spells the letters of a flag in tag characters, between a black flag and the cancel tag", () => {
    expect(Array.from(taggedFlag("gb"), (character) => character.codePointAt(0))).toEqual([
      0x1f3f4, 0xe0067, 0xe0062, 0xe007f,
    ])
  })
})
