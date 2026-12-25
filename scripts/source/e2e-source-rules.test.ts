import { describe, expect, it } from "bun:test"
import path from "node:path"
import {
  type BindingPattern,
  type CallExpression,
  type Expression,
  type ImportDeclaration,
  type ImportExpression,
  type NewExpression,
  type Node,
  parseSync,
  type Program,
  type TaggedTemplateExpression,
  Visitor,
  type VisitorObject,
} from "oxc-parser"
import { trackedText } from "./tracked-text.ts"

const ROOT = path.resolve(import.meta.dirname, "../..")
const FIXTURES = "e2e/fixtures.ts"
const PACKAGED_APP = "packagedApp"
const PACKAGED_OWNERS: ReadonlySet<string> = new Set([
  FIXTURES,
  "e2e/playwright.packaged.config.ts",
])
const LOOPBACK = "127.0.0.1"
const CODE = /\.(?:ts|tsx|mjs)$/u
const ELECTRON_PACKAGE = /^electron(?:\/|$)/u
const PLAYWRIGHT_PACKAGE = /^(?:@playwright\/test|playwright(?:-core)?)(?:\/|$)/u
const SPAWNING_MODULE = /^(?:node:)?child_process$|^bun$/u
const SPAWNERS: ReadonlySet<string> = new Set([
  "spawn",
  "spawnSync",
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
  "fork",
])
const ELECTRON_LAUNCHER = /(?<![\w@-])electron(?:-vite|-forge|\.exe|\.app|\.cmd)?(?![\w-]|\.\w)/iu
const ELECTRON_NAMED =
  /^(?:(?:launch|start|run|spawn)_?)?electron(?:_?(?:path|bin|binary|exec|exe|executable|cmd|command|cli|launcher))?$/iu
const UNKNOWN = String.fromCodePoint(0)
const MOST_TEXTS = 64

type Report = (offset: number, what: string) => void

interface Span {
  readonly start: number
  readonly end: number
}

interface Facts {
  readonly names: ReadonlyArray<Span & { readonly name: string }>
  readonly texts: ReadonlyArray<Node>
  readonly functions: ReadonlyArray<Span & { readonly name: string }>
  readonly declared: ReadonlyArray<{ readonly id: BindingPattern; readonly init: Expression }>
  readonly imports: ReadonlyArray<ImportDeclaration>
  readonly calls: ReadonlyArray<CallExpression>
  readonly tagged: ReadonlyArray<TaggedTemplateExpression>
  readonly dynamicImports: ReadonlyArray<ImportExpression>
}

const lineOf = (source: string, offset: number) => source.slice(0, offset).split("\n").length

function factsOf(program: Program): Facts {
  const facts = {
    names: new Array<Span & { name: string }>(),
    texts: new Array<Node>(),
    functions: new Array<Span & { name: string }>(),
    declared: new Array<{ id: BindingPattern; init: Expression }>(),
    imports: new Array<ImportDeclaration>(),
    calls: new Array<CallExpression>(),
    tagged: new Array<TaggedTemplateExpression>(),
    dynamicImports: new Array<ImportExpression>(),
  }
  new Visitor({
    Identifier(node) {
      facts.names.push({ name: node.name, start: node.start, end: node.end })
    },
    Literal(node) {
      if (typeof node.value === "string") facts.texts.push(node)
    },
    TemplateLiteral(node) {
      facts.texts.push(node)
    },
    BinaryExpression(node) {
      if (node.operator === "+") facts.texts.push(node)
    },
    FunctionDeclaration(node) {
      if (node.id) facts.functions.push({ name: node.id.name, start: node.start, end: node.end })
    },
    VariableDeclarator(node) {
      if (node.init) facts.declared.push({ id: node.id, init: node.init })
    },
    ImportDeclaration(node) {
      facts.imports.push(node)
    },
    CallExpression(node) {
      facts.calls.push(node)
      if (node.callee.type === "MemberExpression" && nameOf(node.callee.property) === "join")
        facts.texts.push(node)
    },
    TaggedTemplateExpression(node) {
      facts.tagged.push(node)
    },
    ImportExpression(node) {
      facts.dynamicImports.push(node)
    },
  }).visit(program)
  return facts
}

function scan(
  file: string,
  source: string,
  rule: (report: Report, facts: Facts) => VisitorObject,
): string[] {
  const parsed = parseSync(file, source)
  const first = parsed.errors[0]
  if (first) throw new Error(`${file} does not parse: ${first.message}`)
  const found: string[] = []
  new Visitor(
    rule(
      (offset, what) => found.push(`${file}:${lineOf(source, offset)}: ${what}`),
      factsOf(parsed.program),
    ),
  ).visit(parsed.program)
  return found
}

