/**
 * unreadablePlanText: what a plan file's text may hold before it is parsed,
 * with the limits as literals.
 */
import { describe, expect, it } from "bun:test"
import { unreadablePlanText } from "./jsonLimits.ts"

/** Text of exactly `count` objects and lists: one list, and the empty objects in it. */
const holding = (count: number): string => `[${"{},".repeat(count - 1)}0]`

/** Text nested exactly `depth` levels, in lists. */
const nested = (depth: number): string => `${"[".repeat(depth)}${"]".repeat(depth)}`

describe("unreadablePlanText", () => {
  it("passes text nested 100 levels, and refuses 101, by lists and by objects", () => {
    expect(unreadablePlanText(nested(100))).toBeUndefined()
    expect(unreadablePlanText(nested(101))).toContain("nests deeper than 100 levels")
    const objects = (depth: number) => `${'{"a":'.repeat(depth)}1${"}".repeat(depth)}`
    expect(unreadablePlanText(objects(100))).toBeUndefined()
    expect(unreadablePlanText(objects(101))).toContain("nests deeper than 100 levels")
  })

  it("passes text of 4,000,000 objects and lists, and refuses 4,000,001", () => {
    expect(unreadablePlanText(holding(4_000_000))).toBeUndefined()
    expect(unreadablePlanText(holding(4_000_001))).toContain(
      "more than 4,000,000 objects and lists",
    )
  })

  it("counts each list and object that closes before the next opens, not only those open at once", () => {
    // Depth 2 at most, but 4,000,001 of them.
    expect(unreadablePlanText(`[${"[],".repeat(4_000_000)}0]`)).toContain("more than 4,000,000")
  })

  it("refuses text over both bounds as too deep, which the scan meets first", () => {
    expect(unreadablePlanText(nested(5_000_000))).toContain("nests deeper than 100 levels")
  })

  it("counts no bracket in a string, however a quote or a backslash is placed in it", () => {
    const brackets = "[".repeat(200)
    expect(unreadablePlanText(`"${brackets}"`)).toBeUndefined()
    expect(unreadablePlanText(`"${brackets}\\"${brackets}"`)).toBeUndefined()
    // An escaped backslash ends no escape of the quote after it: the string ends there.
    expect(unreadablePlanText(`"\\\\"${"[".repeat(101)}`)).toContain("nests deeper than 100 levels")
    expect(unreadablePlanText(`["${brackets}", {"k": "{${brackets}"}]`)).toBeUndefined()
  })

  it("doesn't need valid JSON: it stops at the first bound, and passes what it can't count past", () => {
    expect(unreadablePlanText("")).toBeUndefined()
    expect(unreadablePlanText("{ nope")).toBeUndefined()
    expect(unreadablePlanText('"never closed [[[[')).toBeUndefined()
  })
})
