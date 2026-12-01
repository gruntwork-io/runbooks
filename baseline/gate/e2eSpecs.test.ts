import { describe, expect, it } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { E2E_SPECS, STEP_0_E2E_SPECS } from "../baseline.ts"
import { E2E_COUNTERPARTS, INDEX, itemsOf, proofsOf, verdictOf } from "./e2eSpecs.ts"

const ROOT = path.resolve(import.meta.dir, "../..")
const E2E = path.join(ROOT, "e2e")
const sorted = (items: Iterable<string>) => [...items].sort((a, b) => a.localeCompare(b))
const textOf = (file: string) => readFileSync(path.join(ROOT, file), "utf8")

describe("the e2e specs' counterparts", () => {
  it("name each of the old app's 25 specs and step 0's two, and no other", () => {
    expect(sorted(Object.keys(E2E_COUNTERPARTS))).toEqual(
      sorted([...E2E_SPECS, ...STEP_0_E2E_SPECS]),
    )
    expect(Object.keys(E2E_COUNTERPARTS)).toHaveLength(27)
  })

  it("credit and cite only tests in specs that `just app-test-e2e` runs", async () => {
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
    const named = [...new Set(proofsOf(E2E_COUNTERPARTS).map(({ proof }) => proof.file))]
    expect(named.length).toBeGreaterThan(0)
    const notRun = named.filter((file) => {
      const full = path.join(ROOT, file)
      return (
        path.dirname(full) !== E2E ||
        !existsSync(full) ||
        !runs.match(path.relative(path.join(E2E, testDir), full))
      )
    })
    expect(notRun).toEqual([])
  })

  it("credit, for each old spec with a counterpart, tests that still assert what each credit says", () => {
    expect(verdictOf(E2E_COUNTERPARTS, textOf).stale).toEqual([])
  })

  it("say, of each spec with no counterpart, what it tested", () => {
    expect(
      Object.entries(E2E_COUNTERPARTS)
        .filter(([, { covers, uncovered = [] }]) => covers.length === 0 && uncovered.length === 0)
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
  const SPEC = `test.describe("a", () => {
  test("finds it", async ({ page }) => {
    await expect(page.getByText("found")).toBeVisible()
  })

  test("finds the other", async ({ page }) => {
    await expect(page.getByText("other")).toBeVisible()
  })
})
`
  const finds = {
    file: "e2e/a.spec.ts",
    test: "finds it",
    asserts: 'await expect(page.getByText("found")).toBeVisible()',
  }
  const other = {
    file: "e2e/a.spec.ts",
    test: "finds the other",
    asserts: 'await expect(page.getByText("other")).toBeVisible()',
  }

  it("names each spec with no counterpart and each thing left, but not a change or a row", () => {
    expect(
      verdictOf(
        {
          "a.spec.ts": { covers: [finds] },
          "b.spec.ts": { covers: [], uncovered: [{ what: "its menu", row: "| a row" }] },
          "c.spec.ts": {
            covers: [other],
            uncovered: [
              { what: "its export", change: "runbookEnv" },
              { left: "its drag" },
              { what: "its chip", row: "| a row" },
            ],
          },
        },
        () => SPEC,
      ),
    ).toEqual({
      withoutCounterpart: ["b.spec.ts"],
      left: [{ spec: "c.spec.ts", left: "its drag" }],
      stale: [],
    })
  })

  it("fails a credit whose test no longer asserts it: a blanked expect, one in a comment or a template, a changed string, a renamed test, an emptied spec", () => {
    const map = { "a.spec.ts": { covers: [finds, other] } }
    expect(verdictOf(map, () => SPEC).stale).toEqual([])
    expect(verdictOf(map, () => SPEC.replaceAll("expect(", "")).stale).toEqual([
      { spec: "a.spec.ts", proof: finds },
      { spec: "a.spec.ts", proof: other },
    ])
    const around = (open: string, close: string) =>
      SPEC.replace(`    ${finds.asserts}`, `    ${open}\n    ${finds.asserts}\n    ${close}`)
    for (const text of [
      SPEC.replace(`    ${finds.asserts}`, `    // ${finds.asserts}`),
      around("/*", "*/"),
      around("const note = `", "`"),
      SPEC.replace('getByText("found")', 'getByText("lost")'),
    ])
      expect(verdictOf(map, () => text).stale).toEqual([{ spec: "a.spec.ts", proof: finds }])
    expect(verdictOf(map, () => SPEC.replace('test("finds it"', 'test("sees it"')).stale).toEqual([
      { spec: "a.spec.ts", proof: finds },
    ])
    expect(verdictOf(map, () => "").stale).toHaveLength(2)
  })

  it("fails a citation in what is left or changed as it fails a credit", () => {
    const cited = {
      "a.spec.ts": {
        covers: [finds],
        uncovered: [
          { left: "its drag, but its click is covered", cites: [other] },
          { what: "its export", change: "runbookEnv" as const, cites: [other] },
        ],
      },
    }
    expect(verdictOf(cited, () => SPEC).stale).toEqual([])
    expect(
      verdictOf(cited, () => SPEC.replace('test("finds the other"', 'test("drops the other"'))
        .stale,
    ).toEqual([
      { spec: "a.spec.ts", proof: other },
      { spec: "a.spec.ts", proof: other },
    ])
  })

  it("fails every one of the real map's credits for a spec whose covering spec stops asserting, is emptied, or is another spec", () => {
    const PALETTE = "electron/e2e/command-palette.spec.ts"
    const CA = "electron/e2e/custom-ca.spec.ts"
    const { covers } = E2E_COUNTERPARTS[PALETTE]
    expect(covers.length).toBeGreaterThan(1)
    const changed = (target: string, change: (text: string) => string) => (file: string) =>
      file === target ? change(textOf(file)) : textOf(file)
    const staleOf = (map: typeof E2E_COUNTERPARTS, read: (file: string) => string) =>
      verdictOf(map, read).stale.map(({ spec }) => spec)
    const blanked = changed("e2e/command-palette.spec.ts", (text) => text.replaceAll("expect(", ""))
    expect(staleOf(E2E_COUNTERPARTS, blanked)).toEqual(covers.map(() => PALETTE))
    const emptied = changed("e2e/custom-ca.spec.ts", () => "")
    expect(staleOf(E2E_COUNTERPARTS, emptied)).toEqual(E2E_COUNTERPARTS[CA].covers.map(() => CA))
    const toTheme = {
      ...E2E_COUNTERPARTS,
      [PALETTE]: { covers: covers.map((proof) => ({ ...proof, file: "e2e/theme.spec.ts" })) },
    }
    expect(staleOf(toTheme, textOf)).toEqual(covers.map(() => PALETTE))
  })
})
