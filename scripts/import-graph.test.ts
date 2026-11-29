/**
 * Every client loads each block's block.ts, the renderer included, so
 * nothing it loads, through its own imports or the core's, may be a Node or
 * Bun built-in, React or a view. no-node-in-block-ts and no-react-in-block-ts
 * read block.ts's own imports; this follows the rest.
 *
 * A block shares code with another only through blocks/core: no file in a
 * block's folder loads one in another's, nor the registry, or imports a
 * type from one, so a block is added or removed as one folder.
 *
 * A window test file installs its page (testDom.ts) before it loads what
 * decides, as it loads, whether there is one: bun runs every test file in
 * one global, so what loaded without a page in one file has none in the
 * files after it.
 */
import { describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { isBuiltin } from "node:module"
import { tmpdir } from "node:os"
import path from "node:path"
import { type ImportGraph, type Loaded, importGraph } from "./import-graph.ts"

const REPO = path.resolve(import.meta.dirname, "..")
const REACT = /^react(-dom)?(\/|$)/

/** `files`, with the aliases `paths`, in a temporary folder, and the import graph of `entry` there. */
function graphOf(
  files: Record<string, string>,
  paths: Record<string, ReadonlyArray<string>>,
  entry: string,
  options?: Parameters<typeof importGraph>[2],
): ImportGraph {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "runbooks-graph-")))
  try {
    const config = { compilerOptions: { paths } }
    writeFileSync(path.join(root, "tsconfig.packages.json"), JSON.stringify(config))
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
      writeFileSync(path.join(root, file), text)
    }
    return importGraph(root, entry, options)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

/** An import path, as `entry -> ... -> module`. */
const chain = ({ name, via }: Loaded) => [...via, name].join(" -> ")

/** Each import path to a built-in, React or a view. */
function forbidden({ files, modules }: ImportGraph): string[] {
  return [
    ...modules.filter(({ name }) => isBuiltin(name) || REACT.test(name)).map(chain),
    ...files.filter(({ name }) => name.endsWith(".tsx")).map(chain),
  ]
}

/**
 * Each import path from `file`, in a block's folder, to a file under
 * blocks/ outside that folder and blocks/core: another block's, or the
 * registry, which loads them all.
 */
function otherBlocks(file: string, { files }: ImportGraph): string[] {
  const own = `${file.split("/").slice(0, 2).join("/")}/`
  return files
    .filter(
      ({ name }) =>
        name.startsWith("blocks/") && !name.startsWith(own) && !name.startsWith("blocks/core/"),
    )
    .map(chain)
}

describe("importGraph", () => {
  it("follows relative imports, aliases and string import(), and not type imports", () => {
    const graph = graphOf(
      {
        "blocks/command/block.ts": [
          'import { Effect } from "effect"',
          'import type { ReactNode } from "react"',
          'import { quote } from "./quote.ts"',
          'export { script } from "@runbooks/core/domain/exec/script"',
          'export const view = () => import("./lazy.tsx")',
          "export const use = [Effect, quote]",
        ].join("\n"),
        "blocks/command/quote.ts": 'import { join } from "node:path"\nexport const quote = join\n',
        "blocks/command/lazy.tsx": 'export * from "react"\n',
        "packages/core/src/domain/exec/script.ts": [
          'import { Schema } from "effect"',
          'import { createHash } from "crypto"',
          "export const script = [Schema, createHash]",
        ].join("\n"),
      },
      { "@runbooks/core/domain/*": ["./packages/core/src/domain/*.ts"] },
      "blocks/command/block.ts",
    )
    const block = "blocks/command/block.ts"

    expect(graph.files).toEqual([
      { name: block, via: [] },
      { name: "blocks/command/quote.ts", via: [block] },
      { name: "packages/core/src/domain/exec/script.ts", via: [block] },
      { name: "blocks/command/lazy.tsx", via: [block] },
    ])
    expect(graph.modules).toEqual([
      { name: "effect", via: [block] },
      { name: "node:path", via: [block, "blocks/command/quote.ts"] },
      { name: "crypto", via: [block, "packages/core/src/domain/exec/script.ts"] },
      { name: "react", via: [block, "blocks/command/lazy.tsx"] },
    ])
    expect(forbidden(graph)).toEqual([
      `${block} -> blocks/command/quote.ts -> node:path`,
      `${block} -> packages/core/src/domain/exec/script.ts -> crypto`,
      `${block} -> blocks/command/lazy.tsx -> react`,
      `${block} -> blocks/command/lazy.tsx`,
    ])
  })

  it("follows no import(), anywhere, when asked for what loads before the entry runs", () => {
    const graph = graphOf(
      {
        "page.test.ts": [
          'import { view } from "./view.tsx"',
          'const { later } = await import("./later.tsx")',
          "export const use = [view, later]",
        ].join("\n"),
        "view.tsx": 'import "react"\nexport const view = () => import("cmdk")\n',
        "later.tsx": 'export * from "@radix-ui/react-popover"\n',
      },
      {},
      "page.test.ts",
      { staticOnly: true },
    )
    expect(graph.files.map(({ name }) => name)).toEqual(["page.test.ts", "view.tsx"])
    expect(graph.modules.map(chain)).toEqual(["page.test.ts -> view.tsx -> react"])
  })
})

