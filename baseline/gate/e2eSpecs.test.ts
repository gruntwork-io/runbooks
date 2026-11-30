import { describe, expect, it } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { E2E_SPECS, STEP_0_E2E_SPECS } from "../baseline.ts"
import { E2E_COUNTERPARTS, INDEX, itemsOf, verdictOf } from "./e2eSpecs.ts"

const ROOT = path.resolve(import.meta.dir, "../..")
const E2E = path.join(ROOT, "e2e")
const sorted = (items: Iterable<string>) => [...items].sort((a, b) => a.localeCompare(b))

describe("the e2e specs' counterparts", () => {
  it("name each of the old app's 25 specs and step 0's two, and no other", () => {
    expect(sorted(Object.keys(E2E_COUNTERPARTS))).toEqual(
      sorted([...E2E_SPECS, ...STEP_0_E2E_SPECS]),
    )
    expect(Object.keys(E2E_COUNTERPARTS)).toHaveLength(27)
  })

  it("name only specs in e2e/ that `just app-test-e2e` runs", async () => {
    const config: {
      readonly default: { readonly testDir?: string; readonly testMatch?: string }
    } = await import(path.join(E2E, "playwright.config.ts"))
    const { testDir = ".", testMatch } = config.default
    expect(typeof testMatch).toBe("string")
    const runs = new Bun.Glob(testMatch ?? "")
    const recipe = /^app-test-e2e:.*\n((?: {4}.*\n)+)/m.exec(
      readFileSync(path.join(ROOT, "justfile"), "utf8"),
    )?.[1]
    expect(recipe).toContain("playwright test --config e2e/playwright.config.ts")
    const named = [...new Set(Object.values(E2E_COUNTERPARTS).flatMap(({ specs }) => specs))]
    expect(named.length).toBeGreaterThan(0)
    const notRun = named.filter((spec) => {
      const file = path.join(E2E, spec)
      return !existsSync(file) || !runs.match(path.relative(path.join(E2E, testDir), file))
    })
    expect(notRun).toEqual([])
  })

  it("say, of each spec with no counterpart, what it tested", () => {
    expect(
      Object.entries(E2E_COUNTERPARTS)
        .filter(([, { specs, uncovered = [] }]) => specs.length === 0 && uncovered.length === 0)
        .map(([spec]) => spec),
    ).toEqual([])
  })

  it("cite each index row by words that one row of the index's Follow-ups owed has, and no other line", () => {
    const lines = readFileSync(path.join(ROOT, INDEX), "utf8").split("\n")
    const owed = lines.indexOf("## Follow-ups owed")
    expect(owed).toBeGreaterThan(0)
    const rows = lines.slice(owed).filter((line) => line.startsWith("| "))
    const cited = new Set(
      itemsOf(E2E_COUNTERPARTS).flatMap(({ item }) => ("row" in item ? [item.row] : [])),
    )
    expect(cited.size).toBeGreaterThan(0)
    const notOne = [...cited].filter(
      (words) =>
        rows.filter((row) => row.includes(words)).length !== 1 ||
        lines.filter((line) => line.includes(words)).length !== 1,
    )
    expect(notOne).toEqual([])
  })
})

describe("the e2e specs' verdict", () => {
  it("names each spec with no counterpart and each thing left, but not a change or a row", () => {
    expect(
      verdictOf({
        "a.spec.ts": { specs: ["a.spec.ts"] },
        "b.spec.ts": { specs: [], uncovered: [{ what: "its menu", row: "| a row" }] },
        "c.spec.ts": {
          specs: ["c.spec.ts"],
          uncovered: [
            { what: "its export", change: "runbookEnv" },
            { left: "its drag" },
            { what: "its chip", row: "| a row" },
          ],
        },
      }),
    ).toEqual({
      withoutCounterpart: ["b.spec.ts"],
      left: [{ spec: "c.spec.ts", left: "its drag" }],
    })
  })
})
