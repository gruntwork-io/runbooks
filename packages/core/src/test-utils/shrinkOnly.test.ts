import { describe, expect, it } from "bun:test"
import { shrinkOnly } from "./shrinkOnly.ts"

describe("shrinkOnly", () => {
  it("gives the list back when it holds as many entries as its ceiling", () => {
    const list = ["a", "b"]
    expect(shrinkOnly(list, 2)).toBe(list)
  })

  it("fails a list that grew past its ceiling", () => {
    expect(() => shrinkOnly(["a", "b", "c"], 2)).toThrow("past its ceiling of 2")
  })

  it("fails a list that shrank under its ceiling until the ceiling is lowered", () => {
    expect(() => shrinkOnly(["a"], 2)).toThrow("lower the ceiling to 1")
  })
})