/**
 * What decides, as it loads, whether there is a page: React DOM's client,
 * which Testing Library loads, and Radix's layout effect, which Radix's
 * popover loads, and cmdk with it. Loaded with none, Radix's popover never
 * opens.
 */
const DECIDES_AS_IT_LOADS = /^(react-dom\/client|@testing-library\/react|@radix-ui\/|cmdk$)/

describe("each window test file", () => {
  const tests = [
    ...new Bun.Glob("packages/app-renderer/src/**/*.test.{ts,tsx}").scanSync({ cwd: REPO }),
  ].sort()

  it("is found", () => {
    expect(tests).toContain("packages/app-renderer/src/formView.test.tsx")
  })

  it.each(tests)(
    "%s loads nothing that decides whether there is a page before it installs one",
    (test) => {
      const { modules } = importGraph(REPO, test, { staticOnly: true })
      expect(modules.filter(({ name }) => DECIDES_AS_IT_LOADS.test(name)).map(chain)).toEqual([])
    },
  )
})

describe("importGraph, with types", () => {
  it("follows each form of a type-only import as well as what loads", () => {
    const entry = "entry.ts"
    const graph = graphOf(
      {
        [entry]: [
          'import type { A } from "./a.ts"',
          'import { type B } from "./b.ts"',
          'export type { C } from "./c.ts"',
          'export type * from "./d.ts"',
          'type E = typeof import("./e.ts")',
          "let f: import('./f.ts').F",
          'import { g } from "./g.ts"',
          "export const use = [g, f]",
        ].join("\n"),
        ...Object.fromEntries(["a", "b", "c", "d", "e", "f", "g"].map((n) => [`${n}.ts`, ""])),
      },
      {},
      entry,
      { types: true },
    )
    expect(graph.files.map(({ name }) => name).sort()).toEqual(
      [entry, "a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "g.ts"].sort(),
    )
  })

  it("follows no type form in a comment, nor one that names no file", () => {
    const entry = "entry.ts"
    const graph = graphOf(
      {
        [entry]: [
          '// import type { A } from "./a.ts"',
          '/** export type { B } from "./b.ts" */',
          "const shown = 'import type { C } from \"./missing.ts\"'",
          "export const use = shown",
        ].join("\n"),
        "a.ts": "",
        "b.ts": "",
      },
      {},
      entry,
      { types: true },
    )
    expect(graph.files).toEqual([{ name: entry, via: [] }])
  })

  it("follows no type-only import without it", () => {
    const entry = "entry.ts"
    const graph = graphOf({ [entry]: 'import type { A } from "./a.ts"\n', "a.ts": "" }, {}, entry)
    expect(graph.files).toEqual([{ name: entry, via: [] }])
  })
})

describe("otherBlocks", () => {
  it("names each path into another block's folder or the registry, and not blocks/core", () => {
    const entry = "blocks/inline/view.ts"
    const graph = graphOf(
      {
        [entry]: [
          'import { defineTask } from "@runbooks/blocks-core/contract"',
          'import { own } from "./own.ts"',
          'import { shared } from "../template/block.ts"',
          'import { registry } from "../index.ts"',
          'import type { CloneProps } from "../git-clone/block.ts"',
          "export const use = [defineTask, own, shared, registry]",
        ].join("\n"),
        "blocks/inline/own.ts": "export const own = 1\n",
        "blocks/core/contract.ts": "export const defineTask = 1\n",
        "blocks/template/block.ts": "export const shared = 1\n",
        "blocks/index.ts": "export const registry = 1\n",
        "blocks/git-clone/block.ts": "export type CloneProps = { readonly url: string }\n",
      },
      { "@runbooks/blocks-core/contract": ["./blocks/core/contract.ts"] },
      entry,
      { types: true },
    )
    expect(otherBlocks(entry, graph)).toEqual([
      `${entry} -> blocks/template/block.ts`,
      `${entry} -> blocks/index.ts`,
      `${entry} -> blocks/git-clone/block.ts`,
    ])
  })
})

describe("each file in a block's folder", () => {
  const files = [...new Bun.Glob("blocks/*/**/*.{ts,tsx}").scanSync({ cwd: REPO })]
    .filter((file) => !file.startsWith("blocks/core/"))
    .sort()

  it("is found", () => {
    expect(files).toContain("blocks/command/block.ts")
    expect(files).toContain("blocks/show-when/View.tsx")
  })

  it.each(files)("%s loads or imports a type from no other block's folder", (file) => {
    expect(otherBlocks(file, importGraph(REPO, file, { types: true }))).toEqual([])
  })
})

describe("each block's block.ts", () => {
  const blocks = [...new Bun.Glob("blocks/*/block.ts").scanSync({ cwd: REPO })].sort()

  it("is found", () => {
    expect(blocks).toContain("blocks/command/block.ts")
  })

  it.each(blocks)("%s loads no Node or Bun built-in, no React and no view", (block) => {
    expect(forbidden(importGraph(REPO, block))).toEqual([])
  })
})
