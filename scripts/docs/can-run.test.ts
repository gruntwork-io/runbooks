import { describe, expect, it } from "bun:test"
import { CanRun } from "@runbooks/core/protocol"
import { listed } from "./mcp-table.ts"

describe("the MCP page", () => {
  it("lists exactly the answers to whether a block can run", () => {
    const answers = CanRun.members.map((member) => member.fields._tag.schema.literal)
    expect(listed("| `canRun` | The block |")).toEqual(answers.sort())
  })
})