interface Named {
  readonly type: string
  readonly name?: unknown
  readonly value?: unknown
  readonly quasis?: ReadonlyArray<{ readonly value: { readonly cooked?: string | null } }>
  readonly expressions?: ReadonlyArray<unknown>
}

const nameOf = (node: Named | null | undefined): string | undefined => {
  if (node === null || node === undefined) return undefined
  if (node.type === "Identifier") return typeof node.name === "string" ? node.name : undefined
  if (node.type === "TemplateLiteral" && node.expressions?.length === 0)
    return node.quasis?.[0]?.value.cooked ?? undefined
  return node.type === "Literal" && typeof node.value === "string" ? node.value : undefined
}

const isText = (node: Named | null | undefined, text: string) =>
  node?.type === "Literal" && node.value === text

const bindings = (pattern: BindingPattern | null | undefined): string[] => {
  if (pattern?.type === "Identifier") return [pattern.name]
  if (pattern?.type === "AssignmentPattern") return bindings(pattern.left)
  if (pattern?.type === "ArrayPattern")
    return pattern.elements.flatMap((element) =>
      element?.type === "RestElement" ? bindings(element.argument) : bindings(element),
    )
  if (pattern?.type === "ObjectPattern")
    return pattern.properties.flatMap((property) =>
      bindings(property.type === "RestElement" ? property.argument : property.value),
    )
  return []
}

const mentions = (facts: Facts, within: Span, names: ReadonlySet<string>) =>
  facts.names.some(
    (each) => each.start >= within.start && each.end <= within.end && names.has(each.name),
  )

const takenFrom = (pattern: BindingPattern, key: string): string[] =>
  pattern.type === "ObjectPattern"
    ? pattern.properties.flatMap((property) =>
        property.type === "Property" && nameOf(property.key) === key
          ? bindings(property.value)
          : [],
      )
    : []

const takenOut = (facts: Facts, key: string): string[] =>
  facts.declared.flatMap(({ id }) => takenFrom(id, key))

function derivedNames(facts: Facts, from: Iterable<string>): Set<string> {
  const names = new Set(from)
  let grown = true
  while (grown) {
    grown = false
    for (const { id, init } of facts.declared)
      if (mentions(facts, init, names))
        for (const name of bindings(id))
          if (!names.has(name)) {
            names.add(name)
            grown = true
          }
  }
  return names
}

const product = (parts: ReadonlyArray<ReadonlyArray<string>>): string[] =>
  parts.reduce<string[]>(
    (joined, part) =>
      joined.flatMap((head) => part.map((tail) => head + tail)).slice(0, MOST_TEXTS),
    [""],
  )

function textEvaluator(facts: Facts): (node: Node | null | undefined) => string[] {
  const bound = new Map<string, Expression[]>()
  for (const { id, init } of facts.declared)
    if (id.type === "Identifier") bound.set(id.name, [...(bound.get(id.name) ?? []), init])
  const texts = (
    node: Node | null | undefined,
    seen: ReadonlySet<string>,
  ): string[] | undefined => {
    const part = (inner: Node | null | undefined) => texts(inner, seen) ?? [UNKNOWN]
    if (node?.type === "Literal")
      return typeof node.value === "string" || typeof node.value === "number"
        ? [String(node.value)]
        : undefined
    if (node?.type === "TemplateLiteral")
      return product(
        node.quasis.flatMap((quasi, at) => {
          const hole = node.expressions[at]
          return [[quasi.value.cooked ?? quasi.value.raw], ...(hole ? [part(hole)] : [])]
        }),
      )
    if (node?.type === "BinaryExpression")
      return node.operator === "+" ? product([part(node.left), part(node.right)]) : undefined
    if (node?.type === "Identifier") {
      const { name } = node
      if (seen.has(name)) return undefined
      return bound.get(name)?.flatMap((init) => texts(init, new Set([...seen, name])) ?? [UNKNOWN])
    }
    if (node?.type === "CallExpression") {
      const { callee } = node
      if (callee.type !== "MemberExpression" || nameOf(callee.property) !== "join") return undefined
      const held = callee.object
      const lists = held.type === "Identifier" ? (bound.get(held.name) ?? []) : [held]
      const [separator] = node.arguments
      return lists.flatMap((list) =>
        list.type !== "ArrayExpression"
          ? []
          : (separator ? part(separator) : [","]).map((between) =>
              list.elements
                .map((element) =>
                  element === null || element.type === "SpreadElement"
                    ? UNKNOWN
                    : (part(element)[0] ?? UNKNOWN),
                )
                .join(between),
            ),
      )
    }
    if (
      node?.type === "ParenthesizedExpression" ||
      node?.type === "TSAsExpression" ||
      node?.type === "TSSatisfiesExpression" ||
      node?.type === "TSNonNullExpression"
    )
      return texts(node.expression, seen)
    return undefined
  }
  return (node) => texts(node, new Set()) ?? []
}

