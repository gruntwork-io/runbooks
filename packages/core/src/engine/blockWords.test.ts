/**
 * The words a block's view shows that the engine or the block wrote
 * (`blockWords.ts`). The engine posts a notice one at a time, and clears a
 * block's as its next run starts, so no run of today's blocks reaches the
 * limit: these post past it directly.
 */
import { describe, expect, it } from "bun:test"
import type { Notice } from "@runbooks/blocks-core/contract"
import { noticesWith } from "./blockWords.ts"
import { LIMITS } from "./protocol.ts"

const notice = (n: number): Notice => ({ heading: `Heading ${n}`, message: `Message ${n}.` })

describe("a block's notices", () => {
  it("keep the newest, at most the limit, oldest first, as six are posted in turn: each one past it drops the oldest", () => {
    const held: Array<ReadonlyArray<Notice>> = []
    let notices: ReadonlyArray<Notice> = []
    for (let n = 1; n <= 6; n++) {
      notices = noticesWith(notices, notice(n))
      held.push(notices)
    }
    expect(LIMITS.maxNotices).toBe(4)
    expect(held.map((each) => each.map(({ heading }) => heading))).toEqual([
      ["Heading 1"],
      ["Heading 1", "Heading 2"],
      ["Heading 1", "Heading 2", "Heading 3"],
      ["Heading 1", "Heading 2", "Heading 3", "Heading 4"],
      ["Heading 2", "Heading 3", "Heading 4", "Heading 5"],
      ["Heading 3", "Heading 4", "Heading 5", "Heading 6"],
    ])
  })
})
