import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import {
  type Argument,
  type ArrayExpression,
  type ArrowFunctionExpression,
  type CallExpression,
  type Expression,
  type Function as FunctionNode,
  type Node,
  type ObjectExpression,
  type ObjectProperty,
  parseSync,
  Visitor,
} from "oxc-parser"

const REPO = path.resolve(import.meta.dirname, "../..")
const TOOLS = { gh: "GH_ENV_OVERRIDES", glab: "GLAB_ENV_OVERRIDES" } as const
type Tool = keyof typeof TOOLS

const SPAWNS = new Set(["spawn", "spawnSync", "execFile", "execFileSync"])
const EXECS = new Set(["exec", "execSync"])
const TOOL_BINARY = /^(?:.*[\\/])?(gh|glab)(?:\.exe)?$/u

type Fn = FunctionNode | ArrowFunctionExpression

interface Frame {
  readonly name: string | undefined
  readonly params: ReadonlyArray<string | undefined>
}

interface Bound {
  readonly value: Expression
  readonly frames: ReadonlyArray<Frame>
}

interface Site {
  readonly call: CallExpression
  readonly frames: ReadonlyArray<Frame>
}

interface Facts {
  readonly file: string
  readonly source: string
  readonly bindings: Map<string, Bound[]>
  readonly aliases: Map<string, string>
  readonly sites: Site[]
}

type Leaf =
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "param"; readonly frame: Frame; readonly index: number }
  | { readonly kind: "nothing" }
  | {
      readonly kind: "object"
      readonly node: ObjectExpression
      readonly frames: ReadonlyArray<Frame>
    }
  | {
      readonly kind: "array"
      readonly node: ArrayExpression
      readonly frames: ReadonlyArray<Frame>
    }
  | { readonly kind: "call"; readonly node: CallExpression; readonly frames: ReadonlyArray<Frame> }
  | { readonly kind: "other" }

type Param = Extract<Leaf, { kind: "param" }>

