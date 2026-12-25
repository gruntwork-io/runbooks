import { existsSync, readFileSync } from "node:fs"
import path from "node:path"

export interface Loaded {
  readonly name: string
  readonly via: ReadonlyArray<string>
}

export interface ImportGraph {
  readonly files: ReadonlyArray<Loaded>
  readonly modules: ReadonlyArray<Loaded>
  /** Relative type-only imports that name no file as written, such as one with no extension. */
  readonly unresolved: ReadonlyArray<Loaded>
}

type Paths = Readonly<Record<string, ReadonlyArray<string>>>

function pathsOf(root: string): Paths {
  const config = Bun.JSONC.parse(
    readFileSync(path.join(root, "tsconfig.packages.json"), "utf8"),
  ) as {
    readonly compilerOptions?: { readonly paths?: Paths }
  }
  return config.compilerOptions?.paths ?? {}
}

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

export const readsAsCode = (file: string): boolean => {
  const extension = path.extname(file)
  return extension === "" || extension in LOADERS
}

function fileOf(target: string): string {
  if (!target.endsWith(".js") || existsSync(target)) return target
  const stem = target.slice(0, -".js".length)
  return [".ts", ".tsx"].map((ext) => stem + ext).find((file) => existsSync(file)) ?? target
}

/** Bun's scanImports leaves out type-only imports, so these forms are read from the text. */
const TYPE_IMPORTS = [
  /\b(?:import|export)\s+type\s+(?:\{[^}]*\}|\*\s+as\s+\w+|\*|\w+)\s+from\s*["']([^"']+)["']/g,
  /\b(?:import|export)\s*\{[^}]*\}\s*from\s*["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
]

const STRING_OR_COMMENT =
  /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g

/** Workaround: Bun 1.4.3's scanImports throws on a `#!` first line, which is dropped first (https://github.com/oven-sh/bun/issues/49667). */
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
  const unresolved: Loaded[] = []
  for (const file of via.keys()) {
    const chain = [...(via.get(file) ?? []), relative(file)]
    const { loads, typeOnly } = importsOf(file, staticOnly, types)
    for (const [spec, read] of [
      ...loads.map((loaded) => [loaded, "loaded"] as const),
      ...typeOnly.map((typed) => [typed, "typed"] as const),
    ]) {
      const isRelative = spec.startsWith("./") || spec.startsWith("../")
      const target = isRelative
        ? fileOf(path.resolve(path.dirname(file), spec))
        : resolveAlias(root, paths, spec)
      if (target === undefined) {
        if (!modules.has(spec)) modules.set(spec, { name: spec, via: chain })
      } else if (!via.has(target) && (read === "loaded" || existsSync(target))) {
        via.set(target, chain)
      } else if (isRelative && !existsSync(target)) {
        unresolved.push({ name: spec, via: chain })
      }
    }
  }
  const files = [...via].map(([file, chain]) => ({ name: relative(file), via: chain }))
  return { files, modules: [...modules.values()], unresolved }
}
