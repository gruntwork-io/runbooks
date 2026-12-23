import { describe, expect, it } from "bun:test"
import { badgeNumber, type FilesBadge, filesBadge, filesWords } from "./badge.ts"
import type { PendingSummary } from "./pendingText.ts"

const NONE: PendingSummary = { count: 0, held: 0, toHold: 0 }

describe("the Files button's badge", () => {
  it.each<[string, PendingSummary, [number, number] | undefined, FilesBadge | undefined, string]>([
    [
      "one change held",
      { count: 1, held: 1, toHold: 0 },
      [3, 3],
      { tone: "held", count: 1, held: "1 held" },
      "1 change waits, 1 held",
    ],
    [
      "several to hold",
      { count: 4, held: 0, toHold: 2 },
      [3, 0],
      { tone: "held", count: 4, held: "2 to hold" },
      "4 changes wait, 2 to hold",
    ],
    [
      "some held and some to hold",
      { count: 4, held: 1, toHold: 2 },
      undefined,
      { tone: "held", count: 4, held: "1 held, 2 to hold" },
      "4 changes wait, 1 held, 2 to hold",
    ],
    [
      "one change, over files not reviewed",
      { count: 1, held: 0, toHold: 0 },
      [3, 3],
      { tone: "pending", count: 1 },
      "1 change waits",
    ],
    [
      "several changes",
      { count: 2, held: 0, toHold: 0 },
      undefined,
      { tone: "pending", count: 2 },
      "2 changes wait",
    ],
    [
      "some files not reviewed",
      NONE,
      [3, 2],
      { tone: "unreviewed", count: 3, unreviewed: 2 },
      "2 of 3 not reviewed",
    ],
    [
      "a single file not reviewed",
      NONE,
      [1, 1],
      { tone: "unreviewed", count: 1, unreviewed: 1 },
      "1 file, not reviewed",
    ],
    ["a single file reviewed", NONE, [1, 0], { tone: "reviewed", count: 1 }, "1 file"],
    ["every file reviewed", NONE, [3, 0], { tone: "reviewed", count: 3 }, "3 files"],
  ])("shows and says %s", (_, waiting, generated, expected, said) => {
    const counts = generated && { files: generated[0], unreviewed: generated[1] }
    const badge = filesBadge(waiting, counts)
    expect(badge).toEqual(expected)
    expect(badge && badgeNumber(badge)).toBe(expected && `${expected.count}`)
    expect(filesWords(false, badge)).toBe(`Show files. ${said}`)
    expect(filesWords(true, badge)).toBe(`Hide files. ${said}`)
  })

  it.each([
    [3, "3 of more than 500 not reviewed"],
    [0, "more than 500 files"],
  ])("never shows a folder cut short as reviewed, with %i not reviewed", (unreviewed, said) => {
    const badge = filesBadge(NONE, { files: 500, unreviewed, more: true })
    expect(badge).toEqual({ tone: "unreviewed", count: 500, unreviewed, more: true })
    expect(badge && badgeNumber(badge)).toBe("500+")
    expect(filesWords(false, badge)).toBe(`Show files. ${said}`)
  })

  it("is none with no generated files and nothing waiting", () => {
    expect(filesBadge(NONE, undefined)).toBeUndefined()
    expect([filesWords(false, undefined), filesWords(true, undefined)]).toEqual([
      "Show files",
      "Hide files",
    ])
  })
})