const within = (inner: Span, outer: Span) => inner.start >= outer.start && inner.end <= outer.end

function reached(facts: Facts, root: Span): Span[] {
  const spans = [root]
  const followed = new Set<string>()
  for (const span of spans)
    for (const each of facts.names) {
      if (!within(each, span) || followed.has(each.name)) continue
      followed.add(each.name)
      for (const { id, init } of facts.declared)
        if (bindings(id).includes(each.name)) spans.push(init)
      for (const declared of facts.functions) if (declared.name === each.name) spans.push(declared)
    }
  return spans
}

const calledName = (call: CallExpression): string | undefined =>
  call.callee.type === "MemberExpression" ? nameOf(call.callee.property) : nameOf(call.callee)

function spawnerNames(facts: Facts): Set<string> {
  const names = new Set(SPAWNERS)
  for (const declaration of facts.imports)
    if (SPAWNING_MODULE.test(declaration.source.value))
      for (const specifier of declaration.specifiers)
        if (specifier.type === "ImportSpecifier" && SPAWNERS.has(nameOf(specifier.imported) ?? ""))
          names.add(specifier.local.name)
  for (const { id, init } of facts.declared) {
    if (id.type === "ObjectPattern")
      for (const property of id.properties)
        if (property.type === "Property" && SPAWNERS.has(nameOf(property.key) ?? ""))
          for (const name of bindings(property.value)) names.add(name)
    const read = init.type === "MemberExpression" ? nameOf(init.property) : nameOf(init)
    if (id.type === "Identifier" && SPAWNERS.has(read ?? "")) names.add(id.name)
  }
  return names
}

/** The app starts from the fixtures alone: a spec that starts Electron itself has no mock keychain, start gate or focus guard. */
const launchesElectron = (file: string, source: string) =>
  scan(file, source, (report, facts) => {
    const textsOf = textEvaluator(facts)
    const named = (node: Node | null | undefined, computed: boolean) =>
      nameOf(node) === "_electron" || (computed && textsOf(node).includes("_electron"))
    const isElectron = (node: Node | null | undefined) =>
      textsOf(node).some((text) => ELECTRON_PACKAGE.test(text))

    const spawners = spawnerNames(facts)
    const starts: ReadonlyArray<Span> = [
      ...facts.calls.filter((call) => spawners.has(calledName(call) ?? "")),
      ...facts.tagged.filter(
        ({ tag }) =>
          nameOf(tag) === "$" || (tag.type === "MemberExpression" && nameOf(tag.property) === "$"),
      ),
    ]
    if (starts.length > 0) {
      let taken = false
      const takes = (offset: number) => {
        taken = true
        report(offset, "takes the electron package's binary in a file that starts a process")
      }
      for (const declaration of facts.imports)
        if (
          ELECTRON_PACKAGE.test(declaration.source.value) &&
          declaration.importKind !== "type" &&
          declaration.specifiers.some(
            (specifier) => specifier.type !== "ImportSpecifier" || specifier.importKind !== "type",
          )
        )
          takes(declaration.start)
      for (const call of facts.calls)
        if (
          (call.callee.type === "Identifier" || call.callee.type === "CallExpression") &&
          isElectron(call.arguments[0])
        )
          takes(call.start)
      for (const load of facts.dynamicImports) if (isElectron(load.source)) takes(load.start)
      if (!taken) {
        for (const declaration of facts.imports)
          if (
            declaration.importKind !== "type" &&
            declaration.specifiers.some(
              (specifier) =>
                (specifier.type !== "ImportSpecifier" || specifier.importKind !== "type") &&
                [
                  specifier.local.name,
                  specifier.type === "ImportSpecifier" ? (nameOf(specifier.imported) ?? "") : "",
                ].some((name) => ELECTRON_NAMED.test(name)),
            )
          )
            report(
              declaration.start,
              "imports a name for the electron binary in a file that starts a process",
            )
        for (const start of starts) {
          const spans = reached(facts, start)
          const inside = (each: Span) => spans.some((span) => within(each, span))
          if (
            facts.names.some((each) => inside(each) && ELECTRON_NAMED.test(each.name)) ||
            facts.texts.some(
              (each) => inside(each) && textsOf(each).some((text) => ELECTRON_LAUNCHER.test(text)),
            )
          )
            report(
              start.start,
              "starts the electron binary, or a name for it, outside e2e/fixtures.ts",
            )
        }
      }
    }

    return {
      ImportSpecifier(node) {
        if (nameOf(node.imported) === "_electron") report(node.start, "imports _electron")
      },
      ExportSpecifier(node) {
        if (nameOf(node.local) === "_electron") report(node.start, "exports _electron")
      },
      ExportAllDeclaration(node) {
        if (PLAYWRIGHT_PACKAGE.test(node.source.value))
          report(node.start, "exports all of Playwright, _electron too")
      },
      MemberExpression(node) {
        if (named(node.property, node.computed)) report(node.start, "reads _electron")
      },
      Property(node) {
        if (named(node.key, node.computed)) report(node.start, "takes _electron out of a module")
      },
    }
  })

