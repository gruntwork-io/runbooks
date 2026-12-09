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
 * A window or kit test file installs its page (test-dom.ts) before it
 * loads what decides, as it loads, whether there is one: what loaded
 * without a page has none for the rest of the file.
 *
 * The core and the blocks reach the OS only through the services the
 * platform gives them, so each of their files loads only modules from
 * outside the tree named here as doing no I/O. A module not named fails,
 * however it is loaded: what importGraph does not read, the lint keeps out
 * (no-computed-import, no-import-meta-in-core-or-blocks, and `require` and
 * `module` in no-restricted-globals). The lint's no-restricted-imports
 * names only what it denies.
 */
import { describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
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

  it("follows a relative `.js` path to the `.ts` or `.tsx` file beside it, as the compiler does", () => {
    const graph = graphOf(
      {
        "a.ts": 'import "./b.js"\nimport "./c.js"\nimport "./d.js"\n',
        "b.ts": 'import "yaml"\n',
        "c.tsx": 'import "react"\n',
        "d.js": 'import "ini"\n',
        "d.ts": 'import "unified"\n',
      },
      {},
      "a.ts",
    )
    expect(graph.files.map(({ name }) => name)).toEqual(["a.ts", "b.ts", "c.tsx", "d.js"])
    expect(graph.modules.map(chain)).toEqual([
      "a.ts -> b.ts -> yaml",
      "a.ts -> c.tsx -> react",
      "a.ts -> d.js -> ini",
    ])
  })

  it("reads a file that starts with a `#!` line, as the CLI's entry does", () => {
    const graph = graphOf(
      { "main.ts": '#!/usr/bin/env bun\nimport "./b.ts"\n', "b.ts": 'import "yaml"\n' },
      {},
      "main.ts",
    )
    expect(graph.modules.map(chain)).toEqual(["main.ts -> b.ts -> yaml"])
  })

  it("keeps a file that is not code, as a text import names one, as a file it reads no import from", () => {
    const graph = graphOf(
      {
        "main.ts": 'import launcher from "./launcher.sh" with { type: "text" }\nimport "./b.ts"\n',
        "launcher.sh": '#!/bin/sh\nexec "$APP" "$@"\n',
        "b.ts": 'import "yaml"\n',
      },
      {},
      "main.ts",
    )
    expect(graph.files.map(({ name }) => name).sort()).toEqual(["b.ts", "launcher.sh", "main.ts"])
    expect(graph.modules.map(chain)).toEqual(["main.ts -> b.ts -> yaml"])
  })

  it("follows the CLI's entry, which starts with a `#!` line", () => {
    expect(readFileSync(path.join(REPO, "packages/cli/src/main.ts"), "utf8")).toStartWith("#!")
    expect(importGraph(REPO, "packages/cli/src/main.ts").files.length).toBeGreaterThan(1)
  })
})

/**
 * Each module from outside the tree that a file of the core or the blocks
 * may load, and why it does no I/O. Their tests and the core's test-utils,
 * which only tests load, are not checked.
 */
const CORE_MAY_LOAD: Readonly<Record<string, string>> = {
  effect:
    "data types, schemas and the runtime: its I/O is in modules of its own, effect/http and effect/socket",
  "effect/rpc":
    "the protocol's schemas and the engine's handlers: a transport takes its client from a platform layer",
  path: "path arithmetic on strings",
  "node:path": "path arithmetic on strings",
  "node:crypto": "hashing, and random bytes for ids",
  yaml: "parses and prints YAML text in memory",
  re2js: "matches a regular expression against text in memory, in time in proportion to the text",
  unified: "runs the Markdown parser's plugins over text in memory",
  "remark-parse": "parses Markdown text in memory",
  "remark-mdx": "parses MDX text in memory",
  "remark-gfm": "parses GitHub's Markdown tables and lists in memory",
  acorn: "parses a JavaScript expression in memory, which MDX's expressions are read with",
  "acorn-jsx": "lets acorn read JSX in an expression, as MDX's own acorn does",
}

/**
 * What a block's view may load as well: the page's own drawing. A view is
 * a `.tsx` file of a block's, what one loads, or a file that loads one. No
 * block.ts loads a view ("each block's block.ts", below).
 */
