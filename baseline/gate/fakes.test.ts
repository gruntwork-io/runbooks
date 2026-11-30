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
  proofHolds,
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
    proof: {
      file: "engine.test.ts",
      test: "is dev only",
      asserts: "expect(devOn(true)).toBe(false)",
    },
    why: "dev only",
  }
  const tests: Readonly<Record<string, string>> = {
    "engine.test.ts": 'it("is dev only", () => {\n  expect(devOn(true)).toBe(false)\n})',
    "named.test.ts": 'it("is dev only", () => {\n  expect(devOn(false)).toBe(true)\n})',
  }

  it("names an importer past no guard, an entry with no real provider, a computed import and each stale line", () => {
    const verdict = verdictOf(
      {
        importers: [importer("cli.ts"), importer("engine.ts"), importer("named.ts")],
        real: { "main.ts": ["picks.ts"], "cli.ts": [] },
        computed: { "wasm.ts": ["path"], "new.ts": ["where"] },
      },
      {
        guarded: {
          "engine.ts": guard,
          "named.ts": { ...guard, proof: { ...guard.proof, file: "named.test.ts" } },
          "gone.ts": guard,
        },
        computed: { "wasm.ts": "the wasm", "old.ts": "was here" },
      },
      (file) => tests[file] ?? "",
    )
    expect({ ...verdict, unguarded: verdict.unguarded.map((found) => found.importer) }).toEqual({
      unguarded: ["cli.ts"],
      staleGuards: ["named.ts", "gone.ts"],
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

  it("reach the app's main process only behind its dev mode, each guard's proof holding", () => {
    const app = importersOf(ROOT, "packages/app-main/src/main.ts", fakes)
    expect(app.length).toBeGreaterThan(0)
    const all = ENTRIES.flatMap((entry) => importersOf(ROOT, entry, fakes))
    const verdict = verdictOf(
      { importers: all, real: {}, computed: {} },
      { guarded: GUARDED, computed: {} },
      textIn(ROOT),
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
    )
    expect({ computed: verdict.computed, stale: verdict.staleComputed }).toEqual({
      computed: [],
      stale: [],
    })
  })
})
