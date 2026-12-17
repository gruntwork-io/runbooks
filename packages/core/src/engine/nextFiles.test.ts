import { describe, expect, it } from "bun:test"
import { Redacted, Schema } from "effect"
import { BlockId, type TaskReads } from "@runbooks/blocks-core/contract"
import { type RenderOf, renderKey } from "./nextFiles.ts"

const SECRET = "tok-SECRET-0123456789"
const blockId = Schema.decodeSync(BlockId)

const rendering = (value: string, output: string): RenderOf => {
  const reads: TaskReads = {
    values: new Map([["token", Redacted.make(value)]]),
    outputs: new Map([[blockId("make"), new Map([["key", Redacted.make(output)]])]]),
    files: new Map(),
    sensitive: {
      values: new Set(["token"]),
      outputs: new Map([[blockId("make"), new Set(["key"])]]),
    },
    fileBytes: new Map(),
  }
  return { block: "Template t", props: {}, reads, paths: [], repository: undefined, run: "run" }
}

describe("a render's key", () => {
  it("is a digest that holds none of the values it covers, equal for two renders of the same and not for a changed value or output", () => {
    const key = renderKey(rendering(SECRET, SECRET))
    expect(key).toMatch(/^[0-9a-f]{64}$/)
    expect(key).not.toContain(SECRET)
    expect(renderKey(rendering(SECRET, SECRET))).toBe(key)
    expect(renderKey(rendering(`${SECRET}!`, SECRET))).not.toBe(key)
    expect(renderKey(rendering(SECRET, `${SECRET}!`))).not.toBe(key)
  })
})
