/**
 * The modules a file loads when it runs, followed through relative imports
 * and the packages' aliases (`tsconfig.packages.json` `paths`).
 *
 * Bun's transpiler reads each file's imports: static imports and
 * re-exports, `import()` of a string and `require`, and not type-only
 * imports, which load nothing. An `import()` of anything but a string is
 * not followed: no-computed-import keeps those out of the core and the
 * blocks. Nor is `import.meta.require`, which the scan does not read:
 * no-import-meta-in-core-or-blocks keeps `import.meta` out of them, and
 * no-test-import-in-core-or-blocks keeps out the test files, which it
 * allows. With `types`, type-only imports are followed too, read from the
 * text, as what the compiler needs to check a file. A relative `.js` path
 * names the `.ts` or `.tsx` file beside it when there is no `.js` file, as
 * the compiler resolves it.
 */
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"

/** A file or module the entry loads, and a shortest path of imports to it. */
export interface Loaded {
  /** A file's path from the root, or a module's name as it is imported. */
  readonly name: string
  /** The files from the entry to the one that imports this, from the root. */
  readonly via: ReadonlyArray<string>
}

export interface ImportGraph {
  /** Every file in the tree the entry loads, the entry first. */
  readonly files: ReadonlyArray<Loaded>
  /** Every module from outside the tree it loads, once each: an npm package, or a Node or Bun built-in. */
  readonly modules: ReadonlyArray<Loaded>
}

type Paths = Readonly<Record<string, ReadonlyArray<string>>>

/** The aliases `tsconfig.packages.json` under `root` maps to files. */
function pathsOf(root: string): Paths {
  const config = Bun.JSONC.parse(
    readFileSync(path.join(root, "tsconfig.packages.json"), "utf8"),
  ) as {
    readonly compilerOptions?: { readonly paths?: Paths }
  }
  return config.compilerOptions?.paths ?? {}
}

/** The file an alias names, as the compiler maps it: an exact key, else the longest `prefix*` key. */
function resolveAlias(root: string, paths: Paths, spec: string): string | undefined {
  const exact = paths[spec]?.[0]
  if (exact !== undefined) return path.join(root, exact)
  let found: { readonly prefix: string; readonly target: string } | undefined
  for (const [key, [target]] of Object.entries(paths)) {
    if (!key.endsWith("*") || target === undefined) continue
    const prefix = key.slice(0, -1)
    if (spec.startsWith(prefix) && (found === undefined || prefix.length > found.prefix.length)) {
      found = { prefix, target }
    }
  }
  return found && path.join(root, found.target.replace("*", spec.slice(found.prefix.length)))
}

const LOADERS = { ".ts": "ts", ".tsx": "tsx", ".js": "js" } as const

/**
 * Whether the graph reads `file` as code: a `.ts`, `.tsx` or `.js` file, or
 * one with no extension, as a `#!` entry may be. Any other, as a
 * `with { type: "text" }` import names (cli-launcher/runbooks.sh), imports
 * nothing.
 */
export const readsAsCode = (file: string): boolean => {
  const extension = path.extname(file)
  return extension === "" || extension in LOADERS
}

/** The file a relative import's resolved path names: a `.js` file, else the `.ts` or `.tsx` beside it. */
function fileOf(target: string): string {
  if (!target.endsWith(".js") || existsSync(target)) return target
  const stem = target.slice(0, -".js".length)
  return [".ts", ".tsx"].map((ext) => stem + ext).find((file) => existsSync(file)) ?? target
}

/**
 * The forms of a type-only import, which Bun's scan leaves out as they load
 * nothing: `import type` and `export type ... from`, a list of types only
 * (`import { type A } from`), and `import("...")` as a type. Each matches a
 * runtime import of its shape too, which the scan already has.
 */
const TYPE_IMPORTS = [
  /\b(?:import|export)\s+type\s+(?:\{[^}]*\}|\*\s+as\s+\w+|\*|\w+)\s+from\s*["']([^"']+)["']/g,
  /\b(?:import|export)\s*\{[^}]*\}\s*from\s*["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
]

/** A string, kept, or a comment, dropped: what the type forms are read from. */
const STRING_OR_COMMENT =
  /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g

/**
 * What `file` imports: `loads`, what it loads at run time, or, with
 * `staticOnly`, as it loads, not its `import()`s; and with `types`,
 * `typeOnly`, what the type forms name that Bun's scan does not, read from
 * its text without comments. A `#!` first line, as the CLI's entry has, is
 * Bun's to run the file with; the scanner refuses it, so it is dropped
 * first. A file that is not code (`readsAsCode`) imports nothing.
 */
function importsOf(
  file: string,
  staticOnly: boolean,
  types: boolean,
): { readonly loads: ReadonlyArray<string>; readonly typeOnly: ReadonlyArray<string> } {
  if (!readsAsCode(file)) return { loads: [], typeOnly: [] }
  const loader = LOADERS[path.extname(file) as keyof typeof LOADERS] ?? "ts"
  const text = readFileSync(file, "utf8").replace(/^#!.*/, "")
  const scanned = new Bun.Transpiler({ loader }).scanImports(text)
  const loads = scanned
    .filter((found) => !staticOnly || found.kind !== "dynamic-import")
    .map((found) => found.path)
  if (!types) return { loads, typeOnly: [] }
  const code = text.replace(STRING_OR_COMMENT, (_found: string, string?: string) => string ?? "")
  const named = TYPE_IMPORTS.flatMap((form) => Array.from(code.matchAll(form), ([, spec]) => spec))
  const typeOnly = new Set(
    named.filter(
      (spec): spec is string => spec !== undefined && !scanned.some((found) => found.path === spec),
    ),
  )
  return { loads, typeOnly: [...typeOnly] }
}

/**
 * The import graph of `entry`, a file under `root`, given from the root or
 * absolute. With `staticOnly`, only what loads before the entry's own code
 * runs: no `import()` is followed, in the entry or in what it imports.
 * With `types`, type-only imports are followed as well.
 */
export function importGraph(
  root: string,
  entry: string,
  {
    staticOnly = false,
    types = false,
  }: { readonly staticOnly?: boolean; readonly types?: boolean } = {},
): ImportGraph {
  const paths = pathsOf(root)
  const relative = (file: string) => path.relative(root, file).split(path.sep).join("/")
  const start = path.resolve(root, entry)
  const via = new Map<string, ReadonlyArray<string>>([[start, []]])
  const modules = new Map<string, Loaded>()
  // Breadth first, so the path kept to each file and module is a shortest one.
  for (const file of via.keys()) {
    const chain = [...(via.get(file) ?? []), relative(file)]
    const { loads, typeOnly } = importsOf(file, staticOnly, types)
    for (const [spec, read] of [
      ...loads.map((loaded) => [loaded, "loaded"] as const),
      ...typeOnly.map((typed) => [typed, "typed"] as const),
    ]) {
      const target =
        spec.startsWith("./") || spec.startsWith("../")
          ? fileOf(path.resolve(path.dirname(file), spec))
          : resolveAlias(root, paths, spec)
      if (target === undefined) {
        if (!modules.has(spec)) modules.set(spec, { name: spec, via: chain })
      } else if (!via.has(target) && (read === "loaded" || existsSync(target))) {
        // A type form read from text may be a string that only looks like one: followed if it names a file.
        via.set(target, chain)
      }
    }
  }
  const files = [...via].map(([file, chain]) => ({ name: relative(file), via: chain }))
  return { files, modules: [...modules.values()] }
}
