import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { E2E_SPECS, STEP_0_E2E_SPECS } from "../baseline.ts"
import {
  definesHelper,
  E2E_COUNTERPARTS,
  exitCodeOf,
  INDEX,
  itemsOf,
  playwrightRuns,
  proofsOf,
  staleLineOf,
  statementsOf,
  verdictOf,
} from "./e2eSpecs.ts"
import { ASSERTION_HELPERS } from "./fakes.ts"

const ROOT = path.resolve(import.meta.dir, "../..")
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
    const recipe = /^app-test-e2e:.*\n((?: {4}.*\n)+)/m.exec(
      readFileSync(path.join(ROOT, "justfile"), "utf8"),
    )?.[1]
    expect(recipe).toContain("playwright test --config e2e/playwright.config.ts")
    const runs = await playwrightRuns()
    const named = [...new Set(proofsOf(E2E_COUNTERPARTS).map(({ proof }) => proof.file))]
    expect(named.length).toBeGreaterThan(0)
    expect(named.filter((file) => !runs(file))).toEqual([])
  })

  it("runs a spec only if it is in e2e/, is there, and the config's testMatch matches it", async () => {
    const runs = await playwrightRuns()
    expect(runs("e2e/finish.spec.ts")).toBe(true)
    for (const file of ["e2e/fixtures.ts", "e2e/none.spec.ts", "blocks/finish/block.test.ts"])
      expect(runs(file), file).toBe(false)
  })

  it("credit, for each old spec with a counterpart, tests that still assert what each credit says", () => {
    expect(verdictOf(E2E_COUNTERPARTS, textOf).stale).toEqual([])
  })

  it("allow as assertion helpers only functions e2e/fixtures.ts exports", () => {
    expect(ASSERTION_HELPERS.length).toBeGreaterThan(0)
    const fixtures = textOf("e2e/fixtures.ts")
    expect(ASSERTION_HELPERS.filter((helper) => !definesHelper(fixtures, helper))).toEqual([])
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
  const gone = (proof: typeof finds) => ({ spec: "a.spec.ts", proof, why: "is gone" })
  const noLonger = (proof: typeof finds) => ({
    spec: "a.spec.ts",
    proof,
    why: `no longer asserts \`${proof.asserts}\``,
  })

  it("exits 1 while a spec has no counterpart, something is left, or a credit is stale, each alone, and 0 with none", () => {
    const none = { withoutCounterpart: [], left: [], stale: [] }
    expect(exitCodeOf(none)).toBe(0)
    expect(
      [
        { withoutCounterpart: ["b.spec.ts"] },
        { left: [{ spec: "c.spec.ts", left: "its drag" }] },
        { stale: [gone(finds)] },
      ].map((one) => exitCodeOf({ ...none, ...one })),
    ).toEqual([1, 1, 1])
  })

  it("prints a stale credit as the old spec, the test's file and title, and why", () => {
    expect(staleLineOf(noLonger(finds))).toBe(
      'STALE a.spec.ts: e2e/a.spec.ts\'s "finds it" no longer asserts `await expect(page.getByText("found")).toBeVisible()`',
    )
  })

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
      noLonger(finds),
      noLonger(other),
    ])
    const around = (open: string, close: string) =>
      SPEC.replace(`    ${finds.asserts}`, `    ${open}\n    ${finds.asserts}\n    ${close}`)
    for (const text of [
      SPEC.replace(`    ${finds.asserts}`, `    // ${finds.asserts}`),
      around("/*", "*/"),
      around("const note = `", "`"),
      SPEC.replace('getByText("found")', 'getByText("lost")'),
    ])
      expect(verdictOf(map, () => text).stale).toEqual([noLonger(finds)])
    expect(verdictOf(map, () => SPEC.replace('test("finds it"', 'test("sees it"')).stale).toEqual([
      gone(finds),
    ])
    expect(verdictOf(map, () => "").stale).toEqual([gone(finds), gone(other)])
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
    ).toEqual([gone(other), gone(other)])
  })

  it("fails a credit that is no assertion: a setup line, a line inside an assertion, a call of a spec's own helper, two assertions", () => {
    const LONG = `test("waits", async ({ launch }) => {
  const { page } = await launch({ args: ["walk"] })
  await expect(page.getByText("found")).toContainText(
    "found it",
  )
  await expect
    .poll(read)
    .toBe(1)
  await expectRunbook(page, "Walk")
  await expect(a).toBe(1)
  await expect(b).toBe(2)
  await expect(true).toBe(true)
})
`
    const credit = (asserts: string) => ({ file: "e2e/a.spec.ts", test: "waits", asserts })
    const holding = [
      'await expect(page.getByText("found")).toContainText(\n"found it",\n)',
      "await expect\n.poll(read)\n.toBe(1)",
      "await expect(a).toBe(1)",
    ]
    const none = [
      'const { page } = await launch({ args: ["walk"] })',
      '"found it",',
      ".toBe(1)",
      'await expectRunbook(page, "Walk")',
      "await expect(a).toBe(1)\nawait expect(b).toBe(2)",
      "await expect(true).toBe(true)",
    ]
    const map = { "a.spec.ts": { covers: [...holding, ...none].map(credit) } }
    expect(verdictOf(map, () => LONG).stale).toEqual(
      none.map((asserts) => ({
        spec: "a.spec.ts",
        proof: credit(asserts),
        why: `credits \`${asserts.split("\n").join(" ")}\`, which is not one assertion: \`expect(\`, \`expect.poll(\` or a call of expectCleanRunbook`,
      })),
    )
    expect(statementsOf("await expect\n.poll(read)\n.toBe(1)")).toEqual([
      "await expect.poll(read).toBe(1)",
    ])
  })

  it("holds a credit that calls a helper of ASSERTION_HELPERS only while e2e/fixtures.ts exports it, as code", () => {
    const CLEAN = `test("draws it clean", async ({ page }) => {
  await expectCleanRunbook(page)
})
`
    const clean = {
      file: "e2e/a.spec.ts",
      test: "draws it clean",
      asserts: "await expectCleanRunbook(page)",
    }
    const map = { "a.spec.ts": { covers: [clean] } }
    const exported =
      "export async function expectCleanRunbook(\n  page: Page,\n): Promise<void> {}\n"
    const reading = (fixtures: string) => (file: string) =>
      file === "e2e/fixtures.ts" ? fixtures : CLEAN
    expect(verdictOf(map, reading(exported)).stale).toEqual([])
    for (const fixtures of [
      "",
      exported.replace("expectCleanRunbook", "expectTidyRunbook"),
      `// ${exported}`,
      exported.replace("export ", ""),
    ])
      expect(verdictOf(map, reading(fixtures)).stale).toEqual([
        {
          spec: "a.spec.ts",
          proof: clean,
          why: "calls expectCleanRunbook, which e2e/fixtures.ts doesn't export",
        },
      ])
  })

  it("fails a credit its test makes more than once, but not for a copy in a comment or in another test", () => {
    const map = { "a.spec.ts": { covers: [finds] } }
    const after = (line: string) =>
      SPEC.replace(`    ${finds.asserts}\n`, `    ${finds.asserts}\n    ${line}\n`)
    expect(verdictOf(map, () => after(`await page.reload()\n    ${finds.asserts}`)).stale).toEqual([
      {
        spec: "a.spec.ts",
        proof: finds,
        why: `asserts \`${finds.asserts}\` 2 times, so the credit doesn't say which`,
      },
    ])
    const elsewhere = SPEC.replace(
      `    ${other.asserts}\n`,
      `    ${other.asserts}\n    ${finds.asserts}\n`,
    )
    expect(
      [after(`// ${finds.asserts}`), after(`/* ${finds.asserts} */`), elsewhere].map(
        (text) => verdictOf(map, () => text).stale,
      ),
    ).toEqual([[], [], []])
  })

  it("fails a credit in a test skipped or marked to fail: in the test, in a describe around it, by the describe, or at the file's top", () => {
    const map = { "a.spec.ts": { covers: [finds] } }
    const inTest = (line: string) =>
      SPEC.replace(`    ${finds.asserts}`, `    ${line}\n    ${finds.asserts}`)
    const inDescribe = (line: string) =>
      SPEC.replace('test.describe("a", () => {\n', `test.describe("a", () => {\n  ${line}\n`)
    const forms: Readonly<Record<string, string>> = {
      "test.skip() in the test": inTest("test.skip()"),
      "test.skip(condition) in the test": inTest(
        'test.skip(process.platform !== "linux", "Linux only")',
      ),
      "test.fixme() in the test": inTest("test.fixme()"),
      "test.fail() in the test": inTest("test.fail()"),
      "testInfo.skip() in the test": inTest("testInfo.skip()"),
      "test.skip(condition) in its describe": inDescribe(
        'test.skip(({ browserName }) => browserName !== "chromium")',
      ),
      "test.fixme() in its describe": inDescribe("test.fixme()"),
      "test.fail() in its describe's beforeEach": inDescribe("test.beforeEach(() => test.fail())"),
      "test.describe.skip": SPEC.replace('test.describe("a"', 'test.describe.skip("a"'),
      "test.describe.fixme": SPEC.replace('test.describe("a"', 'test.describe.fixme("a"'),
      "test.skip(condition) at the file's top": `test.skip(process.env.CI === undefined)\n${SPEC}`,
      "test.fail() in a describe around its describe": `test.describe("outer", () => {\n  test.fail()\n${SPEC}})\n`,
    }
    const refused = (text: string) =>
      verdictOf(map, () => text).stale.map(({ why }) => why.split(":")[0])
    expect(
      Object.entries(forms)
        .filter(([, text]) => refused(text).join() !== "is skipped, or marked to fail")
        .map(([form]) => form),
    ).toEqual([])
    expect(verdictOf(map, () => inTest("test.fixme()")).stale).toEqual([
      {
        spec: "a.spec.ts",
        proof: finds,
        why: "is skipped, or marked to fail: line 3: test.fixme()",
      },
    ])
  })

  it("holds a credit by a skip in another test, a describe not around it, a test declared skipped, a string, a comment or a regular expression", () => {
    const map = { "a.spec.ts": { covers: [finds] } }
    const forms: Readonly<Record<string, string>> = {
      "another test": SPEC.replace(`    ${other.asserts}`, `    test.skip()\n    ${other.asserts}`),
      "a describe not around it": `${SPEC}\ntest.describe.skip("b", () => {\n  test.fail()\n  test("skipped", async () => {})\n})\n`,
      "a test declared skipped": SPEC.replace(
        'test("finds the other"',
        'test.skip("finds the other"',
      ),
      "a string, a comment or a regular expression": SPEC.replace(
        `    ${finds.asserts}`,
        `    // test.skip()\n    const note = "test.fail()"\n    expect(text).toMatch(/test\\.skip\\(/)\n    ${finds.asserts}`,
      ),
    }
    expect(
      Object.entries(forms)
        .filter(([, text]) => verdictOf(map, () => text).stale.length > 0)
        .map(([form]) => form),
    ).toEqual([])
  })

  it("refuses a credit in a contract test that fails on purpose, and holds one in its passing twin", () => {
    const CONTRACT = `test.describe("consoleErrors, naming what the window logs", () => {
  test.use({ consoleErrors: [/logged/] })

  test("passes an error the test names", async ({ launch }) => {
    const { page, errors } = await launch()
    await page.evaluate(() => console.error("logged"))
    expect(errors().map((error) => error.kind)).toEqual(["console"])
  })
})

test.describe("consoleErrors, unset", () => {
  test("fails on an error the test doesn't name", async ({ launch }) => {
    test.fail()
    const { page } = await launch()
    await page.evaluate(() => console.error("logged"))
  })
})
`
    const twin = {
      file: "e2e/a.spec.ts",
      test: "passes an error the test names",
      asserts: 'expect(errors().map((error) => error.kind)).toEqual(["console"])',
    }
    const failing = {
      file: "e2e/a.spec.ts",
      test: "fails on an error the test doesn't name",
      asserts: 'await page.evaluate(() => console.error("logged"))',
    }
    const failingExpect = { ...failing, asserts: "expect(shown).toBe(true)" }
    const withExpect = CONTRACT.replace(
      "    test.fail()\n",
      "    test.fail()\n    expect(shown).toBe(true)\n",
    )
    expect(verdictOf({ "a.spec.ts": { covers: [twin] } }, () => CONTRACT).stale).toEqual([])
    expect(verdictOf({ "a.spec.ts": { covers: [failingExpect] } }, () => withExpect).stale).toEqual(
      [
        {
          spec: "a.spec.ts",
          proof: failingExpect,
          why: "is skipped, or marked to fail: line 13: test.fail()",
        },
      ],
    )
    expect(
      verdictOf({ "a.spec.ts": { covers: [failing] } }, () => CONTRACT).stale.map(({ why }) => why),
    ).toHaveLength(1)
  })

  it("fails a credit in a spec that focuses a test with only, as focused and not as skipped", () => {
    const map = { "a.spec.ts": { covers: [finds] } }
    const focused = SPEC.replace('test("finds the other"', 'test.only("finds the other"')
    const why = verdictOf(map, () => focused).stale.map((stale) => stale.why)
    expect(why).toHaveLength(1)
    expect(why[0]).toContain("focused")
    expect(why[0]).not.toContain("skipped")
    expect(why[0]).toContain('line 6: test.only("finds the other"')
  })

  it("fails a credit in a file the scanner can't read", () => {
    const map = { "a.spec.ts": { covers: [finds] } }
    expect(verdictOf(map, () => `${SPEC}})\n`).stale).toEqual([
      {
        spec: "a.spec.ts",
        proof: finds,
        why: "can't be read as code: line 10: a } that closes nothing",
      },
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
