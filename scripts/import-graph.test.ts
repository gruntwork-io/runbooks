import { describe, expect, it } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { isBuiltin } from "node:module"
import { tmpdir } from "node:os"
import path from "node:path"
import { type ImportGraph, type Loaded, importGraph } from "./import-graph.ts"

const REPO = path.resolve(import.meta.dirname, "..")
const REACT = /^react(-dom)?(\/|$)/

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

const chain = ({ name, via }: Loaded) => [...via, name].join(" -> ")

function forbidden({ files, modules }: ImportGraph): string[] {
  return [
    ...modules.filter(({ name }) => isBuiltin(name) || REACT.test(name)).map(chain),
    ...files.filter(({ name }) => name.endsWith(".tsx")).map(chain),
  ]
}

function otherBlocks(file: string, { files, unresolved }: ImportGraph): string[] {
  const own = `${file.split("/").slice(0, 2).join("/")}/`
  const others = files.filter(
    ({ name }) =>
      name.startsWith("blocks/") && !name.startsWith(own) && !name.startsWith("blocks/core/"),
  )
  return [...others, ...unresolved].map(chain)
}

function loopsOf(
  files: ReadonlyArray<string>,
  graphOfFile: (file: string) => ImportGraph,
): string[] {
  const read = new Map<string, ImportGraph>()
  const graphAt = (file: string) => {
    const graph = read.get(file) ?? graphOfFile(file)
    read.set(file, graph)
    return graph
  }
  return files.flatMap((file) => {
    const loaded = graphAt(file).files.filter(({ name }) => name !== file)
    for (const other of loaded) {
      const back = graphAt(other.name).files.find(({ name }) => name === file)
      if (back !== undefined)
        return [[...other.via, other.name, ...back.via.slice(1), file].join(" -> ")]
    }
    return []
  })
}

describe("loopsOf", () => {
  it("names each file that loads itself through another, with its loop, and not one that loads a loop", () => {
    const files = {
      "a.ts": 'import { b } from "./b.ts"\nexport const a = () => b\n',
      "b.ts":
        'import { c } from "./c.ts"\nimport { a } from "./a.ts"\nexport const b = () => [a, c]\n',
      "c.ts": "export const c = 1\n",
      "d.ts": 'import { a } from "./a.ts"\nexport const d = a\n',
    }
    expect(loopsOf(Object.keys(files), (entry) => graphOf(files, {}, entry))).toEqual([
      "a.ts -> b.ts -> a.ts",
      "b.ts -> a.ts -> b.ts",
    ])
  })
})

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

const VIEWS_MAY_LOAD: Readonly<Record<string, string>> = {
  react: "draws the view in the page",
  "react/jsx-dev-runtime": "the JSX runtime the transpiler names in a .tsx file",
  "react-dom": "draws React's tree into the page",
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
}

const WINDOW_MAY_LOAD: Readonly<Record<string, string>> = {
  effect: "data types, schemas and the runtime, in the page",
  "effect/rpc": "the protocol's schemas and the window's client of the engine",
  ...VIEWS_MAY_LOAD,
  "react-dom/client": "starts the window's React tree in the page",
  "@radix-ui/react-dropdown-menu": "the kit's menu, which opens a list over the page",
  "@radix-ui/react-tooltip": "the kit's tooltip, which shows a note beside an element in the page",
  "ansi-to-react": "draws a script's colours as elements in the page",
  "effect/Predicate": "tells what kind a value in memory is, without the rest of effect",
  "canvas-confetti": "the confetti as a runbook finishes, drawn on a canvas in the page",
  jszip: "writes the files a person saves as a zip in memory, which the page downloads",
  "refractor/core": "colours code as tokens in memory",
  "refractor/bash": "colours Bash as tokens in memory",
  "refractor/go": "colours Go as tokens in memory",
  "refractor/hcl": "colours HCL as tokens in memory",
  "refractor/json": "colours JSON as tokens in memory",
  "refractor/markdown": "colours Markdown as tokens in memory",
  "refractor/python": "colours Python as tokens in memory",
  "refractor/typescript": "colours TypeScript as tokens in memory",
  "refractor/yaml": "colours YAML as tokens in memory",
}

const unnamedIn = (named: Readonly<Record<string, string>>, { modules }: ImportGraph): string[] =>
  modules.filter(({ name }) => !Object.hasOwn(named, name)).map(chain)

const unnamed = (graph: ImportGraph, view: boolean): string[] =>
  unnamedIn(view ? { ...CORE_MAY_LOAD, ...VIEWS_MAY_LOAD } : CORE_MAY_LOAD, graph)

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

  it("loads no file of them that loads it in turn", () => {
    expect(loopsOf(files, graphOfFile)).toEqual([])
  })

  it("gives each module it may load its reason", () => {
    expect(
      Object.entries({ ...CORE_MAY_LOAD, ...VIEWS_MAY_LOAD })
        .filter(([, reason]) => reason.trim() === "")
        .map(([name]) => name),
    ).toEqual([])
  })
})