const VIEWS_MAY_LOAD: Readonly<Record<string, string>> = {
  react: "draws the view in the page",
  "react/jsx-dev-runtime": "the JSX runtime the transpiler names in a .tsx file",
  "lucide-react": "icons, drawn in the page",
  "@radix-ui/react-popover":
    "the kit's popover, which opens a list over the page: positions and focuses in the page",
  "@radix-ui/react-slot":
    "the kit's button as another element: merges props onto its child in the page",
  "@radix-ui/react-dialog":
    "the kit's dialog, which the kit's command list is also drawn in: focus and portals in the page",
  cmdk: "the kit's searchable list: filters and selects items it is given, in the page",
  "class-variance-authority": "joins the kit's class names by variant",
  clsx: "joins class names",
  "tailwind-merge": "joins Tailwind class names",
  "canvas-confetti": "Finish's confetti, drawn on a canvas in the page",
}

/** Each import path to a module from outside the tree that the graph's file may not load: one not named, or a view's in a file that is not one. */
function unnamed({ modules }: ImportGraph, view: boolean): string[] {
  const named = view ? { ...CORE_MAY_LOAD, ...VIEWS_MAY_LOAD } : CORE_MAY_LOAD
  return modules.filter(({ name }) => !Object.hasOwn(named, name)).map(chain)
}

describe("unnamed", () => {
  it("names each module not named here, and a view's module only in a file that is not a view", () => {
    const graph = graphOf(
      { "a.ts": 'import "effect"\nimport "react"\nimport "node:v8"\nimport "effect/http"\n' },
      {},
      "a.ts",
    )
    expect(unnamed(graph, false)).toEqual([
      "a.ts -> react",
      "a.ts -> node:v8",
      "a.ts -> effect/http",
    ])
    expect(unnamed(graph, true)).toEqual(["a.ts -> node:v8", "a.ts -> effect/http"])
  })
})

describe("each file of the core and the blocks", () => {
  const files = ["packages/core/src/**/*.{ts,tsx}", "blocks/**/*.{ts,tsx}"]
    .flatMap((pattern) => [...new Bun.Glob(pattern).scanSync({ cwd: REPO })])
    .filter(
      (file) => !/\.test\.tsx?$/.test(file) && !file.startsWith("packages/core/src/test-utils/"),
    )
    .sort()
  const graphs = new Map(files.map((file) => [file, importGraph(REPO, file)]))
  const graphOfFile = (file: string) => graphs.get(file) ?? importGraph(REPO, file)
  const loadedByAView = new Set(
    files
      .filter((file) => file.startsWith("blocks/") && file.endsWith(".tsx"))
      .flatMap((view) => graphOfFile(view).files.map(({ name }) => name)),
  )
  const isView = (file: string) =>
    file.startsWith("blocks/") &&
    (loadedByAView.has(file) || graphOfFile(file).files.some(({ name }) => name.endsWith(".tsx")))

  it("is found", () => {
    expect(files).toContain("packages/core/src/engine/session.ts")
    expect(files).toContain("blocks/command/block.ts")
    expect(files).toContain("blocks/git-clone/useListing.ts")
    expect(files.filter(isView)).toContain("blocks/git-clone/useListing.ts")
    expect(files.filter(isView)).not.toContain("blocks/finish/block.ts")
  })

  it.each(files)("%s loads only modules named as doing no I/O", (file) => {
    expect(unnamed(graphOfFile(file), isView(file))).toEqual([])
  })

  it("names only modules one of them loads", () => {
    const loaded = new Set(
      files.flatMap((file) => graphOfFile(file).modules.map(({ name }) => name)),
    )
    expect(
      Object.keys({ ...CORE_MAY_LOAD, ...VIEWS_MAY_LOAD }).filter((name) => !loaded.has(name)),
    ).toEqual([])
  })
})

/**
 * What decides, as it loads, whether there is a page: React DOM's client,
 * which Testing Library loads, and Radix's layout effect, which Radix's
 * popover loads, and cmdk with it. Loaded with none, Radix's popover never
 * opens.
 */
const DECIDES_AS_IT_LOADS = /^(react-dom\/client|@testing-library\/react|@radix-ui\/|cmdk$)/

describe("each window, kit or block test file", () => {
  // A block's view loads the kit's popover and list, so its tests, and the ones that load every view, are the window's.
  const tests = ["packages/{app-renderer,ui}/src/**/*.test.{ts,tsx}", "blocks/**/*.test.{ts,tsx}"]
    .flatMap((pattern) => [...new Bun.Glob(pattern).scanSync({ cwd: REPO })])
    .sort()

  it("is found", () => {
    expect(tests).toContain("packages/app-renderer/src/formView.test.tsx")
    expect(tests).toContain("blocks/views.test.ts")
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