const namesPackagedApp = (file: string, source: string) =>
  scan(file, source, (report, facts) => {
    const textsOf = textEvaluator(facts)
    const reported = new Set<number>()
    const names = (offset: number) => {
      if (reported.has(offset)) return
      reported.add(offset)
      report(offset, `names ${PACKAGED_APP}, the option fixtures.ts launches the packaged app from`)
    }
    for (const each of facts.names) if (each.name === PACKAGED_APP) names(each.start)
    for (const each of facts.texts)
      if (textsOf(each).some((text) => text.includes(PACKAGED_APP))) names(each.start)
    return {}
  })

/** A test server that names no host binds every interface of the machine. */
const listensBeyondLoopback = (file: string, source: string) =>
  scan(file, source, (report, facts) => {
    const buns = new Set(["Bun"])
    const serves = new Set<string>()
    for (const declaration of facts.imports)
      if (declaration.source.value === "bun")
        for (const specifier of declaration.specifiers)
          if (specifier.type !== "ImportSpecifier") buns.add(specifier.local.name)
          else if (nameOf(specifier.imported) === "serve") serves.add(specifier.local.name)
    const isBun = (node: Node): boolean =>
      (node.type === "Identifier" && buns.has(node.name)) ||
      (node.type === "MemberExpression" && nameOf(node.property) === "Bun")
    for (const { id, init } of facts.declared) {
      if (isBun(init)) for (const name of takenFrom(id, "serve")) serves.add(name)
      if (id.type === "Identifier" && init.type === "MemberExpression")
        if (nameOf(init.property) === "serve" && isBun(init.object)) serves.add(id.name)
    }

    const named = (options: Node | null | undefined, key: string) =>
      options?.type === "ObjectExpression" &&
      options.properties.some(
        (property) =>
          property.type === "Property" &&
          nameOf(property.key) === key &&
          isText(property.value, LOOPBACK),
      )
    const optionsOf = (node: Node | undefined, depth = 0): ReadonlyArray<Node> =>
      node?.type === "Identifier" && depth < 4
        ? facts.declared
            .filter(({ id }) => id.type === "Identifier" && id.name === node.name)
            .flatMap(({ init }) => optionsOf(init, depth + 1))
        : node === undefined
          ? []
          : [node]
    const constructs = (callee: Node, options: Node | undefined, offset: number) => {
      const server = nameOf(callee.type === "MemberExpression" ? callee.property : callee)
      if (
        (server ?? "").endsWith("Server") &&
        optionsOf(options).some(
          (each) =>
            each.type === "ObjectExpression" &&
            each.properties.some(
              (property) => property.type === "Property" && nameOf(property.key) === "port",
            ) &&
            !named(each, "host") &&
            !named(each, "hostname"),
        )
      )
        report(offset, `listens without the host ${LOOPBACK}`)
    }

    return {
      NewExpression(node: NewExpression) {
        constructs(node.callee, node.arguments[0], node.start)
      },
      CallExpression(call) {
        const { callee } = call
        const [first, second] = call.arguments
        constructs(callee, first, call.start)
        if (
          callee.type === "MemberExpression" &&
          nameOf(callee.property) === "listen" &&
          !isText(second, LOOPBACK) &&
          !named(first, "host")
        )
          report(call.start, `listens without the host ${LOOPBACK}`)
        const serving =
          callee.type === "MemberExpression"
            ? nameOf(callee.property) === "serve" && isBun(callee.object)
            : callee.type === "Identifier" && serves.has(callee.name)
        if (serving && !named(first, "hostname"))
          report(call.start, `serves without the hostname ${LOOPBACK}`)
      },
    }
  })

const holdsLines = (texts: ReadonlyArray<string>) =>
  texts.some((text) => text.replace(/\n$/u, "").includes("\n"))

