import { describe, expect, it } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { E2E_SPECS, STEP_0_E2E_SPECS } from "../baseline.ts"
import { E2E_COUNTERPARTS, withoutCounterpart } from "./e2eSpecs.ts"

const ROOT = path.resolve(import.meta.dir, "../..")
const E2E = path.join(ROOT, "e2e")
const sorted = (items: Iterable<string>) => [...items].sort((a, b) => a.localeCompare(b))

describe("the e2e specs' counterparts", () => {
  it("name each of today's 25 specs and step 0's two, and no other", () => {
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

  it("say, of each spec with none or only part covered, what is not", () => {
    expect(
      Object.entries(E2E_COUNTERPARTS)
        .filter(([, { specs, uncovered }]) => specs.length === 0 && (uncovered ?? "") === "")
        .map(([spec]) => spec),
    ).toEqual([])
  })

  it("are missing for each spec that names none", () => {
    expect(
      withoutCounterpart({
        "a.spec.ts": { specs: ["a.spec.ts"] },
        "b.spec.ts": { specs: [], uncovered: "its menu" },
        "c.spec.ts": { specs: ["c.spec.ts"], uncovered: "its drag" },
      }),
    ).toEqual(["b.spec.ts"])
  })
})
