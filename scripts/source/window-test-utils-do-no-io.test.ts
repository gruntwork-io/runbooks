import { describe, expect, it } from "bun:test"
import { isBuiltin } from "node:module"
import path from "node:path"
import { type Node, parseSync, Visitor } from "oxc-parser"
import { importGraph } from "../import-graph.ts"
import { trackedText } from "./tracked-text.ts"

const ROOT = path.resolve(import.meta.dirname, "../..")
const FOLDER = "packages/app-renderer/src/test-utils/"
const IO_GLOBALS = new Set([
  "Bun",
  "process",
  "require",
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "EventSource",
])
const GLOBAL_OBJECTS = new Set(["globalThis", "window", "self", "global"])
const META_IO = new Set(["require"])

const literalName = (node: Node): string | undefined =>
  node.type === "Literal" && typeof node.value === "string" ? node.value : undefined

const nameOf = (node: Node): string | undefined =>
  node.type === "Identifier" ? node.name : literalName(node)

/** The I/O globals a module reads: as a name, off the global object, or as import.meta.require. */
function ioGlobalsIn(file: string, source: string): string[] {
  const parsed = parseSync(file, source)
  const first = parsed.errors[0]
  if (first) throw new Error(`${file} does not parse: ${first.message}`)
  const notNames = new Set<number>()
  const found: string[] = []
  const report = (offset: number, text: string) =>
    found.push(`${file}:${source.slice(0, offset).split("\n").length}: ${text}`)
  new Visitor({
    MemberExpression(node) {
      if (!node.computed) notNames.add(node.property.start)
      const name = node.computed ? literalName(node.property) : nameOf(node.property)
      if (node.object.type === "Identifier" && GLOBAL_OBJECTS.has(node.object.name)) {
        if (name === undefined) report(node.start, `${node.object.name}[...]`)
        else if (IO_GLOBALS.has(name)) report(node.start, `${node.object.name}.${name}`)
      }
      if (
        node.object.type === "MetaProperty" &&
        node.object.meta.name === "import" &&
        name !== undefined &&
        META_IO.has(name)
      )
        report(node.start, `import.meta.${name}`)
    },
    Property(node) {
      if (!node.computed && !node.shorthand) notNames.add(node.key.start)
    },
    Identifier(node) {
      if (IO_GLOBALS.has(node.name) && !notNames.has(node.start)) report(node.start, node.name)
    },
  }).visit(parsed.program)
  return found
}

describe("ioGlobalsIn", () => {
  it("finds a global I/O name where it is read, and not as a property or a key", () => {
    expect(ioGlobalsIn("a.ts", "const text = await Bun.file(path).text()")).toEqual(["a.ts:1: Bun"])
    expect(ioGlobalsIn("a.ts", "export const get = () => fetch(url)")).toEqual(["a.ts:1: fetch"])
    expect(ioGlobalsIn("a.ts", "const { argv } = process")).toEqual(["a.ts:1: process"])
    expect(
      ioGlobalsIn("a.ts", "const seen = { process: 1, fetch: 2 }\nseen.process + seen.fetch"),
    ).toEqual([])
  })

  it("finds one read off the global object, by a name it works out, or as import.meta.require", () => {
    const reads: Array<[string, string]> = [
      ["await window.fetch(url)", "window.fetch"],
      ["await globalThis.fetch(url)", "globalThis.fetch"],
      ["await self.fetch(url)", "self.fetch"],
      [`await globalThis["fetch"](url)`, "globalThis.fetch"],
      ["globalThis.Bun.file(path)", "globalThis.Bun"],
      ["window.process.env", "window.process"],
      ["const read = globalThis[name]", "globalThis[...]"],
      [`import.meta.require("node:fs")`, "import.meta.require"],
      [`import.meta["require"]("node:fs")`, "import.meta.require"],
    ]
    for (const [source, text] of reads)
      expect(ioGlobalsIn("a.ts", source)).toEqual([`a.ts:1: ${text}`])
    expect(
      ioGlobalsIn(
        "a.ts",
        "globalThis.ResizeObserver = Fake\nwindow.matchMedia = fake\nimport.meta.env",
      ),
    ).toEqual([])
  })
})

describe("each module of the window's test-utils", () => {
  const modules = trackedText(ROOT).filter(
    ([file]) => file.startsWith(FOLDER) && !/\.test\.tsx?$/u.test(file),
  )

  it("is found, among them the plan recordings' and the theme's colors'", () => {
    const names = modules.map(([file]) => file)
    expect(names).toContain(`${FOLDER}recordedPlans.ts`)
    expect(names).toContain(`${FOLDER}themeColors.ts`)
  })

  it("loads no Node built-in, in itself or in what it imports", () => {
    expect(
      modules.flatMap(([file]) =>
        importGraph(ROOT, file)
          .modules.filter(({ name }) => isBuiltin(name))
          .map(({ name, via }) => [...via, name].join(" -> ")),
      ),
    ).toEqual([])
  })

  it("reads no global that does I/O", () => {
    expect(modules.flatMap(([file, source]) => ioGlobalsIn(file, source))).toEqual([])
  })
})
