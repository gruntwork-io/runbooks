import { afterAll, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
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
  proofHolds,
  proofRuns,
  realPickersOf,
  testCaseIn,
  verdictOf,
} from "./fakes.ts"

const ROOT = path.resolve(import.meta.dir, "../..")
const textIn = (root: string) => (file: string) => readFileSync(path.join(root, file), "utf8")

const trees: Array<string> = []
afterAll(() => {
  for (const root of trees) rmSync(root, { recursive: true, force: true })
})

/** A tree of `files`, by path, with the tsconfig.packages.json the import graph reads. */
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

describe("the fakes gate's scanner", () => {
  /**
   * What codeOf does with each source: "read", the error it throws, or "no
   * end". Each scans in a bun of its own, killed at `within` ms, so a scan
   * that never ends fails the test rather than hold it.
   */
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
  }, 15_000)

  it("reads a template's text after a substitution as text, its stack telling the template's } from a block's, so a # there throws nothing", async () => {
    const source = "const mdx = `${title}\n# Heading\n`\nconst next = 1"
    expect(await scanned([{ source }])).toEqual(["read"])
    expect(codeOf(source).code).toBe("const mdx = `${title}\n         \n`\nconst next = 1")
  }, 15_000)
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
  }

  it("names an importer past no guard, an entry with no real provider, a computed import and each stale line", () => {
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
          "gone.ts": guard,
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
        { file: "gone.ts", why: "no entry loads a fake through it" },
      ],
      noReal: ["cli.ts"],
      computed: ["new.ts: import(where)"],
      staleComputed: ["old.ts"],
    })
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
      { guarded: GUARDED, computed: {} },
      textIn(ROOT),
      (proof) => proofRuns(ROOT, proof),
    )
    expect(app.filter(({ importer }) => !Object.hasOwn(GUARDED, importer))).toEqual([])
    expect(verdict.staleGuards).toEqual([])
  })

  it("leave each entry no computed import() but those COMPUTED names", () => {
    const computed = Object.assign({}, ...ENTRIES.map((entry) => computedIn(ROOT, entry)))
    const verdict = verdictOf(
      { importers: [], real: {}, computed },
      { guarded: {}, computed: COMPUTED },
      textIn(ROOT),
      () => true,
    )
    expect({ computed: verdict.computed, stale: verdict.staleComputed }).toEqual({
      computed: [],
      stale: [],
    })
  })
})
