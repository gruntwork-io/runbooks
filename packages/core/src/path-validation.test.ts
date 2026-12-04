import { describe, it, expect } from "bun:test"
import { isContainedIn } from "./path-validation.ts"

describe("isContainedIn", () => {
  it("returns true for child path", () => {
    expect(isContainedIn("/a/b/c", "/a/b")).toBe(true)
  })

  it("returns true for exact match", () => {
    expect(isContainedIn("/a/b", "/a/b")).toBe(true)
  })

  it("returns false for prefix-but-not-parent", () => {
    expect(isContainedIn("/a/bc", "/a/b")).toBe(false)
  })

  it("returns false when file is above container", () => {
    expect(isContainedIn("/a", "/a/b")).toBe(false)
  })
})