/** output() has Chromium's own lines between main's, so text with a line break inside it may not be there whole. */
const expectsLinesTogetherFromOutput = (file: string, source: string) =>
  scan(file, source, (report, facts) => {
    const outputs = derivedNames(facts, ["output", ...takenOut(facts, "output")])
    const textsOf = textEvaluator(facts)
    const message =
      "expects two lines of output() together, and Chromium may write one of its own between them: expect each alone, or both with a regular expression that lets others between"
    return {
      CallExpression(call) {
        const { callee } = call
        if (callee.type !== "MemberExpression") return
        const method = nameOf(callee.property)
        const wanted = call.arguments[0]
        if (wanted === undefined || !holdsLines(textsOf(wanted))) return
        if (method === "includes" && mentions(facts, callee.object, outputs))
          report(call.start, message)
        if (method !== "toContain" && method !== "toMatch") return
        let subject = callee.object
        while (subject.type === "MemberExpression") subject = subject.object
        if (subject.type !== "CallExpression") return
        const asked = subject.callee
        const expects =
          nameOf(asked) === "expect" ||
          (asked.type === "MemberExpression" &&
            nameOf(asked.object) === "expect" &&
            ["poll", "soft"].includes(nameOf(asked.property) ?? ""))
        const read = subject.arguments[0]
        if (expects && read !== undefined && mentions(facts, read, outputs))
          report(call.start, message)
      },
    }
  })

