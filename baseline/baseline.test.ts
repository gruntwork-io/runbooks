import { describe, expect, it } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { ExpectedStatus } from "@runbooks/cli/contract"
import { Assertion } from "@runbooks/cli/testFile"
import { BASELINE_MCP_TOOLS } from "@runbooks/core/protocol"
import { TOOLS } from "@runbooks/platform-node/mcp/contract"
import { E2E_SPECS, FIXTURES, PROPS_FILE, RUNBOOK_TEST_YML, STEP_0_E2E_SPECS } from "./baseline.ts"
import { documentedProps } from "./props.ts"

const ROOT = path.resolve(import.meta.dir, "..")
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8")
const sorted = (items: Iterable<string>) => [...items].sort((a, b) => a.localeCompare(b))
const missing = (files: ReadonlyArray<string>) =>
  files.filter((f) => !existsSync(path.join(ROOT, f)))

describe("the frozen baseline, against today's tree", () => {
  // 38 frozen, and kitchen-sink, which ruling 13 of 2026-12-02 adds. Every
  // runbook_test.yml under testdata/ is one.
  it("names 39 fixtures, every one there is, and each exists", () => {
    const found = [...new Bun.Glob("testdata/**/runbook_test.yml").scanSync(ROOT)]
    expect(FIXTURES).toHaveLength(39)
    expect(missing(FIXTURES)).toEqual([])
    expect(sorted(found)).toEqual(sorted(FIXTURES))
  })

  // Frozen when the old app's specs were in the tree, which globbed them all; the
  // specs in e2e/ that cover each are baseline/gate/e2eSpecs.ts's.
  it("names 25 e2e specs and the two step 0 adds, each once", () => {
    expect(E2E_SPECS).toHaveLength(25)
    expect(STEP_0_E2E_SPECS).toHaveLength(2)
    expect(new Set([...E2E_SPECS, ...STEP_0_E2E_SPECS]).size).toBe(27)
  })

  it("freezes 22 tags, and the docs still list every frozen tag with every frozen prop; a tag they add drops nothing", () => {
    const frozen = JSON.parse(read(PROPS_FILE)) as Record<string, string[]>
    const today = documentedProps()
    expect(Object.keys(frozen)).toHaveLength(22)
    // Each frozen tag is documented. The rebuild may add one: an addition drops nothing.
    expect(sorted(Object.keys(frozen)).filter((tag) => !(tag in today))).toEqual([])
    const dropped = Object.entries(frozen).flatMap(([tag, props]) =>
      props.filter((p) => !today[tag]?.includes(p)).map((p) => `${tag}.${p}`),
    )
    expect(dropped).toEqual([])
  })

  it("freezes runbook_test.yml's expect values and assertion types, which the rebuilt CLI parses, each", () => {
    // Each frozen value is parsed. The rebuilt format may add one: an addition drops nothing.
    const parsed: ReadonlyArray<string> = ExpectedStatus.literals
    expect(RUNBOOK_TEST_YML.expect.filter((value) => !parsed.includes(value))).toEqual([])
    expect(sorted(Assertion.members.map((member) => member.fields.type.literal))).toEqual(
      sorted(RUNBOOK_TEST_YML.assertions),
    )
    expect(missing([RUNBOOK_TEST_YML.docs])).toEqual([])
  })

  it("maps the in-app server's ten MCP tools (decision 12) to the rebuilt server's, each by its name", () => {
    expect(Object.keys(BASELINE_MCP_TOOLS)).toHaveLength(10)
    expect(
      Object.entries(BASELINE_MCP_TOOLS).filter(([name, command]) => TOOLS[command].name !== name),
    ).toEqual([])
  })
})
