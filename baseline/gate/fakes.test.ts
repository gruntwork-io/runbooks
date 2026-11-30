import { afterAll, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { ENTRIES, fakesIn, GUARDED, type Importer, importersOf, verdictOf } from "./fakes.ts"

const ROOT = path.resolve(import.meta.dir, "../..")
const textIn = (root: string) => (file: string) => readFileSync(path.join(root, file), "utf8")

/** A tree of `files`, by path, with the tsconfig.packages.json the import graph reads. */
function treeOf(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(path.join(tmpdir(), "baseline-fakes-"))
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

const trees: Array<string> = []
afterAll(() => {
  for (const root of trees) rmSync(root, { recursive: true, force: true })
})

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
    trees.push(root)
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

describe("the fakes gate's verdict", () => {
  const importer = (file: string): Importer => ({
    entry: "main.ts",
    importer: file,
    fakes: ["fake.ts"],
    via: ["main.ts"],
  })
  const guard = { guard: "devOn", test: "engine.test.ts", why: "dev only" }

  it("names an importer GUARDED does not, and a guard no importer or test bears out", () => {
    const tests: Readonly<Record<string, string>> = {
      "engine.test.ts": "expect(devOn(true)).toBe(false)",
      "named.test.ts": "it mentions devOn but never calls it",
    }
    const verdict = verdictOf(
      [importer("cli.ts"), importer("engine.ts"), importer("named.ts")],
      { "engine.ts": guard, "named.ts": { ...guard, test: "named.test.ts" }, "gone.ts": guard },
      (file) => tests[file] ?? "",
    )
    expect({
      unguarded: verdict.unguarded.map((found) => found.importer),
      stale: verdict.stale,
    }).toEqual({ unguarded: ["cli.ts"], stale: ["named.ts", "gone.ts"] })
  })
})

describe("the fakes in this tree", () => {
  it("are the fake provider's core, the blocks' scripts, and each credential block's script", () => {
    expect(fakesIn(ROOT).slice(0, 2)).toEqual([
      "packages/core/src/credential/fake.ts",
      "blocks/fakes.ts",
    ])
    expect(fakesIn(ROOT)).toContain("blocks/aws-auth/fake.ts")
  })

  it("reach the app's main process only behind its dev mode, as GUARDED says, each guard borne out", () => {
    const fakes = fakesIn(ROOT)
    const app = importersOf(ROOT, "packages/app-main/src/main.ts", fakes)
    expect(app.length).toBeGreaterThan(0)
    expect(verdictOf(app, GUARDED, textIn(ROOT)).unguarded).toEqual([])
    const all = ENTRIES.flatMap((entry) => importersOf(ROOT, entry, fakes))
    expect(verdictOf(all, GUARDED, textIn(ROOT)).stale).toEqual([])
  })
})