describe("the e2e specs' launch", () => {
  it("is found where _electron is imported, exported, read from a module by any spelling or taken out of one, and not where a parameter is named so", () => {
    const named = `import { _electron as electron, expect } from "@playwright/test"`
    expect(launchesElectron("a.ts", named)).toEqual(["a.ts:1: imports _electron"])
    expect(launchesElectron("a.ts", "const app = await pw._electron.launch()")).toEqual([
      "a.ts:1: reads _electron",
    ])
    expect(launchesElectron("a.ts", 'const { _electron } = require("playwright")')).toEqual([
      "a.ts:1: takes _electron out of a module",
    ])
    for (const source of [
      "pw[`_electron`].launch()",
      'pw["_electron"].launch()',
      'const key = "_electron"\npw[key].launch()',
      'const key = "_elec" + "tron"\npw[key].launch()',
      'const { [`_electron`]: electron } = require("playwright")',
    ])
      expect(launchesElectron("a.ts", source), source).toHaveLength(1)
    for (const source of [
      'export { _electron } from "@playwright/test"',
      'export { _electron as electron } from "playwright"',
      "export { _electron }",
    ])
      expect(launchesElectron("a.ts", source), source).toEqual(["a.ts:1: exports _electron"])
    for (const source of ['export * from "@playwright/test"', 'export * from "playwright-core"'])
      expect(launchesElectron("a.ts", source), source).toEqual([
        "a.ts:1: exports all of Playwright, _electron too",
      ])
    expect(launchesElectron("a.ts", "app.evaluate((_electron, pem) => pem)")).toEqual([])
    expect(launchesElectron("a.ts", 'export * from "./fixtures.ts"')).toEqual([])
  })

  it("is found where a file takes the electron package's binary and starts a process, by any spelling of either", () => {
    const takes = (source: string) => launchesElectron("a.ts", source).map((line) => line.slice(5))
    const TAKES = "takes the electron package's binary in a file that starts a process"
    for (const source of [
      'import { createRequire } from "node:module"\nconst bin = createRequire(import.meta.url)("electron")\nspawn(bin, ["."])',
      'const bin = createRequire(import.meta.url)("electron")\nspawn(bin, ["."])',
      'const require = createRequire(import.meta.url)\nexecFileSync(require("electron"), ["."])',
      'const bin: unknown = require("electron")\nBun.spawn([bin as string, "."])',
      'const bin = require("electron")\nBun.spawnSync({ cmd: [bin, "."] })',
      'import electron from "electron"\nspawn(electron, ["."])',
      'import * as electron from "electron"\nrequire("node:child_process").exec(`${electron} .`)',
      'const { spawn: go } = require("node:child_process")\nconst bin = require("electron")\ngo(bin)',
      'import { spawn as go } from "node:child_process"\nconst bin = require("electron")\ngo(bin)',
      'import { fork } from "bun"\nconst bin = require("electron")\nfork(bin)',
      'const { default: bin } = await import("electron")\nBun.$`${bin} .`',
      'const bin = require("electron")\nconst run = child_process.spawn\nrun(bin)',
      'const bin = require("electron/index.js")\nspawn(bin)',
      'const name = "electron"\nconst bin = require(name)\nspawn(bin)',
    ])
      expect(takes(source), source).toEqual([expect.stringContaining(TAKES)])
    for (const source of [
      'import { app } from "electron"\napp.quit()',
      'const bin = require("electron")\nconsole.log(bin)',
      'import type { Rectangle } from "electron"\nspawn("git", [])',
      'import { type Rectangle } from "electron"\nspawn("git", [])',
      'const bin = require("playwright")\nspawn("git", [])',
      'import "electron"\nspawn("git", [])',
    ])
      expect(takes(source), source).toEqual([])
  })

  it("is found where a file starts the electron binary by a command line, a path or a name for it, and not where the word only sits beside a start", () => {
    const starts = (source: string) => launchesElectron("a.ts", source).map((line) => line.slice(5))
    const STARTS = "starts the electron binary, or a name for it, outside e2e/fixtures.ts"
    const IMPORTS = "imports a name for the electron binary in a file that starts a process"
    for (const source of [
      'spawn("bunx", ["electron"])',
      'spawnSync("bunx", ["electron", "."])',
      'spawn("npx", ["electron-vite", "preview"])',
      'execSync("node_modules/.bin/electron .")',
      'spawn(path.join(root, "node_modules", ".bin", "electron"), ["."])',
      'spawn("node_modules/.bin/" + "elec" + "tron")',
      'const bin = "node_modules/.bin/electron"\nBun.spawn([bin, "."])',
      'const args = ["electron", "."]\nspawn("bunx", args)',
      'const run = ["bunx", "electron"].join(" ")\nexecSync(run)',
      'function bin() {\n  return "node_modules/.bin/electron"\n}\nspawn(bin())',
      'spawn(path.join(root, "node_modules", "electron", "dist", "Electron.app", "Contents", "MacOS", "Electron"))',
      "Bun.$`bunx electron .`",
      'spawn(electronBinary(), ["."])',
      'const { electronPath } = paths\nspawn(electronPath, ["."])',
    ])
      expect(starts(source), source).toEqual([expect.stringContaining(STARTS)])
    expect(
      starts('import { electronPath } from "./electron-path.ts"\nspawn(electronPath, ["."])'),
    ).toEqual([expect.stringContaining(IMPORTS), expect.stringContaining(STARTS)])
    for (const source of [
      'import { electronPath } from "./electron-path.ts"\nrun(electronPath)\nspawn("git", [])',
      'import electronPath from "./electron-path.ts"\nspawn("git", [])',
      'import * as launchElectron from "./electron-path.ts"\nspawn("git", [])',
      'import { path as electronBinary } from "./electron-path.ts"\nspawn("git", [])',
    ])
      expect(starts(source), source).toEqual([expect.stringContaining(IMPORTS)])
    for (const source of [
      'spawn("git", ["clone", "electron-app"])',
      'spawn("bun", ["-e", `import("./electron.vite.app.config.ts")`])',
      'spawn("git", ["status"], { env: { ELECTRON_NO_UPDATER: "1" } })',
      'const electronDir = "x"\nspawn("git", [], { cwd: electronDir })',
      'const electronApp = launch()\nspawn("git", [electronApp.name])',
      'spawn("git", ["log"])\nconst title = "starts electron"',
      'spawn("git", ["log"])\nconst bin = "node_modules/.bin/electron"',
      'spawn("git", ["log"]) // spawn("bunx", ["electron"])',
      'import type { ElectronApplication } from "@playwright/test"\nspawn("git", [])',
      'import { type ElectronApplication, test } from "@playwright/test"\nspawn("git", [])',
      'import { electronPath } from "./electron-path.ts"\nconsole.log(electronPath)',
      'const bin = "node_modules/.bin/electron"\nconsole.log(bin)',
    ])
      expect(starts(source), source).toEqual([])
  })

  const specs = trackedText(ROOT).filter(([file]) => file.startsWith("e2e/") && CODE.test(file))

  it("is read by the specs from e2e/", () => {
    expect(specs.map(([file]) => file)).toContain(FIXTURES)
    expect(specs.map(([file]) => file)).toContain("e2e/launch.spec.ts")
  })

  it("is made by e2e/fixtures.ts alone, which passes the mock keychain and holds the start gate", () => {
    expect(
      specs.flatMap(([file, source]) => (file === FIXTURES ? [] : launchesElectron(file, source))),
    ).toEqual([])
  })

  it("finds both launches in e2e/fixtures.ts, so it is not reading nothing", () => {
    const fixtures = specs.find(([file]) => file === FIXTURES)
    const found = launchesElectron(FIXTURES, fixtures?.[1] ?? "")
    expect(found.some((line) => line.endsWith("imports _electron"))).toBe(true)
    expect(found.some((line) => line.includes("takes the electron package's binary"))).toBe(true)
  })
})