const reachesTheEngine = ({ files }: ImportGraph) =>
  files.filter(({ name }) => name.startsWith("packages/core/src/engine/")).map(chain)

describe("each file under the engine", () => {
  const files = [
    ...new Bun.Glob(
      "packages/core/src/{domain,services,credential,errors,document,plugin}/**/*.{ts,tsx}",
    ).scanSync({
      cwd: REPO,
    }),
  ]
    .filter((file) => !/\.test\.tsx?$/.test(file))
    .sort()

  it("is found", () => {
    expect(files).toContain("packages/core/src/domain/files/shapes.ts")
    expect(files).toContain("packages/core/src/services/GitClient.ts")
    expect(files).toContain("packages/core/src/credential/plugin.ts")
    expect(files).toContain("packages/core/src/errors/bug.ts")
    expect(files).toContain("packages/core/src/document/document.ts")
    expect(files).toContain("packages/core/src/plugin/transport.ts")
  })

  it.each(files)("%s reaches no file of the engine, types included", (file) => {
    const graph = importGraph(REPO, file, { types: true })
    expect(reachesTheEngine(graph)).toEqual([])
    expect(graph.unresolved.map(chain)).toEqual([])
  })
})

describe("each file of the window", () => {
  const files = [...new Bun.Glob("packages/app-renderer/src/**/*.{ts,tsx}").scanSync({ cwd: REPO })]
    .filter(
      (file) =>
        !/\.test\.tsx?$/.test(file) &&
        !file.startsWith("packages/app-renderer/src/test-utils/") &&
        file !== "packages/app-renderer/src/testDom.ts",
    )
    .sort()
  const graphs = new Map(files.map((file) => [file, importGraph(REPO, file)]))

  it("is found", () => {
    expect(files).toContain("packages/app-renderer/src/main.tsx")
    expect(files).toContain("packages/app-renderer/src/app.tsx")
  })

  it.each(files)("%s loads only modules named as doing no Node or SDK I/O", (file) => {
    expect(unnamedIn(WINDOW_MAY_LOAD, graphs.get(file) ?? importGraph(REPO, file))).toEqual([])
  })

  it("names only modules one of them loads", () => {
    const loaded = new Set(
      [...graphs.values()].flatMap((graph) => graph.modules.map(({ name }) => name)),
    )
    expect(Object.keys(WINDOW_MAY_LOAD).filter((name) => !loaded.has(name))).toEqual([])
  })

  it("loads no file of them that loads it in turn", () => {
    expect(loopsOf(files, (file) => graphs.get(file) ?? importGraph(REPO, file))).toEqual([])
  })

  it("loads the colouring worker without the whole of effect, which slows its start", () => {
    const { modules } = importGraph(REPO, "packages/app-renderer/src/files/syntaxWorker.ts")
    expect(modules.map(({ name }) => name)).toContain("effect/Predicate")
    expect(modules.map(({ name }) => name)).not.toContain("effect")
  })

  it("names no Node built-in", () => {
    expect(Object.keys(WINDOW_MAY_LOAD).filter((name) => isBuiltin(name))).toEqual([])
  })

  it("names a Node built-in and an SDK a file of it loads as unnamed", () => {
    const graph = graphOf(
      { "a.tsx": 'import "react"\nimport "node:fs"\nimport "@aws-sdk/client-sts"\n' },
      {},
      "a.tsx",
    )
    expect(unnamedIn(WINDOW_MAY_LOAD, graph)).toEqual([
      "a.tsx -> node:fs",
      "a.tsx -> @aws-sdk/client-sts",
    ])
  })
})

const WINDOW_ENGINE: ReadonlySet<string> = new Set(
  ["protocol", "byClass", "label", "envLimits", "stopAsk"].map(
    (name) => `packages/core/src/engine/${name}.ts`,
  ),
)
const NOT_THE_WINDOWS =
  /^(?:packages\/(?:platform-node|app-main|cli)\/|packages\/core\/src\/(?:services\/|engine\/|document\/(?:parse|mdx)\.ts$)|blocks\/[^/]+\/(?:block|run)\.ts$)/

const notTheWindows = ({ files }: ImportGraph) =>
  files.filter(({ name }) => NOT_THE_WINDOWS.test(name) && !WINDOW_ENGINE.has(name)).map(chain)

