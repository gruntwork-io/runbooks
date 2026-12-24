import { describe, expect, it } from "bun:test"
import type { BlockId } from "@runbooks/core/protocol"
import { waitedFor } from "./waitingWords.ts"

const INVISIBLE = String.fromCodePoint(0x200b)

describe("what a refused request waited for", () => {
  // The protocol takes no such id, so it is cast to one.
  it("marks an invisible character in a block's id", () => {
    const block = `con${INVISIBLE}fig` as BlockId
    expect(waitedFor([{ _tag: "WaitingFor", block, capability: "values" }], [])).toBe(
      "it was waiting for values in con[U+200B]fig.",
    )
    expect(waitedFor([{ _tag: "Unsubmitted", block }], [])).toBe(
      "con[U+200B]fig has changes that aren't submitted.",
    )
  })
})
