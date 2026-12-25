import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { UnitOutcome } from "@runbooks/core/domain/plan/summary"

const PAGE = path.join(import.meta.dirname, "../../docs/src/content/docs/commands/mcp.mdx")

const listed = (page: string): ReadonlyArray<string> =>
  [...(page.split("| `outcome` | The unit |")[1]?.split("\n\n")[0] ?? "").matchAll(/^\| `(\w+)`/gm)]
    .map(([, outcome]) => outcome ?? "")
    .sort()

describe("the MCP page", () => {
  it("lists exactly the outcomes a plan's unit has", () => {
    expect(listed(readFileSync(PAGE, "utf8"))).toEqual([...UnitOutcome.literals].sort())
  })
})