describe("the packaged app's path", () => {
  const named = (source: string) => namesPackagedApp("a.spec.ts", source)

  it("is found where a file takes it as a fixture parameter, a member, a string key or a name derived from it, however it is spelled", () => {
    for (const source of [
      'test("x", async ({ packagedApp }) => { spawn(packagedApp!, []) })',
      'test("x", async ({ packagedApp: bin }) => {\n  spawn(bin!, [])\n})',
      'test("x", async ({}, testInfo) => { spawn(testInfo.project.use.packagedApp!, []) })',
      "const { use } = test.info().project\nspawn(use.packagedApp)",
      'const bin = test.info().project.use["packagedApp"]\nspawn(bin)',
      "const bin = test.info().project.use[`packagedApp`]\nspawn(bin)",
      'const bin = test.info().project.use["packaged" + "App"]\nspawn(bin)',
      'const key = "packaged" + "App"\nconst bin = test.info().project.use[key]\nspawn(bin)',
      'const key = ["packaged", "App"].join("")\nspawn(Reflect.get(use, key))',
      "const bin = packagedApp\nspawn(bin)",
      'const text = "packaged"\nconst key = text + "App"\nspawn(use[key])',
      "test.use({ packagedApp: undefined })",
      "const { packagedApp: bin } = test.info().project.use\nspawn(bin)",
      'import { packagedApp } from "./fixtures.ts"\nspawn(packagedApp)',
    ])
      expect(named(source), source).not.toEqual([])
    expect(named('test("x", async ({ packagedApp }) => { spawn(packagedApp!, []) })')).toEqual([
      "a.spec.ts:1: names packagedApp, the option fixtures.ts launches the packaged app from",
      "a.spec.ts:1: names packagedApp, the option fixtures.ts launches the packaged app from",
    ])
    expect(named("const bin = packagedApp\n\nspawn(bin)")).toEqual([
      "a.spec.ts:1: names packagedApp, the option fixtures.ts launches the packaged app from",
    ])
  })

  it("is not found in a word that only looks alike, a comment or a string without it", () => {
    for (const source of [
      "const isPackaged = app.isPackaged",
      "test.skip(!process.env.PACKAGED, 'needs the package')",
      "app.evaluate(({ app: electronApp }) => electronApp.isPackaged)",
      "// packagedApp\nconst packaged = 1",
      "const packagedApps = []",
    ])
      expect(named(source), source).toEqual([])
  })

  const files = trackedText(ROOT).filter(([file]) => file.startsWith("e2e/") && CODE.test(file))

  it("is named by e2e/fixtures.ts and the packaged config alone, which start the app from it", () => {
    expect(
      files.flatMap(([file, source]) =>
        PACKAGED_OWNERS.has(file) ? [] : namesPackagedApp(file, source),
      ),
    ).toEqual([])
  })

  it("is found in e2e/fixtures.ts and the packaged config, so it is not reading nothing", () => {
    for (const owner of PACKAGED_OWNERS) {
      const source = files.find(([file]) => file === owner)?.[1]
      expect(namesPackagedApp(owner, source ?? "").length, owner).toBeGreaterThan(0)
    }
  })
})

describe("the e2e test servers", () => {
  it("are found where listen or Bun.serve names no loopback host, by any way to reach Bun.serve", () => {
    for (const source of [
      "server.listen(0, resolve)",
      "server.listen(0)",
      'server.listen(0, "0.0.0.0", resolve)',
      "server.listen({ port: 0 })",
      "server[`listen`](0)",
      "Bun.serve({ port: 0, fetch })",
      'import { serve } from "bun"\nserve({ port: 0, fetch })',
      'import { serve as start } from "bun"\nstart({ port: 0, fetch })',
      'import * as bun from "bun"\nbun.serve({ port: 0, fetch })',
      'import bun from "bun"\nbun.serve({ port: 0, fetch })',
      "const { serve } = Bun\nserve({ port: 0, fetch })",
      "const { serve: start } = globalThis.Bun\nstart({ port: 0, fetch })",
      "const start = Bun.serve\nstart({ port: 0, fetch })",
      "globalThis.Bun.serve({ port: 0, fetch })",
      "new WebSocketServer({ port: 0 })",
      "new WebSocket.Server({ port: 0 })",
      "new ws.Server({ port })",
      'new WebSocketServer({ port: 0, host: "0.0.0.0" })',
      'new WebSocketServer({ port: 0, host: "localhost" })',
      "new WebSocketServer({ port: 0, ...rest })",
      "const options = { port: 0 }\nnew WebSocketServer(options)",
      "const options = { port: 0 }\nconst same = options\nnew WebSocketServer(same)",
    ])
      expect(listensBeyondLoopback("a.ts", source), source).toHaveLength(1)
    for (const source of [
      'new WebSocketServer({ port: 0, host: "127.0.0.1" })',
      'new WebSocket.Server({ host: "127.0.0.1", port: 0 })',
      'new WebSocketServer({ port: 0, hostname: "127.0.0.1" })',
      "new WebSocketServer({ server })",
      "new WebSocketServer({ noServer: true })",
      'new McpServer({ name: "x", version: "1" })',
      'const options = { port: 0, host: "127.0.0.1" }\nnew WebSocketServer(options)',
      "new WebSocketServer(options)",
      "const options = options\nnew WebSocketServer(options)",
      "net.connect({ port: 8080 })",
      "new Client({ port: 8080 })",
    ])
      expect(listensBeyondLoopback("a.ts", source), source).toEqual([])
    expect(listensBeyondLoopback("a.ts", "server.listen(0, '127.0.0.1', resolve)")).toEqual([])
    expect(listensBeyondLoopback("a.ts", 'server.listen({ port: 0, host: "127.0.0.1" })')).toEqual(
      [],
    )
    expect(listensBeyondLoopback("a.ts", 'Bun.serve({ hostname: "127.0.0.1", fetch })')).toEqual([])
    expect(
      listensBeyondLoopback(
        "a.ts",
        'import { serve } from "bun"\nserve({ hostname: "127.0.0.1", fetch })',
      ),
    ).toEqual([])
    expect(listensBeyondLoopback("a.ts", 'import { serve } from "./serve.ts"\nserve(0)')).toEqual(
      [],
    )
    expect(listensBeyondLoopback("a.ts", "const { serve } = stand\nserve(0)")).toEqual([])
    expect(listensBeyondLoopback("a.ts", 'const text = "server.listen(0)" // listen(0)')).toEqual(
      [],
    )
  })

  it("listen on 127.0.0.1 only", () => {
    const specs = trackedText(ROOT).filter(([file]) => file.startsWith("e2e/") && CODE.test(file))
    expect(specs.map(([file]) => file)).toContain("e2e/forge-stand-in.ts")
    expect(specs.flatMap(([file, source]) => listensBeyondLoopback(file, source))).toEqual([])
  })
})

