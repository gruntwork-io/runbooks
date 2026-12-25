import { describe, expect, it } from "bun:test"
import { UnitOutcome } from "@runbooks/core/domain/plan/summary"
import { listed } from "./mcp-table.ts"

describe("the MCP page", () => {
  it("lists exactly the outcomes a plan's unit has", () => {
    expect(listed("| `outcome` | The unit |")).toEqual([...UnitOutcome.literals].sort())
  })
})
