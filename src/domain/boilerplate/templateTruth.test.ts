import { describe, it, expect } from "bun:test"
import { isTemplateTrue } from "./templateTruth.ts"

describe("isTemplateTrue", () => {
  it.each([[false], [0], [0n], [""], [[]], [{}], [null], [undefined]])(
    "is false for %p",
    (value) => {
      expect(isTemplateTrue(value)).toBe(false)
    },
  )

  it.each([[true], [1], [-1], [2n], ["false"], ["0"], [["a"]], [{ a: "b" }]])(
    "is true for %p",
    (value) => {
      expect(isTemplateTrue(value)).toBe(true)
    },
  )
})