describe("a spec that reads main's output", () => {
  it("is found where output() is made to hold two lines together, however it is asked and however the text is made, and not for one line, a count, a poll of another output or a regular expression", () => {
    for (const source of [
      "expect(output()).toContain(`first\\nsecond`)",
      'await expect.poll(output).toContain("first\\nsecond")',
      "expect(launched.output()).not.toContain(`first ${name}\\n  second`)",
      'await expect.poll(() => output()).toContain("first\\nsecond")',
      'await expect.poll(async () => await output(), { timeout: 5_000 }).toContain("first\\nsecond")',
      'expect.soft(output()).toContain("first\\nsecond")',
      'const out = output()\nexpect(out).toContain("first\\nsecond")',
      'const { output: read } = launched\nexpect(read()).toContain("first\\nsecond")',
      'const { output: read } = launched\nconst out = read()\nexpect(out).toContain("first\\nsecond")',
      'const text = "first\\nsecond"\nexpect(output()).toContain(text)',
      'expect(output()).toContain("first\\n" + "second")',
      'expect(output()).toContain(["first", "second"].join("\\n"))',
      'const lines = ["first", "second"]\nexpect(output()).toContain(lines.join("\\n"))',
      'expect(output()).toContain(`first${"\\n"}second`)',
      'expect(output().includes("first\\nsecond")).toBe(true)',
      'expect(await output()).toContain("first\\nsecond")',
      'expect(output()).toMatch("first\\nsecond")',
      'await expect.poll(output).toMatch("first\\nsecond")',
      "await expect.poll(() => output()).not.toMatch(`first\\nsecond`)",
      'expect(launched.output()).toMatch("first\\n" + "second")',
      'const out = output()\nexpect(out).toMatch(["first", "second"].join("\\n"))',
    ])
      expect(expectsLinesTogetherFromOutput("a.spec.ts", source), source).toHaveLength(1)
    for (const source of [
      'expect(output()).toContain("first\\n")',
      'expect(output()).toContain("first")',
      'await expect.poll(serverOutput).toContain("first\\nsecond")',
      'await expect.poll(() => serverOutput()).toContain("first\\nsecond")',
      'const out = await serverOutput()\nexpect(out).toContain("first\\nsecond")',
      'expect.soft(files()).toContain("first\\nsecond")',
      'const text = "first\\nsecond"\nexpect(files()).toContain(text)',
      'expect(output()).toContain(["first", "second"].join(" "))',
      'expect(output().includes("first")).toBe(true)',
      "expect(output()).toMatch(/first\\n[\\s\\S]*second/)",
      'expect(files()).toContain("first\\nsecond")',
      'expect(output()).toMatch("first")',
      'expect(output()).toMatch("first\\n")',
      'expect(files()).toMatch("first\\nsecond")',
      'await expect.poll(serverOutput).toMatch("first\\nsecond")',
    ])
      expect(expectsLinesTogetherFromOutput("a.spec.ts", source), source).toEqual([])
  })

  it("expects no two lines of output() together", () => {
    const specs = trackedText(ROOT).filter(
      ([file]) => file.startsWith("e2e/") && file.endsWith(".spec.ts"),
    )
    expect(specs.map(([file]) => file)).toContain("e2e/runbook.spec.ts")
    expect(specs.flatMap(([file, source]) => expectsLinesTogetherFromOutput(file, source))).toEqual(
      [],
    )
  })
})