describe("what the window loads", () => {
  const entries = [
    "packages/app-renderer/src/main.tsx",
    "packages/app-renderer/src/files/syntaxWorker.ts",
  ]

  it("starts at its page's script and at each worker it starts", () => {
    const pages = [...new Bun.Glob("packages/app-renderer/**/*.html").scanSync({ cwd: REPO })]
    const text = (file: string) => readFileSync(path.join(REPO, file), "utf8")
    const code = ["packages/{app-renderer,ui}/src/**/*.{ts,tsx}", "blocks/**/*.{ts,tsx}"]
      .flatMap((glob) => [...new Bun.Glob(glob).scanSync({ cwd: REPO })])
      .filter((file) => !/\.test\.tsx?$|\/test-utils\//.test(file))
    const beside = (file: string, target: string) =>
      path.posix.join(path.posix.dirname(file), target)
    const scripts = pages.flatMap((page) =>
      Array.from(text(page).matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g), ([, to = ""]) =>
        beside(page, to),
      ),
    )
    const workers = code.flatMap((file) =>
      Array.from(
        text(file).matchAll(/\bnew (?:Shared)?Worker\((?:\s*new URL\(\s*"([^"]+)")?/g),
        ([, to]) =>
          to === undefined ? `${file}: a worker with no literal path` : beside(file, to),
      ),
    )
    expect([...scripts, ...workers].sort()).toEqual([...entries].sort())
  })

  it.each(entries)(
    "%s loads no service, parser or engine, no other program and no block's block.ts or run.ts",
    (entry) => {
      expect(notTheWindows(importGraph(REPO, entry))).toEqual([])
    },
  )

  it("allows only the engine files it loads", () => {
    const loaded = new Set(
      entries.flatMap((entry) => importGraph(REPO, entry).files.map(({ name }) => name)),
    )
    expect([...WINDOW_ENGINE].filter((file) => !loaded.has(file))).toEqual([])
  })

  it("names the way to each of those, and leaves a type-only import and the protocol alone", () => {
    const entry = "packages/app-renderer/src/a.tsx"
    const engine = (name: string) => `packages/core/src/engine/${name}.ts`
    const graph = graphOf(
      {
        [entry]: [
          'import "./b.ts"',
          'import type { S } from "../../core/src/engine/session.ts"',
          'import "../../core/src/engine/protocol.ts"',
          'import "../../core/src/engine/credentialMachine.ts"',
          'import "../../core/src/document/parse.ts"',
          'import "../../../blocks/command/run.ts"',
          'import "../../../blocks/command/View.tsx"',
        ].join("\n"),
        "packages/app-renderer/src/b.ts": 'import "../../core/src/services/FileSystem.ts"\n',
        ...Object.fromEntries(
          [
            engine("session"),
            engine("protocol"),
            engine("credentialMachine"),
            "packages/core/src/document/parse.ts",
            "packages/core/src/services/FileSystem.ts",
            "blocks/command/run.ts",
            "blocks/command/View.tsx",
          ].map((file) => [file, ""]),
        ),
      },
      {},
      entry,
    )
    expect(notTheWindows(graph).sort()).toEqual([
      `${entry} -> blocks/command/run.ts`,
      `${entry} -> packages/app-renderer/src/b.ts -> packages/core/src/services/FileSystem.ts`,
      `${entry} -> packages/core/src/document/parse.ts`,
      `${entry} -> ${engine("credentialMachine")}`,
    ])
  })
})

/** Loaded with no page, Radix's popover never opens: React DOM's client and Radix decide as they load. */
const DECIDES_AS_IT_LOADS =
  /^(react-dom\/client|@testing-library\/(react|dom)(\/|$)|@radix-ui\/|cmdk$)/

describe("secretLeaks.ts", () => {
  it("imports no module of the repository but invisible.ts, and no package", () => {
    const graph = importGraph(REPO, "packages/core/src/test-utils/secretLeaks.ts", { types: true })
    const direct = ({ via }: Loaded) => via.length === 1
    expect(graph.files.filter(direct).map(({ name }) => name)).toEqual([
      "packages/core/src/document/invisible.ts",
    ])
    expect(graph.modules.filter(direct)).toEqual([])
  })
})

describe("each window, kit or block test file", () => {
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

describe("the CLI that runs a runbook's tests", () => {
  const SAVES_FOR_THE_APP = [
    "packages/platform-node/src/layers/NodeSessionDatabase.ts",
    "packages/platform-node/src/layers/NodeSettingsFile.ts",
  ]

  it("loads neither the app's session database nor its settings file", () => {
    for (const file of SAVES_FOR_THE_APP) expect(existsSync(path.join(REPO, file))).toBe(true)
    const loaded = importGraph(REPO, "packages/cli/src/main.ts").files.map(({ name }) => name)
    expect(loaded.filter((name) => SAVES_FOR_THE_APP.includes(name))).toEqual([])
  })
})

describe("each script that runs before the packages are installed", () => {
  const BOOTSTRAP = [
    "scripts/bun-install.ts",
    "scripts/no-nested-node-modules.ts",
    "scripts/stack-tip.ts",
    "scripts/docs/site-pages.ts",
  ]

  it.each(BOOTSTRAP)("%s loads only Node's own modules", (script) => {
    const { files, modules } = importGraph(REPO, script)
    expect(files.map(({ name }) => name)).toEqual([script])
    expect(modules.filter(({ name }) => !isBuiltin(name)).map(({ name }) => name)).toEqual([])
  })
})