const sources = (): string[] => {
  const listed = Bun.spawnSync(
    ["git", "ls-files", "-z", "--", "packages/*.ts", "packages/*.tsx", "blocks/*.ts"],
    { cwd: REPO },
  )
  expect(listed.exitCode).toBe(0)
  return listed.stdout
    .toString()
    .split("\0")
    .filter(Boolean)
    .filter((file) => !/\.test\.tsx?$|\/test-utils\/|\/integration\/|\/testdata\//.test(file))
}

const plain = (argument: Argument | undefined): Expression | undefined =>
  argument === undefined || argument.type === "SpreadElement" ? undefined : argument

function unwrap(node: Expression): Expression {
  return node.type === "ParenthesizedExpression" ||
    node.type === "TSAsExpression" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "TSNonNullExpression" ||
    node.type === "TSTypeAssertion" ||
    node.type === "ChainExpression"
    ? unwrap(node.expression)
    : node.type === "AwaitExpression"
      ? unwrap(node.argument)
      : node
}

const nameOf = (key: Node): string | undefined =>
  key.type === "Identifier"
    ? key.name
    : key.type === "Literal" && typeof key.value === "string"
      ? key.value
      : undefined

const namedCall = (call: CallExpression): string | undefined => {
  const callee = unwrap(call.callee)
  if (callee.type === "Identifier") return callee.name
  return callee.type === "MemberExpression" && !callee.computed
    ? nameOf(callee.property)
    : undefined
}

function calleeName(call: CallExpression, facts: Facts): string | undefined {
  const callee = unwrap(call.callee)
  if (callee.type === "Identifier") return facts.aliases.get(callee.name) ?? callee.name
  if (callee.type !== "MemberExpression") return undefined
  return callee.computed
    ? callee.property.type === "Literal" && typeof callee.property.value === "string"
      ? callee.property.value
      : undefined
    : nameOf(callee.property)
}

const isFunction = (node: Node | null | undefined): node is Fn =>
  node?.type === "FunctionDeclaration" ||
  node?.type === "FunctionExpression" ||
  node?.type === "ArrowFunctionExpression"

function factsOf(file: string, source: string): Facts {
  const parsed = parseSync(file, source)
  const first = parsed.errors[0]
  if (first) throw new Error(`${file} does not parse: ${first.message}`)
  const facts: Facts = { file, source, bindings: new Map(), aliases: new Map(), sites: [] }
  const names = new Map<object, string>()
  const frames: Frame[] = []
  const bind = (name: string, value: Expression) => {
    facts.bindings.set(name, [...(facts.bindings.get(name) ?? []), { value, frames: [...frames] }])
  }
  const nameFunction = (target: Node | null | undefined, name: string | undefined) => {
    const value = target && target.type !== "SpreadElement" ? unwrap(target as Expression) : target
    if (name !== undefined && isFunction(value)) names.set(value, name)
  }
  const enter = (fn: Fn) => {
    const own = fn.type === "FunctionDeclaration" || fn.type === "FunctionExpression" ? fn.id : null
    frames.push({
      name: names.get(fn) ?? own?.name,
      params: fn.params.map((param) => {
        const target = param.type === "AssignmentPattern" ? param.left : param
        return target.type === "Identifier" ? target.name : undefined
      }),
    })
  }
  const leave = () => {
    frames.pop()
  }
  const alias = (local: Node, imported: string | undefined) => {
    if (
      local.type === "Identifier" &&
      imported !== undefined &&
      (SPAWNS.has(imported) || EXECS.has(imported))
    )
      facts.aliases.set(local.name, imported)
  }
  new Visitor({
    ImportDeclaration(node) {
      if (!/^(?:node:)?child_process$/u.test(node.source.value)) return
      for (const specifier of node.specifiers)
        if (specifier.type === "ImportSpecifier") alias(specifier.local, nameOf(specifier.imported))
    },
    VariableDeclarator(node) {
      if (node.id.type === "ObjectPattern")
        for (const property of node.id.properties)
          if (property.type !== "RestElement")
            alias(
              property.value.type === "AssignmentPattern" ? property.value.left : property.value,
              nameOf(property.key),
            )
      if (node.id.type !== "Identifier" || node.init === null) return
      nameFunction(node.init, node.id.name)
      bind(node.id.name, node.init)
    },
    AssignmentExpression(node) {
      if (node.left.type === "Identifier") bind(node.left.name, node.right)
      nameFunction(
        node.right,
        node.left.type === "Identifier"
          ? node.left.name
          : node.left.type === "MemberExpression"
            ? nameOf(node.left.property)
            : undefined,
      )
    },
    Property(node) {
      nameFunction(node.value, nameOf(node.key))
    },
    MethodDefinition(node) {
      nameFunction(node.value, nameOf(node.key))
    },
    FunctionDeclaration: enter,
    "FunctionDeclaration:exit": leave,
    FunctionExpression: enter,
    "FunctionExpression:exit": leave,
    ArrowFunctionExpression: enter,
    "ArrowFunctionExpression:exit": leave,
    CallExpression(node) {
      facts.sites.push({ call: node, frames: [...frames] })
    },
  }).visit(parsed.program)
  return facts
}

function leavesOf(
  node: Expression | undefined,
  facts: Facts,
  frames: ReadonlyArray<Frame>,
  depth = 0,
): Leaf[] {
  if (node === undefined) return [{ kind: "nothing" }]
  const value = unwrap(node)
  if (value.type === "Literal") {
    if (typeof value.value === "string") return [{ kind: "text", value: value.value }]
    return value.value === null ? [{ kind: "nothing" }] : [{ kind: "other" }]
  }
  if (value.type === "TemplateLiteral")
    return [{ kind: "text", value: value.quasis[0]?.value.cooked ?? "" }]
  if (value.type === "Identifier") {
    const owner = [...frames].reverse().find((frame) => frame.params.includes(value.name))
    if (owner !== undefined)
      return [{ kind: "param", frame: owner, index: owner.params.indexOf(value.name) }]
    const bound = facts.bindings.get(value.name)
    if (bound === undefined || depth > 4)
      return value.name === "undefined" ? [{ kind: "nothing" }] : [{ kind: "other" }]
    return bound.flatMap((one) => leavesOf(one.value, facts, one.frames, depth + 1))
  }
  if (value.type === "ConditionalExpression")
    return [
      ...leavesOf(value.consequent, facts, frames, depth),
      ...leavesOf(value.alternate, facts, frames, depth),
    ]
  if (value.type === "LogicalExpression")
    return [
      ...leavesOf(value.left, facts, frames, depth),
      ...leavesOf(value.right, facts, frames, depth),
    ]
  if (value.type === "ObjectExpression") return [{ kind: "object", node: value, frames }]
  if (value.type === "ArrayExpression") return [{ kind: "array", node: value, frames }]
  if (value.type === "CallExpression") return [{ kind: "call", node: value, frames }]
  return [{ kind: "other" }]
}

function envOf(leaves: ReadonlyArray<Leaf>, facts: Facts): Leaf[] {
  return leaves.flatMap((leaf): Leaf[] => {
    if (leaf.kind === "nothing" || leaf.kind === "param") return [leaf]
    if (leaf.kind !== "object") return [{ kind: "other" }]
    const properties = leaf.node.properties
    const at = properties
      .map((property) => property.type === "Property" && nameOf(property.key) === "env")
      .lastIndexOf(true)
    const spreads = (from: number) =>
      properties.slice(from).some((property) => property.type === "SpreadElement")
    if (at < 0) return spreads(0) ? [{ kind: "other" }] : [{ kind: "nothing" }]
    if (spreads(at + 1)) return [{ kind: "other" }]
    return leavesOf((properties[at] as ObjectProperty).value as Expression, facts, leaf.frames)
  })
}

function refName(node: Expression | undefined, facts: Facts, depth = 0): string | undefined {
  if (node === undefined) return undefined
  const value = unwrap(node)
  if (value.type === "MemberExpression") return nameOf(value.property)
  if (value.type !== "Identifier") return undefined
  const bound = facts.bindings.get(value.name) ?? []
  const only = bound.length === 1 ? bound[0]?.value : undefined
  if (depth < 4 && only !== undefined && ["Identifier", "MemberExpression"].includes(only.type))
    return refName(only, facts, depth + 1)
  return value.name
}

const buildsCliEnv = (leaf: Leaf): leaf is Extract<Leaf, { kind: "call" }> =>
  leaf.kind === "call" && namedCall(leaf.node) === "buildCliEnv"

const builtFrom = (leaf: Leaf, tool: Tool, facts: Facts): boolean =>
  buildsCliEnv(leaf) && refName(plain(leaf.node.arguments[1]), facts) === TOOLS[tool]

const named = (leaf: Leaf): leaf is Param => leaf.kind === "param" && leaf.frame.name !== undefined

function carriedBy(leaf: Leaf, facts: Facts): Param[] {
  if (named(leaf)) return [leaf]
  if (!buildsCliEnv(leaf)) return []
  return leavesOf(plain(leaf.node.arguments[1]), facts, leaf.frames).filter(named)
}

const passesOn = (leaf: Leaf): boolean =>
  leaf.kind === "param" || leaf.kind === "nothing" || buildsCliEnv(leaf)

function toolOf(leaf: Leaf): Tool | undefined {
  const found = leaf.kind === "text" ? TOOL_BINARY.exec(leaf.value)?.[1] : undefined
  return found === "gh" || found === "glab" ? found : undefined
}

interface Shape {
  readonly binary: Leaf[]
  readonly options: Leaf[]
}

function firstWord(leaves: Leaf[]): Leaf[] {
  return leaves.map((leaf) =>
    leaf.kind === "text" ? { kind: "text", value: leaf.value.trim().split(/\s+/u)[0] ?? "" } : leaf,
  )
}

function spawnShape(site: Site, facts: Facts): Shape | undefined {
  const { call, frames } = site
  const name = calleeName(call, facts)
  if (name === undefined) return undefined
  const callee = unwrap(call.callee)
  const onBun =
    callee.type === "MemberExpression" &&
    callee.object.type === "Identifier" &&
    callee.object.name === "Bun"
  const at = (index: number) => leavesOf(plain(call.arguments[index]), facts, frames)
  if (onBun && (name === "spawn" || name === "spawnSync")) {
    const binary = at(0).flatMap((leaf): Leaf[] => {
      if (leaf.kind !== "array") return [leaf]
      const head = leaf.node.elements[0]
      return head === null || head === undefined || head.type === "SpreadElement"
        ? [{ kind: "other" }]
        : leavesOf(head, facts, leaf.frames)
    })
    return { binary, options: envOf(at(1), facts) }
  }
  if (EXECS.has(name)) return { binary: firstWord(at(0)), options: envOf(at(1), facts) }
  if (!SPAWNS.has(name)) return undefined
  const second = at(1)
  return {
    binary: at(0),
    options: envOf(second.some((leaf) => leaf.kind === "object") ? second : at(2), facts),
  }
}

interface Registry {
  readonly passes: Map<string, Set<number>>
  readonly carries: Map<string, Set<number>>
  readonly bound: Map<string, { readonly tool: Tool; readonly indexes: Set<number> }>
  readonly viaTool: Set<string>
}

function registryOf(all: ReadonlyArray<Facts>): Registry {
  const registry: Registry = {
    passes: new Map(),
    carries: new Map(),
    bound: new Map(),
    viaTool: new Set(),
  }
  let grown = true
  const put = (map: Map<string, Set<number>>, name: string, index: number) => {
    const set = map.get(name) ?? new Set<number>()
    map.set(name, set)
    if (!set.has(index)) {
      set.add(index)
      grown = true
    }
  }
  const tie = (name: string, tool: Tool, index: number) => {
    const key = `${name}\0${tool}`
    const found = registry.bound.get(key) ?? { tool, indexes: new Set<number>() }
    registry.bound.set(key, found)
    if (!found.indexes.has(index)) {
      found.indexes.add(index)
      grown = true
    }
  }
  const carry = (param: Param, tools: ReadonlyArray<Tool>) => {
    if (param.frame.name === undefined) return
    put(registry.carries, param.frame.name, param.index)
    for (const tool of tools) tie(param.frame.name, tool, param.index)
  }
  const reach = (name: string) => {
    if (!registry.viaTool.has(name)) {
      registry.viaTool.add(name)
      grown = true
    }
  }
  while (grown) {
    grown = false
    for (const facts of all)
      for (const site of facts.sites) {
        const name = calleeName(site.call, facts)
        if (name === undefined) continue
        const shape = spawnShape(site, facts)
        if (shape !== undefined) {
          const tools = shape.binary.flatMap((leaf) => toolOf(leaf) ?? [])
          for (const leaf of shape.binary.filter(named))
            put(registry.passes, leaf.frame.name as string, leaf.index)
          for (const leaf of shape.options)
            for (const param of carriedBy(leaf, facts)) carry(param, tools)
          continue
        }
        const passes = registry.passes.get(name)
        const tools: Tool[] = []
        for (const index of passes ?? []) {
          for (const leaf of leavesOf(plain(site.call.arguments[index]), facts, site.frames)) {
            const tool = toolOf(leaf)
            if (tool !== undefined) tools.push(tool)
            if (tool !== undefined) reach(name)
            if (named(leaf)) {
              put(registry.passes, leaf.frame.name as string, leaf.index)
              if (registry.viaTool.has(leaf.frame.name as string)) reach(name)
            }
          }
        }
        for (const index of registry.carries.get(name) ?? [])
          for (const leaf of leavesOf(plain(site.call.arguments[index]), facts, site.frames))
            for (const param of carriedBy(leaf, facts)) carry(param, tools)
        for (const [key, entry] of registry.bound)
          if (key.startsWith(`${name}\0`))
            for (const index of entry.indexes)
              for (const leaf of leavesOf(plain(site.call.arguments[index]), facts, site.frames))
                for (const param of carriedBy(leaf, facts)) carry(param, [entry.tool])
      }
  }
  return registry
}

const lineAt = (source: string, offset: number): number =>
  source.slice(0, offset).split("\n").length

interface Checked {
  readonly faults: string[]
  readonly sites: Set<string>
}

function checkAll(all: ReadonlyArray<Facts>): Checked {
  const registry = registryOf(all)
  const checked: Checked = { faults: [], sites: new Set() }
  const fault = (facts: Facts, call: CallExpression, text: string) =>
    checked.faults.push(`${facts.file}:${lineAt(facts.source, call.start)}: ${text}`)
  const taken = (facts: Facts, site: Site, tool: Tool, indexes: Iterable<number>): boolean => {
    const arrived = [...indexes].map((index) => plain(site.call.arguments[index]))
    return (
      arrived.length > 0 &&
      arrived.every((argument) => {
        if (argument !== undefined && refName(argument, facts) === TOOLS[tool]) return true
        const leaves = leavesOf(argument, facts, site.frames)
        return (
          leaves.length > 0 && leaves.every((leaf) => builtFrom(leaf, tool, facts) || named(leaf))
        )
      })
    )
  }
  for (const facts of all)
    for (const site of facts.sites) {
      const { call } = site
      const name = calleeName(call, facts)
      if (name === undefined) continue
      const shape = spawnShape(site, facts)
      if (shape !== undefined) {
        for (const tool of new Set(shape.binary.flatMap((leaf) => toolOf(leaf) ?? []))) {
          checked.sites.add(`${tool}:${name}`)
          if (!shape.options.every((leaf) => builtFrom(leaf, tool, facts) || named(leaf)))
            fault(
              facts,
              call,
              `starts ${tool} with an env that is not buildCliEnv(..., ${TOOLS[tool]}): a child given the process's own environment keeps the token variables the overrides unset`,
            )
        }
        const owners = shape.binary.filter(named).map((leaf) => leaf.frame.name as string)
        if (owners.some((owner) => registry.viaTool.has(owner)) && !shape.options.every(passesOn))
          fault(
            facts,
            call,
            `starts the binary its caller names for ${owners.join(", ")} with an env that is not the one its caller passes or buildCliEnv(...)`,
          )
        continue
      }
      for (const index of registry.passes.get(name) ?? []) {
        for (const tool of new Set(
          leavesOf(plain(call.arguments[index]), facts, site.frames).flatMap(
            (leaf) => toolOf(leaf) ?? [],
          ),
        )) {
          checked.sites.add(`${tool}:${name}`)
          if (!taken(facts, site, tool, registry.carries.get(name) ?? []))
            fault(
              facts,
              call,
              `calls ${name} for ${tool} without ${TOOLS[tool]} or an env built from it`,
            )
        }
      }
      for (const [key, entry] of registry.bound) {
        if (!key.startsWith(`${name}\0`)) continue
        checked.sites.add(`${entry.tool}:${name}`)
        if (!taken(facts, site, entry.tool, entry.indexes))
          fault(
            facts,
            call,
            `calls ${name} for ${entry.tool} without an env built from ${TOOLS[entry.tool]}`,
          )
      }
    }
  checked.faults.sort()
  return checked
}

const checkFiles = (files: Readonly<Record<string, string>>): Checked =>
  checkAll(Object.entries(files).map(([file, text]) => factsOf(file, text)))

it("starts every gh and glab process with the env built from its tool's overrides", () => {
  const all = sources().map((file) => factsOf(file, readFileSync(path.join(REPO, file), "utf8")))
  const checked = checkAll(all)
  expect(checked.faults).toEqual([])
  for (const site of [
    "gh:spawn",
    "glab:spawn",
    "gh:detectCliToken",
    "gh:probeGhStatus",
    "glab:probeGlabStatus",
  ])
    expect(checked.sites).toContain(site)
})

describe("the scan of a gh or glab start", () => {
  const gen = (body: string) => `Effect.gen(function* () {\n${body}\n})`
  const faultsOf = (source: string, others: Readonly<Record<string, string>> = {}) =>
    checkFiles({ "packages/x/a.ts": source, ...others }).faults
  const SPAWN = (options: string, binary = `"glab"`) =>
    `const run = (args) => ${gen(`  const spawner = yield* ProcessSpawner\n  const environment = yield* Environment\n  const childEnv = buildCliEnv(yield* environment.getAll(), GLAB_ENV_OVERRIDES)\n  const proc = yield* spawner.spawn(${binary}, args, ${options})`)}`

  it("passes an env built by buildCliEnv from the overrides of the tool it starts", () => {
    const good = [
      SPAWN("{ env: childEnv }"),
      SPAWN("{ env: buildCliEnv(base, GLAB_ENV_OVERRIDES) }"),
      SPAWN("{ cwd, env: childEnv }"),
      SPAWN("{ ...rest, env: childEnv }"),
      SPAWN("{ env: ok ? childEnv : buildCliEnv(base, GLAB_ENV_OVERRIDES) }"),
      `const BIN = "gh"\nspawner.spawn(BIN, args, { env: buildCliEnv(base, GH_ENV_OVERRIDES) })`,
      `const OVERRIDES = GH_ENV_OVERRIDES\nspawner.spawn("gh", args, { env: buildCliEnv(base, OVERRIDES) })`,
      `spawner.spawn("gh", args, { env: buildCliEnv(base, auth.GH_ENV_OVERRIDES) })`,
      `Bun.spawn(["gh", "auth", "status"], { env: buildCliEnv(base, GH_ENV_OVERRIDES) })`,
      `Bun.spawnSync(["/usr/bin/glab", "x"], { env: buildCliEnv(base, GLAB_ENV_OVERRIDES) })`,
      `import { spawn } from "node:child_process"\nspawn("glab", ["x"], { env: buildCliEnv(base, GLAB_ENV_OVERRIDES) })`,
      `import { execFileSync } from "node:child_process"\nexecFileSync("gh", ["x"], { env: buildCliEnv(base, GH_ENV_OVERRIDES) })`,
      `import cp from "node:child_process"\ncp.spawn("gh", ["x"], { env: buildCliEnv(base, GH_ENV_OVERRIDES) })`,
      `const start = () => ${gen(`  const { spawn } = yield* ProcessSpawner\n  yield* spawn("gh", args, { env: buildCliEnv(base, GH_ENV_OVERRIDES) })`)}`,
      `execSync("gh auth token", { env: buildCliEnv(base, GH_ENV_OVERRIDES) })`,
    ]
    for (const source of good) expect(faultsOf(source)).toEqual([])
  })

  it("finds a spawn that gives the child the process's environment back", () => {
    const bad = [
      SPAWN("{ env: { ...(yield* environment.getAll()), ...childEnv } }"),
      SPAWN("{ env: { ...childEnv, GITLAB_TOKEN: token } }"),
      SPAWN("{ env: process.env }"),
      SPAWN("{ env: yield* environment.getAll() }"),
      SPAWN("{ env: { PATH: path } }"),
      SPAWN("{ env: childEnv, ...rest }"),
      SPAWN("{ cwd }"),
      SPAWN("undefined"),
      SPAWN("options"),
      SPAWN("{ env: ok ? childEnv : process.env }"),
      SPAWN("{ env: buildCliEnv(base, GH_ENV_OVERRIDES) }"),
      SPAWN("{ env: buildCliEnv(base, overrides) }"),
      SPAWN("{ env: buildCliEnv(base, { unset: [], set: {} }) }"),
      SPAWN("{ env }"),
      `spawner.spawn("gh", args)`,
    ]
    for (const source of bad)
      expect(faultsOf(source)).toEqual([
        expect.stringMatching(
          /^packages\/x\/a\.ts:\d+: starts (?:gh|glab) with an env that is not/u,
        ),
      ])
  })

  it("finds the same start named through a variable, Bun.spawn, a bare spawn or a command line", () => {
    const raw = `{ env: { ...process.env } }`
    const bad = [
      `const GH = "gh"\nspawner.spawn(GH, args, ${raw})`,
      `const GH = "/usr/local/bin/gh"\nspawner.spawn(GH, args)`,
      `let cli = "x"\ncli = "glab"\nspawner.spawn(cli, args, ${raw})`,
      `Bun.spawn(["gh", "auth", "status"], ${raw})`,
      `Bun.spawnSync(["glab", "x"])`,
      `const argv = ["glab", "x"]\nBun.spawn(argv, ${raw})`,
      `import { spawn } from "node:child_process"\nspawn("gh", ["x"], ${raw})`,
      `import { spawn as run } from "node:child_process"\nrun("gh", ["x"], ${raw})`,
      `import { execFileSync } from "node:child_process"\nexecFileSync("glab", ["x"])`,
      `import cp from "node:child_process"\ncp.spawnSync("gh", ["x"], ${raw})`,
      `const start = () => ${gen(`  const { spawn } = yield* ProcessSpawner\n  yield* spawn("gh", args, ${raw})`)}`,
      `execSync("gh auth token")`,
      `exec("glab config get token", ${raw})`,
    ]
    for (const source of bad) expect(faultsOf(source)).toHaveLength(1)
    expect(faultsOf(`const cli = wide ? "gh" : "glab"\nspawner.spawn(cli, args, ${raw})`)).toEqual([
      expect.stringMatching(/starts gh with/u),
      expect.stringMatching(/starts glab with/u),
    ])
  })

  it("leaves a start of anything but gh and glab alone", () => {
    const quiet = [
      `spawner.spawn("bash", args, { env: process.env })`,
      `spawner.spawn("git", args)`,
      `Bun.spawn(["echo", "gh"], { env: process.env })`,
      `Bun.spawn([command, "gh"])`,
      `spawner.spawn(command, args)`,
      `spawn("ghost", ["x"])\nspawn("/opt/glabs", ["x"])`,
      `exec("ls gh")`,
      `const note = "gh"\nspawner.spawn("sh", [note])`,
      `/gh/.exec(line)\nPATTERN.exec(text)`,
      `// spawner.spawn("gh", args)\nconst text = 'spawner.spawn("glab", args)'`,
    ]
    for (const source of quiet) expect(faultsOf(source)).toEqual([])
  })

  const TOKEN = `export const detectCliToken = (command, args, timeoutMs, envOverrides) =>\n  Effect.gen(function* () {\n    const spawner = yield* ProcessSpawner\n    const environment = yield* Environment\n    const result = yield* Effect.result(\n      Effect.gen(function* () {\n        const childEnv = envOverrides\n          ? buildCliEnv(yield* environment.getAll(), envOverrides)\n          : undefined\n        const proc = yield* spawner.spawn(command, args, childEnv ? { env: childEnv } : undefined)\n      }),\n    )\n  })`
  const STATUS = `const runForOutput = (command, args, env) =>\n  Effect.gen(function* () {\n    const proc = yield* spawner.spawn(command, args, env ? { env } : undefined)\n  })\nconst probeCliStatus = (command, pattern, env) => runForOutput(command, ["version"], env)\nexport const probeGhStatus = (env) => probeCliStatus("gh", GH_PATTERN, env)\nexport const probeGlabStatus = (env) => probeCliStatus("glab", GLAB_PATTERN, env)`

  it("follows a binary through the functions that start it, in any file", () => {
    const others = { "packages/x/token.ts": TOKEN, "packages/x/status.ts": STATUS }
    const good = [
      `detectCliToken("gh", ["auth", "token"], 5000, GH_ENV_OVERRIDES)`,
      `detectCliToken("glab", ["x"], 5000, GLAB_ENV_OVERRIDES)`,
      `const overrides = GH_ENV_OVERRIDES\ndetectCliToken("gh", ["x"], 5000, overrides)`,
      `detectCliToken("gh", ["x"], 5000, buildCliEnv(base, GH_ENV_OVERRIDES))`,
      `detectCliToken("ls", ["x"], 5000)`,
      `probeGhStatus(buildCliEnv(all, GH_ENV_OVERRIDES))`,
      `const env = buildCliEnv(all, GLAB_ENV_OVERRIDES)\nprobeGlabStatus(env)`,
      `const wrap = (env) => probeGhStatus(env)\nwrap(buildCliEnv(all, GH_ENV_OVERRIDES))`,
      `const wrap = (overrides) => detectCliToken("gh", ["x"], 5000, overrides)\nwrap(GH_ENV_OVERRIDES)`,
    ]
    for (const source of good) expect(faultsOf(source, others)).toEqual([])
    const bad = [
      `detectCliToken("gh", ["auth", "token"], 5000)`,
      `detectCliToken("gh", ["x"], 5000, GLAB_ENV_OVERRIDES)`,
      `detectCliToken("gh", ["x"], 5000, { unset: [], set: {} })`,
      `const GH = "gh"\ndetectCliToken(GH, ["x"], 5000, process.env)`,
      `probeGhStatus()`,
      `probeGhStatus(process.env)`,
      `probeGhStatus({ ...all })`,
      `probeGhStatus(buildCliEnv(all, GLAB_ENV_OVERRIDES))`,
      `probeGlabStatus(buildCliEnv(all, GH_ENV_OVERRIDES))`,
      `const wrap = (env) => probeGhStatus(env)\nwrap(process.env)`,
      `const wrap = (overrides) => detectCliToken("gh", ["x"], 5000, overrides)\nwrap(undefined)`,
      `const wrap = (args, timeoutMs) => detectCliToken("gh", args, timeoutMs)`,
    ]
    for (const source of bad) expect(faultsOf(source, others)).toHaveLength(1)
  })

  it("finds a function that starts the binary its caller names with an env of its own", () => {
    const mutated = TOKEN.replace(
      "childEnv ? { env: childEnv } : undefined",
      "{ env: { ...(yield* environment.getAll()), ...childEnv } }",
    )
    expect(mutated).not.toBe(TOKEN)
    const call = `detectCliToken("gh", ["x"], 5000, GH_ENV_OVERRIDES)`
    const body =
      /^packages\/x\/token\.ts:\d+: starts the binary its caller names for detectCliToken/u
    expect(checkFiles({ "packages/x/token.ts": mutated, "packages/x/a.ts": call }).faults).toEqual(
      expect.arrayContaining([expect.stringMatching(body)]),
    )
    expect(checkFiles({ "packages/x/token.ts": mutated }).faults).toEqual([])
    const spreading = TOKEN.replace(
      "buildCliEnv(yield* environment.getAll(), envOverrides)",
      "{ ...(yield* environment.getAll()), ...buildCliEnv({}, envOverrides) }",
    )
    expect(spreading).not.toBe(TOKEN)
    expect(
      checkFiles({ "packages/x/token.ts": spreading, "packages/x/a.ts": call }).faults,
    ).toEqual(expect.arrayContaining([expect.stringMatching(body)]))
    const unseen = STATUS.replace("env ? { env } : undefined", "{ env: process.env }")
    expect(unseen).not.toBe(STATUS)
    expect(
      checkFiles({
        "packages/x/status.ts": unseen,
        "packages/x/a.ts": `probeGhStatus(buildCliEnv(all, GH_ENV_OVERRIDES))`,
      }).faults,
    ).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/starts the binary its caller names for runForOutput with an env/u),
      ]),
    )
  })

  it("names the line of the start", () => {
    expect(faultsOf(`const a = 1\n\nspawner.spawn("gh", args, { env: process.env })`)).toEqual([
      expect.stringMatching(/^packages\/x\/a\.ts:3: starts gh with an env that is not/u),
    ])
  })
})
