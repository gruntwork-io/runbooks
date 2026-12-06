import { describe, expect, it } from "bun:test"
import { allStrings } from "./allStrings.ts"

describe("allStrings", () => {
  it("gives each string of up to the length, the shortest first, each once", () => {
    expect([...allStrings(["a", "b"], 2)]).toEqual(["", "a", "b", "aa", "ab", "ba", "bb"])
  })

  it("gives only the empty string for length 0, and nothing but it for no characters", () => {
    expect([...allStrings(["a", "b"], 0)]).toEqual([""])
    expect([...allStrings([], 3)]).toEqual([""])
  })

  it("counts every string: the alphabet's size to each power, up to the length", () => {
    expect([...allStrings(["{", "}", "\n"], 5)]).toHaveLength(1 + 3 + 9 + 27 + 81 + 243)
  })
})
