import { describe, expect, it } from "bun:test"
import { sameOrNew } from "./sameOrNew.ts"

describe("sameOrNew", () => {
  it("marks each session id, session name and version as one seen before or not, at any depth, and keeps the rest", () => {
    const before = { session: "s1", name: "vivid-pine", shown: [{ nextFiles: { version: "v1" } }] }
    const after = {
      session: "s1",
      name: "vivid-pine",
      sequence: 7,
      shown: [{ nextFiles: { _tag: "Rendered", version: "v2" } }, { version: "v1" }],
    }
    expect(sameOrNew(before, after)).toEqual({
      session: "same",
      name: "same",
      sequence: 7,
      shown: [{ nextFiles: { _tag: "Rendered", version: "new" } }, { version: "same" }],
    })
  })

  it("keeps a name that is not beside a session id, such as a field's", () => {
    const before = { session: "s1", name: "vivid-pine" }
    const after = { fields: [{ name: "Token", reviewed: false }], session: "s1", name: "other" }
    expect(sameOrNew(before, after)).toEqual({
      fields: [{ name: "Token", reviewed: false }],
      session: "same",
      name: "new",
    })
  })
})
