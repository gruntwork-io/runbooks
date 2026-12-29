import { afterAll, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { shrinkOnly } from "@runbooks/core/test-utils/shrinkOnly"
import {
  ASSERTION_HELPERS,
  caseFaultOf,
  caseIn,
  COMPUTED,
  computedImports,
  computedIn,
  ENTRIES,
  fakesIn,
  GUARDED,
  type Importer,
  importersOf,
  callIn,
  codeOf,
  exitCodeOf,
  faultsOf,
  proofHolds,
  proofRuns,
  realPickersOf,
  skipsOf,
  staleLinesOf,
  spanOf,
  SWITCHES,
  testCaseIn,
  verdictOf,
} from "./fakes.ts"
import { LEDGER } from "./coverageLedger.ts"

const ROOT = path.resolve(import.meta.dir, "../..")
const textIn = (root: string) => (file: string) => readFileSync(path.join(root, file), "utf8")

const trees: Array<string> = []
afterAll(() => {
  for (const root of trees) rmSync(root, { recursive: true, force: true })
})

function treeOf(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(path.join(tmpdir(), "baseline-fakes-"))
  trees.push(root)
  const all = {
    "tsconfig.packages.json": JSON.stringify({
      compilerOptions: { paths: { "@x/fake": ["lib/fake.ts"] } },
    }),
    ...files,
  }
  for (const [file, text] of Object.entries(all)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    writeFileSync(path.join(root, file), text)
  }
  return root
}

describe("the fakes gate's importers", () => {
  it("are the files an entry loads that import a fake themselves, by name or path, and not by type only", () => {
    const root = treeOf({
      "entry.ts": [
        'import "./named.ts"',
        'import "./pathed.ts"',
        'import "./typed.ts"',
        'import "./clean.ts"',
      ].join("\n"),
      "named.ts": 'import { f } from "@x/fake"\nexport const n = f\n',
      "pathed.ts": 'import { f } from "./lib/fake.ts"\nexport const p = f\n',
      "typed.ts":
        'import type { F } from "./lib/fake.ts"\nexport const t: F | undefined = undefined\n',
      "clean.ts": "export const c = 1\n",
      "lib/fake.ts": 'import { g } from "./fake2.ts"\nexport const f = g\nexport type F = number\n',
      "lib/fake2.ts": "export const g = 1\n",
    })
    const found = importersOf(root, "entry.ts", ["lib/fake.ts", "lib/fake2.ts"])
    expect(
      found
        .map(({ importer, fakes, via }) => ({ importer, fakes, via }))
        .sort((a, b) => a.importer.localeCompare(b.importer)),
    ).toEqual([
      { importer: "named.ts", fakes: ["lib/fake.ts"], via: ["entry.ts"] },
      { importer: "pathed.ts", fakes: ["lib/fake.ts"], via: ["entry.ts"] },
    ])
  })
})

describe("the fakes gate's real providers", () => {
  it("are picked by a file that imports their module and names them, but not a fake, a comment or the module", () => {
    const real = { module: "lib/plugin.ts", name: "realProviders" }
    const root = treeOf({
      "entry.ts": ['import "./picks.ts"', 'import "./other.ts"', 'import "./says.ts"'].join("\n"),
      "picks.ts":
        'import { realProviders } from "./lib/plugin.ts"\nexport const layer = realProviders\n',
      "other.ts": 'import { helper } from "./lib/plugin.ts"\nexport const o = helper\n',
      "says.ts": "// realProviders, one day\nexport const s = 1\n",
      "lib/fake.ts":
        'import { realProviders } from "./plugin.ts"\nexport const f = realProviders\n',
      "lib/plugin.ts":
        'import "./fake.ts"\nexport const realProviders = 1\nexport const helper = 2\n',
    })
    expect(realPickersOf(root, "entry.ts", ["lib/fake.ts"], real)).toEqual(["picks.ts"])
    const none = treeOf({
      "entry.ts": 'import "./lib/fake.ts"\n',
      "lib/fake.ts":
        'import { realProviders } from "./plugin.ts"\nexport const f = realProviders\n',
      "lib/plugin.ts": "export const realProviders = 1\n",
    })
    expect(realPickersOf(none, "entry.ts", ["lib/fake.ts"], real)).toEqual([])
  })
})

describe("the fakes gate's computed imports", () => {
  it("are each import() of a module chosen at run time, and not one of a string, a type or a comment", () => {
    const text = [
      'import { v } from "./v.ts" with { type: "macro" }',
      "// import(commented)",
      'type T = typeof import("./t.ts")',
      'export const a = () => import("./a.ts")',
      "export const b = (where: string) => import(where)",
      "export const c = (x: string) => import(`./${x}.ts`)",
      "export const d = () => import('./d.ts')",
      "export const e: T | number = v()",
    ].join("\n")
    expect(computedImports(text, "ts")).toEqual(["where", "`./${x}.ts`"])
  })
})

describe("the fakes gate's proofs", () => {
  const source = [
    'describe("the engine", () => {',
    '  it("signs in against the fakes only unpackaged", () => {',
    "    expect(on(false)).toBe(true)",
    "  })",
    "",
    '  it("names the packaged case", () => {',
    "    expect(on(true)).toBe(false)",
    "  })",
    "})",
  ].join("\n")
  const proof = (test: string, asserts: string) => ({ file: "engine.test.ts", test, asserts })

  it("hold when the named test case makes the assertion, and not when another one does", () => {
    expect(testCaseIn(source, "names the packaged case")).toContain("expect(on(true))")
    expect(
      proofHolds(proof("names the packaged case", "expect(on(true)).toBe(false)"), () => source),
    ).toBe(true)
    expect(
      proofHolds(
        proof("signs in against the fakes only unpackaged", "expect(on(true)).toBe(false)"),
        () => source,
      ),
    ).toBe(false)
    expect(proofHolds(proof("is gone", "expect(on(true)).toBe(false)"), () => source)).toBe(false)
  })

  it("hold in a top-level test case whose parameters wrap, to the line that closes it, and no further", () => {
    const wrapped = [
      'test("trusts the CA", async ({',
      "  launch,",
      "}) => {",
      "  expect(on(true)).toBe(false)",
      "})",
      "",
      'test("removes it", async () => {',
      "  expect(on(false)).toBe(true)",
      "})",
    ].join("\n")
    expect(proofHolds(proof("trusts the CA", "expect(on(true)).toBe(false)"), () => wrapped)).toBe(
      true,
    )
    expect(proofHolds(proof("trusts the CA", "expect(on(false)).toBe(true)"), () => wrapped)).toBe(
      false,
    )
  })

  it("hold in a test case whose title starts on the line after its call, before its details", () => {
    const tagged = [
      "test(",
      '  "trusts the CA (the system one)",',
      '  { tag: "@packaged" },',
      "  async ({ launch }) => {",
      "    expect(on(true)).toBe(false)",
      "  },",
      ")",
      "",
      'test("removes it", async () => {',
      "  expect(on(false)).toBe(true)",
      "})",
    ].join("\n")
    const title = "trusts the CA (the system one)"
    expect(proofHolds(proof(title, "expect(on(true)).toBe(false)"), () => tagged)).toBe(true)
    expect(proofHolds(proof(title, "expect(on(false)).toBe(true)"), () => tagged)).toBe(false)
    const itTagged = tagged
      .replace("test(\n", "it(\n")
      .replace('test("removes it"', 'it("removes it"')
    expect(itTagged).toStartWith("it(\n")
    expect(proofHolds(proof(title, "expect(on(true)).toBe(false)"), () => itTagged)).toBe(true)
    expect(proofHolds(proof(title, "expect(on(false)).toBe(true)"), () => itTagged)).toBe(false)
  })

  it("don't hold for a line after the test case's call closes: a describe's hook after it", () => {
    const followed = [
      'test.describe("the engine", () => {',
      '  test("checks", async () => {',
      "    expect(on(false)).toBe(true)",
      "  })",
      "",
      '  test.describe("more", () => {',
      "    test.beforeEach(() => {",
      "      expect(on(true)).toBe(false)",
      "    })",
      "  })",
      "})",
    ].join("\n")
    expect(proofHolds(proof("checks", "expect(on(false)).toBe(true)"), () => followed)).toBe(true)
    expect(proofHolds(proof("checks", "expect(on(true)).toBe(false)"), () => followed)).toBe(false)
    expect(testCaseIn(followed, "checks")?.endsWith("    expect(on(false)).toBe(true)\n  })")).toBe(
      true,
    )
  })

  it("don't hold when the assertion is only in a comment, a whole line's or a trailing one", () => {
    const commented = source.replace("    expect(on(true))", "    // expect(on(true))")
    const trailing = source.replace(
      "    expect(on(true)).toBe(false)",
      "    expect(on(false)).toBe(true) // expect(on(true)).toBe(false)",
    )
    for (const text of [commented, trailing])
      expect(
        proofHolds(proof("names the packaged case", "expect(on(true)).toBe(false)"), () => text),
      ).toBe(false)
  })

  it("don't hold when the test's title is only in a comment, though a test after it makes the assertion", () => {
    const commented = [
      '// test("checks", async () => {',
      "//   expect(on(true)).toBe(false)",
      "// })",
      'test("other", async () => {',
      "  expect(on(true)).toBe(false)",
      "})",
    ].join("\n")
    expect(testCaseIn(commented, "checks")).toBeUndefined()
    expect(proofHolds(proof("checks", "expect(on(true)).toBe(false)"), () => commented)).toBe(false)
  })

  it("don't hold when the assertion's line is in a block comment with no stars or a template literal, or has code after it", () => {
    const pin = "expect(on(true)).toBe(false)"
    const told = "    expect(on(true)).toBe(true)"
    const unstarred = source.replace(`    ${pin}`, `${told}\n    /*\n    ${pin}\n    */`)
    const template = source.replace(
      `    ${pin}`,
      `${told}\n    const note = \`\n    ${pin}\n    \``,
    )
    const after = source.replace(`    ${pin}`, `    ${pin}; ${told.trim()}`)
    expect(
      [unstarred, template, after].map((text) =>
        proofHolds(proof("names the packaged case", pin), () => text),
      ),
    ).toEqual([false, false, false])
  })

  it("don't hold when the assertion's line is in a template's head or middle, before or between its substitutions", () => {
    const pin = "expect(on(true)).toBe(false)"
    const told = "    expect(on(true)).toBe(true)"
    const head = source.replace(
      `    ${pin}`,
      `${told}\n    const note = \`\n    ${pin}\n    \${a}\``,
    )
    const middle = source.replace(
      `    ${pin}`,
      `${told}\n    const note = \`\${a}\n    ${pin}\n    \${b}\``,
    )
    expect(
      [head, middle].map((text) => proofHolds(proof("names the packaged case", pin), () => text)),
    ).toEqual([false, false])
  })

  it("hold when the assertion's line has a regular expression of slashes, which reads no comment in it", () => {
    const pin = 'expect(url.replace(/\\/\\//gu, "/")).toBe("a/b")'
    const slashed = source.replace("    expect(on(true)).toBe(false)", `    ${pin}`)
    expect(proofHolds(proof("names the packaged case", pin), () => slashed)).toBe(true)
  })

  it("hold when an assertion over several lines is that many lines of code in a row, and not with a line between, commented or changed", () => {
    const polled = [
      'it("polls", async () => {',
      "  await expect",
      "    .poll(read)",
      "    .toBe(1)",
      "})",
    ].join("\n")
    const pin = "await expect\n.poll(read)\n.toBe(1)"
    expect(proofHolds(proof("polls", pin), () => polled)).toBe(true)
    expect(
      [
        polled.replace("    .poll(read)\n", "    .poll(read)\n    .not\n"),
        polled.replace("    .poll(read)\n", "    .poll(read)\n    // read again\n"),
        polled.replace("    .toBe(1)", "    // .toBe(1)"),
        polled.replace("    .toBe(1)", "    .toBe(2)"),
      ].map((text) => proofHolds(proof("polls", pin), () => text)),
    ).toEqual([false, false, false, false])
  })

  it("hold when the assertion has a comment's and a template's marks in a string, and not once the string changes", () => {
    const pin = 'expect(urlOf(true)).toBe("http://host/*`x`*/")'
    const marked = source.replace("    expect(on(true)).toBe(false)", `    ${pin}`)
    expect(proofHolds(proof("names the packaged case", pin), () => marked)).toBe(true)
    const changed = marked.replace("http://host", "http://other")
    expect(proofHolds(proof("names the packaged case", pin), () => changed)).toBe(false)
  })

  it("run when the named test case is the one test that runs, and passes", () => {
    const root = treeOf({
      "package.json": "{}",
      "pkg/package.json": "{}",
      "pkg/src/guard.test.ts": [
        'import { expect, it } from "bun:test"',
        'it("is dev only", () => {',
        "  expect(1 + 1).toBe(2)",
        "})",
        'it("is dev only, and fails", () => {',
        "  expect(1 + 1).toBe(3)",
        "})",
        'it("is (dev) only?", () => {',
        "  expect(true).toBe(true)",
        "})",
      ].join("\n"),
    })
    const runs = (test: string) =>
      proofRuns(root, { file: "pkg/src/guard.test.ts", test, asserts: "expect" })
    expect(runs("is dev only")).toBe(true)
    expect(runs("is (dev) only?")).toBe(true)
    expect(runs("is dev only, and fails")).toBe(false)
    expect(runs("is gone")).toBe(false)
  })
})

describe("the fakes gate's test cases", () => {
  const CASE = 'it("holds", () => {\n  expect(1 + 1).toBe(2)\n})'
  const found = (source: string) => caseIn(codeOf(source), "holds") !== undefined

  it("finds a case by an it or test call that is code, whose title may start on the line after its parenthesis", () => {
    expect(found(CASE)).toBe(true)
    expect(
      found(
        'test(\n  "holds",\n  { tag: "@packaged" },\n  async () => {\n    expect(1 + 1).toBe(2)\n  },\n)',
      ),
    ).toBe(true)
  })

  it("finds no case in a title that a comment, a string or a template holds, or in a call whose name only ends in it or test", () => {
    for (const source of [
      `// ${CASE}`,
      `/*\n${CASE}\n*/`,
      `const text = \`${CASE}\``,
      `const text = '${CASE.replaceAll('"', '\\"')}'`,
      `submit("holds", () => {})`,
      `latest("holds", () => {})`,
    ])
      expect(found(source), source).toBe(false)
  })

  it("flags a skip or a failure expected on a test or describe, and not a failing Effect, Stream or Result", () => {
    const skipsIn = (source: string) => {
      const code = codeOf(source)
      const span = caseIn(code, "holds")
      return span === undefined ? undefined : skipsOf(code, span)
    }
    expect(skipsIn(CASE)).toEqual([])
    expect(
      skipsIn(
        `const bad = Effect.fail(1)\nconst worse = Stream.fail(2)\nconst none = Result.fail(3)\n${CASE.replace("expect(1 + 1)", "expect(Exit.fail(1))")}`,
      ),
    ).toEqual([])
    for (const around of [
      `describe.skip("a", () => {\n${CASE}\n})`,
      `${CASE.replace("expect(1 + 1)", "it.skip(); expect(1 + 1)")}`,
      `${CASE.replace("expect(1 + 1)", "testInfo.skip(); expect(1 + 1)")}`,
      `${CASE.replace("expect(1 + 1)", "test.fixme(); expect(1 + 1)")}`,
      `test.describe.skip("a", () => {\n${CASE}\n})`,
      `${CASE.replace("expect(1 + 1)", "test.fail(); expect(1 + 1)")}`,
      `test.describe("a", () => {\n  test.beforeEach(() => test.fail())\n${CASE}\n})`,
      `test.skip(process.env.CI === undefined)\n${CASE}`,
      `test.describe.fixme("a", () => {\n${CASE}\n})`,
      `test.describe("outer", () => {\n  test.fail()\n  test.describe("a", () => {\n${CASE}\n})\n})`,
    ])
      expect(skipsIn(around)?.length, around).toBeGreaterThan(0)
    for (const elsewhere of [
      `${CASE}\ntest("other", () => {\n  test.skip()\n})`,
      `${CASE}\ntest.describe.skip("b", () => {\n  test.fail()\n})`,
      `${CASE}\ntest.skip("other", () => {})`,
    ])
      expect(skipsIn(elsewhere), elsewhere).toEqual([])
  })

  it("flags a test focused with only anywhere in the file, as it leaves this case unrun", () => {
    const flagged = (source: string) => caseFaultOf(source, "holds")?.includes("focused") === true
    for (const focused of [
      'test.only("other", () => {})',
      'it.only("other", () => {})',
      'describe.only("other", () => {\n  it("inside", () => {})\n})',
      'test.describe.only("other", () => {})',
      'test.describe.serial.only("other", () => {})',
      "test\n  .only(\n    'other', () => {})",
    ]) {
      expect(flagged(`${CASE}\n${focused}`), focused).toBe(true)
      expect(flagged(`${focused}\n${CASE}`), focused).toBe(true)
    }
    expect(caseFaultOf(`${CASE}\n${CASE.replace("holds", "other")}`, "holds")).toBeUndefined()
    for (const other of [
      'const a = [].only("x")',
      'const a = [1].only("x")',
      'const a = options.only("x")',
      'const a = submit.only("x")',
      'const b = reportonly("x")',
      '// test.only("x", () => {})',
      '/* it.only("x") */',
      'const s = "test.only(\\"x\\")"',
    ])
      expect(caseFaultOf(`${CASE}\n${other}`, "holds"), other).toBeUndefined()
  })

  it("says a test focused with only leaves a case unrun, and not that the case is skipped or marked to fail", () => {
    const why = caseFaultOf(`${CASE}\nit.only("other", () => {})`, "holds") ?? ""
    expect(why).toContain("focused")
    expect(why).not.toContain("skipped")
    expect(why).toContain('line 4: it.only("other", () => {})')
    const both =
      caseFaultOf(`describe.skip("a", () => {\n${CASE}\n})\nit.only("other", () => {})`, "holds") ??
      ""
    expect(both).toContain("skipped, or marked to fail: line 1: describe.skip(")
    expect(both).toContain("focused")
  })

  it("says why a case can't be counted on: unreadable, no call, skipped, or asserting nothing", () => {
    expect(caseFaultOf(CASE, "holds")).toBeUndefined()
    expect(caseFaultOf(`const s = "unterminated\n${CASE}`, "holds")).toContain(
      "can't be read as code",
    )
    expect(caseFaultOf(`it.todo("holds")`, "holds")).toContain(
      "is no it(...) or test(...) call in code",
    )
    expect(caseFaultOf(`it.skip("holds", () => {\n  expect(1 + 1).toBe(2)\n})`, "holds")).toContain(
      "is no it(...)",
    )
    expect(caseFaultOf(`describe.skip("a", () => {\n${CASE}\n})`, "holds")).toContain(
      "is skipped, or marked to fail: line 1",
    )
    expect(caseFaultOf('it("holds", () => {\n  // expect(1 + 1).toBe(2)\n})', "holds")).toContain(
      "asserts nothing",
    )
    expect(caseFaultOf('it("holds", () => {\n  const s = "expect(1 + 1)"\n})', "holds")).toContain(
      "asserts nothing",
    )
    expect(spanOf(codeOf(CASE), caseIn(codeOf(CASE), "holds")).text).toContain("expect(1 + 1)")
  })

  it("allows as an assertion helper only a function e2e/fixtures.ts exports that asserts something", () => {
    const fixtures = codeOf(textIn(ROOT)("e2e/fixtures.ts"), "e2e/fixtures.ts").code
    for (const helper of shrinkOnly(ASSERTION_HELPERS, 1)) {
      const declared = new RegExp(`^export (?:async )?function ${helper}(\\([^]*?^\\})`, "mu")
      expect(fixtures).toMatch(declared)
      const asCase = `it("${helper}", async function ${declared.exec(fixtures)?.[1]})`
      expect(caseFaultOf(asCase, helper), helper).toBeUndefined()
    }
  })

  it("counts a call to expect, expect.poll or an assertion helper as an assertion, unless it is on one literal", () => {
    const fault = (call: string) => caseFaultOf(`it("holds", () => {\n  ${call}\n})`, "holds")
    for (const call of [
      "expect(1 + 1).toBe(2)",
      "expect(value).toBe(true)",
      "expect(await read()).toBe(true)",
      'expect("a".length).toBe(1)',
      "await expect.poll(read).toBe(2)",
      "await expectCleanRunbook(page)",
    ])
      expect(fault(call), call).toBeUndefined()
    for (const call of [
      "expect(true).toBe(true)",
      "expect(false).toBe(false)",
      "expect(1).toBe(1)",
      'expect("a").toBe("a")',
      "expect(null).toBeNull()",
      "expectTypeOf(value).toBeString()",
      "expecting(value)",
    ])
      expect(fault(call), call).toContain("asserts nothing")
  })
})

describe("the fakes gate's scanner", () => {
  const scanned = (sources: ReadonlyArray<{ source: string; file?: string }>, within = 5_000) => {
    const fakes = JSON.stringify(path.join(import.meta.dir, "fakes.ts"))
    const script = `const { codeOf } = await import(${fakes}); try { codeOf(process.env.SOURCE ?? "", process.env.FILE || undefined); console.log("read") } catch (error) { console.log(String(error)) }`
    return Promise.all(
      sources.map(async ({ source, file }) => {
        const run = Bun.spawn({
          cmd: [process.execPath, "-e", script],
          env: { ...process.env, SOURCE: source, FILE: file ?? "" },
          stdout: "pipe",
          timeout: within,
        })
        const out = (await new Response(run.stdout).text()).trim()
        return (await run.exited) === 0 ? out : `no end (${run.signalCode})`
      }),
    )
  }
  const stops = (at: string, before: string) =>
    `Error: TypeScript's scanner reads no further in ${at}: a PrivateIdentifier token "" before ${JSON.stringify(before)}`

  it("throws where TypeScript's scanner reads no further, rather than loop: a bare #, one that starts no private name, and an entity in a .tsx file's JSX", async () => {
    expect(
      await scanned([
        { source: "#" },
        { source: "#1" },
        { source: "a #1 b" },
        { source: "const a = 1\nconst b = &#1;" },
        { source: "<kbd>&#8984;O</kbd>", file: "welcomeWays.tsx" },
      ]),
    ).toEqual([
      stops("the source, at line 1 (offset 0)", "#"),
      stops("the source, at line 1 (offset 0)", "#1"),
      stops("the source, at line 1 (offset 2)", "#1 b"),
      stops("the source, at line 2 (offset 23)", "#1;"),
      stops("welcomeWays.tsx, at line 1 (offset 6)", "#8984;O</kbd"),
    ])
  })

  it("reads a template's text after a substitution as text, its stack telling the template's } from a block's, so a # there throws nothing", async () => {
    const source = "const mdx = `${title}\n# Heading\n`\nconst next = 1"
    expect(await scanned([{ source }])).toEqual(["read"])
    expect(codeOf(source).code).toBe("const mdx = `${title}\n         \n`\nconst next = 1")
  })

  const pattern = (literal: string) =>
    `${literal.slice(0, 1)}${" ".repeat(literal.lastIndexOf("/") - 1)}${literal.slice(literal.lastIndexOf("/"))}`

  it("reads satisfies, decorators, and regular expressions with quotes, slashes, parentheses and a comment's marks, whose patterns are no code", () => {
    const quoted = "/[\"'`(]\\/*x(?=\\))/gu"
    const opened = "/^Open \\(:\\d+\\) \\/\\/ \\/\\*/"
    const source = [
      "@sealed",
      "class Box {",
      "  @field() readonly size = 1",
      "}",
      'const options = { name: "box" } satisfies Options',
      `const pattern = ${quoted}`,
      'const joined = url.replace(/\\/\\//gu, "/")',
      "const half = size / 2 / options.size",
      "const mean = (a + b) / 2 + (c) / 4",
      "const share = parts[0] / 2 + parts[1] / 4",
      "const note = `head ${a} middle ${b} tail`",
      `expect(text).toMatch(${opened})`,
    ].join("\n")
    expect(faultsOf(source)).toEqual([])
    const { text, code } = codeOf(source)
    expect(text).toBe(source)
    expect(code.split("\n")).toEqual([
      "@sealed",
      "class Box {",
      "  @field() readonly size = 1",
      "}",
      'const options = { name: "   " } satisfies Options',
      `const pattern = ${pattern(quoted)}`,
      'const joined = url.replace(/    /gu, " ")',
      "const half = size / 2 / options.size",
      "const mean = (a + b) / 2 + (c) / 4",
      "const share = parts[0] / 2 + parts[1] / 4",
      "const note = `     ${a}        ${b}     `",
      `expect(text).toMatch(${pattern(opened)})`,
    ])
  })

  it("reads a shebang as no fault, and finds a token it doesn't know, each kind of unterminated token, a } that closes nothing, and a { or template never closed", () => {
    expect(faultsOf("#!/usr/bin/env bun\nconst a = 1\n")).toEqual([])
    expect(faultsOf("const a = 1 \\ 2")).toEqual(["line 1: `\\`, which is no token"])
    expect(faultsOf('const a = 1\nconst b = "open\nconst c = 2')).toEqual([
      "line 2: an unterminated string",
    ])
    expect(faultsOf("const a = `open")).toEqual(["line 1: an unterminated template"])
    expect(faultsOf("const a = /open\nconst b = 2")).toEqual([
      "line 1: an unterminated regular expression",
    ])
    expect(faultsOf("/* open")).toEqual(["line 1: an unterminated comment"])
    expect(faultsOf("}\n")).toEqual(["line 1: a } that closes nothing"])
    expect(faultsOf("if (a) {\n  b()\n")).toEqual(["line 1: a { never closed"])
    expect(faultsOf("const a = `${b\n")).toEqual(["line 1: a template's ${ never closed"])
  })

  it("blanks an unterminated string's, template's or regular expression's contents in code to the end of its line, its last character too", () => {
    expect(
      ['const b = "open\nconst c = 2', "const b = `open", "const b = /open\nconst c = 2"].map(
        (source) => codeOf(source).code,
      ),
    ).toEqual(['const b = "    \nconst c = 2', "const b = `    ", "const b = /    \nconst c = 2"])
  })

  it("reads every file the gates read, each TypeScript, not TSX, with no fault", () => {
    const files = [
      ...new Set([
        ...[...Object.values(GUARDED), ...Object.values(SWITCHES)].flatMap((guard) => [
          ...guard.entry.map((entry) => entry.file),
          guard.proof.file,
        ]),
        ...LEDGER.map(({ file }) => file),
      ]),
    ]
    expect(files.length).toBeGreaterThan(30)
    expect(files.filter((file) => !file.endsWith(".ts"))).toEqual([])
    const read = textIn(ROOT)
    expect(
      files.flatMap((file) => faultsOf(read(file)).map((fault) => `${file} ${fault}`)),
    ).toEqual([])
  })
})

describe("the fakes gate's entry calls", () => {
  it("are the text from the callee's name to the parenthesis that closes its call, and not a longer name's", () => {
    const code = "window({ dev: isDev })\nmyEngine(1)\nengine({ dev: isDev, at: f(x) })\nengine(2)"
    expect(callIn(code, "engine")).toBe("engine({ dev: isDev, at: f(x) })")
    expect(callIn(code, "gone")).toBeUndefined()
    expect(callIn("engine({ dev: f(x) ", "engine")).toBeUndefined()
  })
})

describe("the fakes gate's verdict", () => {
  const importer = (file: string): Importer => ({
    entry: "main.ts",
    importer: file,
    fakes: ["fake.ts"],
    via: ["main.ts"],
  })
  const guard = {
    guard: "devOn",
    entry: [{ file: "main.ts", call: "engine", passes: ["dev: isDev,"] }],
    proof: {
      file: "engine.test.ts",
      test: "is dev only",
      asserts: "expect(devOn(true)).toBe(false)",
    },
    why: "dev only",
  }
  const texts: Readonly<Record<string, string>> = {
    "main.ts": "engine({\n  dev: isDev,\n})",
    "told.ts": "window({ dev: isDev, })\nengine({\n  // dev: isDev,\n  dev: false,\n})",
    "trailing.ts": "engine({\n  dev: false, // dev: isDev,\n})",
    "inline.ts": "engine({ dev: false, other: { dev: isDev, } })",
    "unstarred.ts": "engine({\n  dev: false,\n  /*\n  dev: isDev,\n  */\n})",
    "template.ts": "engine({\n  dev: false,\n  note: `\n  dev: isDev,\n  `,\n})",
    "after.ts": "engine({\n  dev: isDev, dev: false,\n})",
    "strings.ts": 'engine({\n  at: "http://host/*(`",\n  dev: isDev,\n})',
    "engine.test.ts": 'it("is dev only", () => {\n  expect(devOn(true)).toBe(false)\n})',
    "named.test.ts": 'it("is dev only", () => {\n  expect(devOn(false)).toBe(true)\n})',
    "failing.test.ts": 'it("is dev only", () => {\n  expect(devOn(true)).toBe(false)\n})',
    "twice.test.ts":
      'it("is dev only", () => {\n  expect(devOn(true)).toBe(false)\n  expect(devOn(true)).toBe(false)\n})',
    "unread.ts": 'engine({\n  dev: isDev,\n  at: "open\n})',
  }

  it("names an importer past no guard, an entry with no real provider, a computed import and each stale line, a proof made twice among them, and each stale switch, which no importer need load", () => {
    const verdict = verdictOf(
      {
        importers: [
          importer("cli.ts"),
          importer("engine.ts"),
          importer("named.ts"),
          importer("told.ts"),
          importer("trailing.ts"),
          importer("inline.ts"),
          importer("unstarred.ts"),
          importer("template.ts"),
          importer("after.ts"),
          importer("strings.ts"),
          importer("failing.ts"),
          importer("twice.ts"),
          importer("unread.ts"),
        ],
        real: { "main.ts": ["picks.ts"], "cli.ts": [] },
        computed: { "wasm.ts": ["path"], "new.ts": ["where"] },
      },
      {
        guarded: {
          "engine.ts": guard,
          "named.ts": { ...guard, proof: { ...guard.proof, file: "named.test.ts" } },
          "told.ts": { ...guard, entry: [{ ...guard.entry[0]!, file: "told.ts" }] },
          "trailing.ts": { ...guard, entry: [{ ...guard.entry[0]!, file: "trailing.ts" }] },
          "inline.ts": { ...guard, entry: [{ ...guard.entry[0]!, file: "inline.ts" }] },
          "unstarred.ts": { ...guard, entry: [{ ...guard.entry[0]!, file: "unstarred.ts" }] },
          "template.ts": { ...guard, entry: [{ ...guard.entry[0]!, file: "template.ts" }] },
          "after.ts": { ...guard, entry: [{ ...guard.entry[0]!, file: "after.ts" }] },
          "strings.ts": { ...guard, entry: [{ ...guard.entry[0]!, file: "strings.ts" }] },
          "failing.ts": { ...guard, proof: { ...guard.proof, file: "failing.test.ts" } },
          "twice.ts": { ...guard, proof: { ...guard.proof, file: "twice.test.ts" } },
          "unread.ts": { ...guard, entry: [{ ...guard.entry[0]!, file: "unread.ts" }] },
          "gone.ts": guard,
        },
        switches: {
          "on.ts": guard,
          "told-switch.ts": { ...guard, entry: [{ ...guard.entry[0]!, file: "told.ts" }] },
          "named-switch.ts": { ...guard, proof: { ...guard.proof, file: "named.test.ts" } },
        },
        computed: { "wasm.ts": "the wasm", "old.ts": "was here" },
      },
      (file) => texts[file] ?? "",
      (proof) => proof.file !== "failing.test.ts",
    )
    expect({ ...verdict, unguarded: verdict.unguarded.map((found) => found.importer) }).toEqual({
      unguarded: ["cli.ts"],
      staleGuards: [
        {
          file: "named.ts",
          why: 'named.test.ts\'s "is dev only" no longer asserts `expect(devOn(true)).toBe(false)`',
        },
        { file: "told.ts", why: "told.ts's engine(…) no longer passes `dev: isDev,`" },
        { file: "trailing.ts", why: "trailing.ts's engine(…) no longer passes `dev: isDev,`" },
        { file: "inline.ts", why: "inline.ts's engine(…) no longer passes `dev: isDev,`" },
        { file: "unstarred.ts", why: "unstarred.ts's engine(…) no longer passes `dev: isDev,`" },
        { file: "template.ts", why: "template.ts's engine(…) no longer passes `dev: isDev,`" },
        { file: "after.ts", why: "after.ts's engine(…) no longer passes `dev: isDev,`" },
        {
          file: "failing.ts",
          why: "failing.test.ts's \"is dev only\" doesn't run as one test that passes",
        },
        {
          file: "twice.ts",
          why: "twice.test.ts's \"is dev only\" asserts `expect(devOn(true)).toBe(false)` 2 times, so the proof doesn't say which",
        },
        {
          file: "unread.ts",
          why: "unread.ts can't be read as code: line 3: an unterminated string",
        },
        { file: "gone.ts", why: "no entry loads a fake through it" },
      ],
      staleSwitches: [
        { file: "told-switch.ts", why: "told.ts's engine(…) no longer passes `dev: isDev,`" },
        {
          file: "named-switch.ts",
          why: 'named.test.ts\'s "is dev only" no longer asserts `expect(devOn(true)).toBe(false)`',
        },
      ],
      noReal: ["cli.ts"],
      computed: ["new.ts: import(where)"],
      staleComputed: ["old.ts"],
    })
  })
})

describe("the fakes gate's exit and stale lines", () => {
  const none = {
    unguarded: [],
    staleGuards: [],
    staleSwitches: [],
    noReal: [],
    computed: [],
    staleComputed: [],
  }

  it("exits 1 on a failure of each kind alone, and 0 with none", () => {
    expect(exitCodeOf(none)).toBe(0)
    const importer: Importer = { entry: "main.ts", importer: "a.ts", fakes: ["fake.ts"], via: [] }
    expect(
      [
        { unguarded: [importer] },
        { staleGuards: [{ file: "a.ts", why: "no entry loads a fake through it" }] },
        { staleSwitches: [{ file: "a.ts", why: "main.ts no longer passes `on: isDev,`" }] },
        { noReal: ["main.ts"] },
        { computed: ["a.ts: import(where)"] },
        { staleComputed: ["a.ts"] },
      ].map((one) => exitCodeOf({ ...none, ...one })),
    ).toEqual([1, 1, 1, 1, 1, 1])
  })

  it("prints each stale guard, then each stale switch, then each stale computed import, on a line of its own", () => {
    expect(
      staleLinesOf({
        ...none,
        staleGuards: [{ file: "engine.ts", why: "no entry loads a fake through it" }],
        staleSwitches: [{ file: "trash.ts", why: "main.ts no longer passes `on: isDev,`" }],
        staleComputed: ["loader.ts"],
      }),
    ).toEqual([
      "STALE GUARD engine.ts: no entry loads a fake through it",
      "STALE SWITCH trash.ts: main.ts no longer passes `on: isDev,`",
      "STALE COMPUTED loader.ts: no entry loads it with a computed import()",
    ])
  })
})

describe("the fakes in this tree", () => {
  const fakes = fakesIn(ROOT)

  it("are the fake provider's core, the blocks' scripts, and each credential block's script", () => {
    expect(fakes.slice(0, 2)).toEqual(["packages/core/src/credential/fake.ts", "blocks/fakes.ts"])
    expect(fakes).toContain("blocks/aws-auth/fake.ts")
  })

  it("reach the app's main process only behind its dev mode, each guard's entry and proof holding, and each proof running", () => {
    const app = importersOf(ROOT, "packages/app-main/src/main.ts", fakes)
    expect(app.length).toBeGreaterThan(0)
    const all = ENTRIES.flatMap((entry) => importersOf(ROOT, entry, fakes))
    const verdict = verdictOf(
      { importers: all, real: {}, computed: {} },
      { guarded: GUARDED, switches: {}, computed: {} },
      textIn(ROOT),
      (proof) => proofRuns(ROOT, proof),
    )
    expect(app.filter(({ importer }) => !Object.hasOwn(GUARDED, importer))).toEqual([])
    expect(verdict.staleGuards).toEqual([])
  })

  it("leave the app's test-only switches off in a packaged app: main passes each `app.isPackaged`, and each proof holds and runs", () => {
    expect(Object.values(SWITCHES).map(({ guard }) => guard)).toEqual([
      "insecureSessionKeyOn",
      "agentPort",
      "testTrashFolderOn",
    ])
    const verdict = verdictOf(
      { importers: [], real: {}, computed: {} },
      { guarded: {}, switches: SWITCHES, computed: {} },
      textIn(ROOT),
      (proof) => proofRuns(ROOT, proof),
    )
    expect(verdict.staleSwitches).toEqual([])
  })

  it("leave each entry no computed import() but those COMPUTED names", () => {
    const computed = Object.assign({}, ...ENTRIES.map((entry) => computedIn(ROOT, entry)))
    const verdict = verdictOf(
      { importers: [], real: {}, computed },
      { guarded: {}, switches: {}, computed: COMPUTED },
      textIn(ROOT),
      () => true,
    )
    expect({ computed: verdict.computed, stale: verdict.staleComputed }).toEqual({
      computed: [],
      stale: [],
    })
  })
})
