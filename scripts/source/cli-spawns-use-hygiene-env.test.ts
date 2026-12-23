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
  type MemberExpression,
  type Node,
  type ObjectExpression,
  type ObjectProperty,
  parseSync,
  type TaggedTemplateExpression,
  Visitor,
} from "oxc-parser"
import { CHECKED_TEST_SUPPORT } from "../checked-test-support.ts"

const REPO = path.resolve(import.meta.dirname, "../..")
const TOOLS = { gh: "GH_ENV_OVERRIDES", glab: "GLAB_ENV_OVERRIDES" } as const
type Tool = keyof typeof TOOLS

const SPAWNS = new Set(["spawn", "spawnSync", "execFile", "execFileSync"])
const EXECS = new Set(["exec", "execSync"])
const TOOL_BINARY = /^(?:.*[\\/])?(gh|glab)(?:\.exe)?$/gu
const TOOL_WORD = /(?<![\w-])(gh|glab)(?:\.exe)?(?![\w-])/gu
const MUTATORS = new Set(["assign", "defineProperty", "defineProperties", "setPrototypeOf"])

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
  readonly mutations: Map<string, Array<Frame | undefined>>
  readonly processModules: Set<string>
  readonly shells: Map<CallExpression, Expression | undefined>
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
type Held = Extract<Leaf, { kind: "object" | "array" }>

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
    .filter(
      (file) =>
        CHECKED_TEST_SUPPORT.has(file) ||
        !/\.test\.tsx?$|\/test-utils\/|\/integration\/|\/testdata\//.test(file),
    )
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

const CHILD_PROCESS = /^(?:node:)?child_process$/u

const calleeIs = (call: CallExpression, name: string): boolean => {
  const callee = unwrap(call.callee)
  return callee.type === "Identifier" && callee.name === name
}

const namedCall = (call: CallExpression): string | undefined => {
  const callee = unwrap(call.callee)
  if (callee.type === "Identifier") return callee.name
  return callee.type === "MemberExpression" && !callee.computed
    ? nameOf(callee.property)
    : undefined
}

const startsOf = (name: string | undefined) =>
  name !== undefined && (SPAWNS.has(name) || EXECS.has(name)) ? name : undefined

function promisified(call: CallExpression, facts: Facts): string | undefined {
  if (namedCall(call) !== "promisify") return undefined
  const wrapped = plain(call.arguments[0])
  const target = wrapped === undefined ? undefined : unwrap(wrapped)
  if (target?.type === "Identifier") return startsOf(facts.aliases.get(target.name) ?? target.name)
  return target?.type === "MemberExpression" && !target.computed
    ? startsOf(nameOf(target.property))
    : undefined
}

function calleeName(call: CallExpression, facts: Facts): string | undefined {
  const callee = unwrap(call.callee)
  if (callee.type === "Identifier") return facts.aliases.get(callee.name) ?? callee.name
  if (callee.type === "CallExpression") return promisified(callee, facts)
  if (callee.type !== "MemberExpression") return undefined
  return callee.computed
    ? callee.property.type === "Literal" && typeof callee.property.value === "string"
      ? callee.property.value
      : undefined
    : nameOf(callee.property)
}

function isShellTag(tag: Expression, shellNames: ReadonlySet<string>): boolean {
  const held = unwrap(tag)
  if (held.type === "Identifier") return shellNames.has(held.name)
  return held.type === "MemberExpression" && !held.computed && held.property.name === "$"
}

function taggedRoot(node: Expression): TaggedTemplateExpression | undefined {
  const held = unwrap(node)
  if (held.type === "TaggedTemplateExpression") return held
  if (held.type === "CallExpression")
    return held.callee.type === "MemberExpression" ? taggedRoot(held.callee.object) : undefined
  return held.type === "MemberExpression" ? taggedRoot(held.object) : undefined
}

const shellCall = (node: TaggedTemplateExpression): CallExpression =>
  ({
    type: "CallExpression",
    callee: node.tag,
    arguments: [node.quasi],
    optional: false,
    start: node.start,
    end: node.end,
  }) as unknown as CallExpression

const isFunction = (node: Node | null | undefined): node is Fn =>
  node?.type === "FunctionDeclaration" ||
  node?.type === "FunctionExpression" ||
  node?.type === "ArrowFunctionExpression"

function factsOf(file: string, source: string): Facts {
  const parsed = parseSync(file, source)
  const first = parsed.errors[0]
  if (first) throw new Error(`${file} does not parse: ${first.message}`)
  const facts: Facts = {
    file,
    source,
    bindings: new Map(),
    aliases: new Map(),
    mutations: new Map(),
    processModules: new Set(),
    shells: new Map(),
    sites: [],
  }
  const shellNames = new Set(["$"])
  const shellEnvs = new Map<TaggedTemplateExpression, Expression | undefined>()
  const tagged: Array<{ readonly node: TaggedTemplateExpression; readonly frames: Frame[] }> = []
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
  const mutate = (target: Node | null | undefined) => {
    let root = target
    while (root?.type === "MemberExpression") root = root.object
    if (root?.type !== "Identifier") return
    facts.mutations.set(root.name, [...(facts.mutations.get(root.name) ?? []), frames.at(-1)])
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
      if (node.source.value === "bun")
        for (const specifier of node.specifiers)
          if (specifier.type === "ImportSpecifier" && nameOf(specifier.imported) === "$")
            shellNames.add(specifier.local.name)
      if (!CHILD_PROCESS.test(node.source.value)) return
      for (const specifier of node.specifiers)
        if (specifier.type === "ImportSpecifier") alias(specifier.local, nameOf(specifier.imported))
        else facts.processModules.add(specifier.local.name)
    },
    VariableDeclarator(node) {
      const init = node.init === null ? undefined : unwrap(node.init)
      const [required] = init?.type === "CallExpression" ? init.arguments : []
      if (
        node.id.type === "Identifier" &&
        init?.type === "CallExpression" &&
        calleeIs(init, "require") &&
        required?.type === "Literal" &&
        typeof required.value === "string" &&
        CHILD_PROCESS.test(required.value)
      )
        facts.processModules.add(node.id.name)
      if (node.id.type === "ObjectPattern")
        for (const property of node.id.properties)
          if (property.type !== "RestElement") {
            const local =
              property.value.type === "AssignmentPattern" ? property.value.left : property.value
            alias(local, nameOf(property.key))
            if (local.type === "Identifier" && nameOf(property.key) === "$")
              shellNames.add(local.name)
          }
      if (node.id.type === "Identifier" && init?.type === "CallExpression") {
        const wrapped = promisified(init, facts)
        if (wrapped !== undefined) facts.aliases.set(node.id.name, wrapped)
      }
      if (node.id.type === "Identifier" && init !== undefined && isShellTag(init, shellNames))
        shellNames.add(node.id.name)
      if (node.id.type !== "Identifier" || node.init === null) return
      nameFunction(node.init, node.id.name)
      bind(node.id.name, node.init)
    },
    AssignmentExpression(node) {
      if (node.left.type === "Identifier") bind(node.left.name, node.right)
      else mutate(node.left)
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
    FunctionDeclaration(node) {
      if (node.id !== null) bind(node.id.name, node as unknown as Expression)
      enter(node)
    },
    "FunctionDeclaration:exit": leave,
    FunctionExpression: enter,
    "FunctionExpression:exit": leave,
    ArrowFunctionExpression: enter,
    "ArrowFunctionExpression:exit": leave,
    TaggedTemplateExpression(node) {
      tagged.push({ node, frames: [...frames] })
    },
    CallExpression(node) {
      facts.sites.push({ call: node, frames: [...frames] })
      const callee = unwrap(node.callee)
      if (
        callee.type === "MemberExpression" &&
        !callee.computed &&
        callee.property.name === "env"
      ) {
        const shell = taggedRoot(callee.object)
        if (shell !== undefined) shellEnvs.set(shell, plain(node.arguments[0]))
      }
      if (
        callee.type === "MemberExpression" &&
        !callee.computed &&
        callee.object.type === "Identifier" &&
        callee.object.name === "Object" &&
        MUTATORS.has(callee.property.name)
      )
        mutate(node.arguments[0])
    },
  }).visit(parsed.program)
  for (const { node, frames: held } of tagged)
    if (isShellTag(node.tag, shellNames)) {
      const call = shellCall(node)
      facts.shells.set(call, shellEnvs.get(node))
      facts.sites.push({ call, frames: held })
    }
  for (let grown = true; grown;) {
    grown = false
    const link = (from: string, to: string) => {
      const owners = facts.mutations.get(from) ?? []
      const have = facts.mutations.get(to) ?? []
      const missing = owners.filter((owner) => !have.includes(owner))
      if (missing.length === 0) return
      facts.mutations.set(to, [...have, ...missing])
      grown = true
    }
    for (const [name, bound] of facts.bindings)
      for (const { value } of bound) {
        const held = unwrap(value)
        if (held.type !== "Identifier") continue
        link(held.name, name)
        link(name, held.name)
      }
  }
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
    if (mutatedAt(value.name, facts, frames)) return [{ kind: "other" }]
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
  if (value.type === "MemberExpression" && depth < 6)
    return leavesOf(value.object, facts, frames, depth + 1).flatMap((held): Leaf[] =>
      held.kind === "object" || held.kind === "array"
        ? picked(held, memberName(value)).flatMap((one) =>
            leavesOf(one, facts, held.frames, depth + 1),
          )
        : [{ kind: "other" }],
    )
  return [{ kind: "other" }]
}

function mutatedAt(name: string, facts: Facts, frames: ReadonlyArray<Frame>): boolean {
  const owners = facts.mutations.get(name)
  if (owners === undefined) return false
  const topLevel = (facts.bindings.get(name) ?? []).some((bound) => bound.frames.length === 0)
  return topLevel || owners.some((owner) => owner === undefined || frames.includes(owner))
}

const memberName = (node: MemberExpression): string | undefined =>
  node.computed
    ? node.property.type === "Literal"
      ? String(node.property.value)
      : undefined
    : node.property.name

function picked(held: Held, name: string | undefined) {
  if (held.kind === "array")
    return held.node.elements.flatMap((element, index) =>
      element === null ||
      element.type === "SpreadElement" ||
      (name !== undefined && name !== String(index))
        ? []
        : [element],
    )
  return held.node.properties.flatMap((property) =>
    property.type !== "Property" ||
    property.computed ||
    (name !== undefined && nameOf(property.key) !== name)
      ? []
      : [property.value as Expression],
  )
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

function stringsIn(node: unknown, found: string[] = []): string[] {
  if (Array.isArray(node)) for (const child of node) stringsIn(child, found)
  if (node === null || typeof node !== "object" || Array.isArray(node)) return found
  const { type, value } = node as { type?: string; value?: unknown }
  if (type === "Literal" && typeof value === "string") found.push(value)
  if (type === "TemplateElement") found.push((value as { cooked?: string | null }).cooked ?? "")
  for (const [key, child] of Object.entries(node)) if (key !== "parent") stringsIn(child, found)
  return found
}

function textsOf(
  node: Node | null | undefined,
  facts: Facts,
  frames: ReadonlyArray<Frame>,
  seen = new Set<Node>(),
  depth = 0,
): string[] {
  if (node === null || node === undefined || depth > 8 || seen.has(node)) return []
  seen.add(node)
  const again = (next: Node | null | undefined, within = frames) =>
    textsOf(next, facts, within, seen, depth + 1)
  if (node.type === "Literal") return typeof node.value === "string" ? [node.value] : []
  if (node.type === "TemplateLiteral")
    return [
      ...node.quasis.map((quasi) => quasi.value.cooked ?? ""),
      ...node.expressions.flatMap((one) => again(one)),
    ]
  if (node.type === "Identifier")
    return (facts.bindings.get(node.name) ?? []).flatMap((bound) =>
      again(bound.value, bound.frames),
    )
  if (isFunction(node)) return stringsIn(node.body)
  if (
    node.type === "ParenthesizedExpression" ||
    node.type === "TSAsExpression" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "TSNonNullExpression" ||
    node.type === "TSTypeAssertion" ||
    node.type === "ChainExpression"
  )
    return again(node.expression)
  if (node.type === "AwaitExpression" || node.type === "SpreadElement") return again(node.argument)
  if (node.type === "ConditionalExpression")
    return [...again(node.consequent), ...again(node.alternate)]
  if (node.type === "LogicalExpression" || node.type === "BinaryExpression")
    return [...again(node.left), ...again(node.right)]
  if (node.type === "SequenceExpression") return node.expressions.flatMap((one) => again(one))
  if (node.type === "ArrayExpression") return node.elements.flatMap((one) => again(one))
  if (node.type === "ObjectExpression")
    return node.properties.flatMap((property) =>
      property.type !== "Property"
        ? again(property)
        : !property.computed && nameOf(property.key) === "env"
          ? []
          : again(property.value),
    )
  if (node.type === "MemberExpression") {
    const held = leavesOf(node.object, facts, frames).filter(
      (leaf): leaf is Held => leaf.kind === "object" || leaf.kind === "array",
    )
    return held.length === 0
      ? again(node.object)
      : held.flatMap((leaf) =>
          picked(leaf, memberName(node)).flatMap((one) => again(one, leaf.frames)),
        )
  }
  if (node.type === "CallExpression")
    return [
      ...again(node.callee.type === "MemberExpression" ? node.callee.object : node.callee),
      ...node.arguments.flatMap((one) => again(one)),
    ]
  return []
}

const toolsIn = (text: string, pattern: RegExp): Tool[] =>
  [...text.matchAll(pattern)].flatMap((found) =>
    found[1] === "gh" || found[1] === "glab" ? [found[1]] : [],
  )

function toolsOf(leaf: Leaf, facts: Facts): Tool[] {
  if (leaf.kind === "text") return toolsIn(leaf.value, TOOL_BINARY)
  if (leaf.kind !== "call" || namedCall(leaf.node) === "buildCliEnv") return []
  return textsOf(leaf.node, facts, leaf.frames).flatMap((text) => toolsIn(text, TOOL_BINARY))
}

function reachedTools(site: Site, facts: Facts): Tool[] {
  return [
    ...new Set(
      site.call.arguments.flatMap((argument) =>
        textsOf(argument, facts, site.frames).flatMap((text) => toolsIn(text, TOOL_WORD)),
      ),
    ),
  ]
}

interface Shape {
  readonly binary: Leaf[]
  readonly options: Leaf[]
}

const startedTools = (shape: Shape, site: Site, facts: Facts): Tool[] => [
  ...new Set([
    ...shape.binary.flatMap((leaf) => toolsOf(leaf, facts)),
    ...reachedTools(site, facts),
  ]),
]

function firstWord(leaves: Leaf[]): Leaf[] {
  return leaves.map((leaf) =>
    leaf.kind === "text" ? { kind: "text", value: leaf.value.trim().split(/\s+/u)[0] ?? "" } : leaf,
  )
}

function spawnShape(site: Site, facts: Facts): Shape | undefined {
  const { call, frames } = site
  if (facts.shells.has(call))
    return { binary: [], options: leavesOf(plain(facts.shells.get(call)), facts, frames) }
  const name = calleeName(call, facts)
  if (name === undefined) return undefined
  const callee = unwrap(call.callee)
  const onBun =
    callee.type === "MemberExpression" &&
    callee.object.type === "Identifier" &&
    callee.object.name === "Bun"
  if (
    EXECS.has(name) &&
    callee.type === "MemberExpression" &&
    !(callee.object.type === "Identifier" && facts.processModules.has(callee.object.name))
  )
    return undefined
  const at = (index: number) => leavesOf(plain(call.arguments[index]), facts, frames)
  const head = (leaf: Leaf): Leaf[] => {
    if (leaf.kind !== "array") return [leaf]
    const first = leaf.node.elements[0]
    return first === null || first === undefined || first.type === "SpreadElement"
      ? [{ kind: "other" }]
      : leavesOf(first, facts, leaf.frames)
  }
  const written = at(0).filter((leaf) => leaf.kind === "object")
  if (SPAWNS.has(name) && written.length > 0)
    return {
      binary: written.flatMap((leaf) =>
        leavesOf(plain(commandOf(leaf)), facts, leaf.frames).flatMap(head),
      ),
      options: envOf(written, facts),
    }
  if (onBun && (name === "spawn" || name === "spawnSync"))
    return { binary: at(0).flatMap(head), options: envOf(at(1), facts) }
  if (EXECS.has(name)) return { binary: firstWord(at(0)), options: envOf(at(1), facts) }
  if (!SPAWNS.has(name)) return undefined
  const second = at(1)
  return {
    binary: at(0),
    options: envOf(second.some((leaf) => leaf.kind === "object") ? second : at(2), facts),
  }
}

function commandOf(leaf: Extract<Leaf, { kind: "object" }>): Expression | undefined {
  const cmd = leaf.node.properties
    .filter((property) => property.type === "Property")
    .filter((property) => !property.computed && nameOf(property.key) === "cmd")
    .at(-1)
  return cmd === undefined ? undefined : (cmd.value as Expression)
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
          const tools = startedTools(shape, site, facts)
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
            const found = toolsOf(leaf, facts)
            tools.push(...found)
            if (found.length > 0) reach(name)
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
        for (const tool of new Set(startedTools(shape, site, facts))) {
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
          leavesOf(plain(call.arguments[index]), facts, site.frames).flatMap((leaf) =>
            toolsOf(leaf, facts),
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

  it("leaves a start with no gh or glab word in it, and a call that only looks like a start, alone", () => {
    const quiet = [
      `spawner.spawn("bash", args, { env: process.env })`,
      `spawner.spawn("git", args)`,
      `Bun.spawn(["echo", "hello"], { env: process.env })`,
      `Bun.spawn({ cmd: [command, "x"], env: process.env })`,
      `spawner.spawn(command, args)`,
      `spawn("ghost", ["x"])\nspawn("/opt/glabs", ["x"])`,
      `spawn("git", ["push", "gh-pages", "--github"])`,
      `exec("ls here")`,
      `const note = "gh"\nspawner.spawn("sh", ["-c", "true"])`,
      `/gh/.exec(line)\nPATTERN.exec(text)\nPATTERN.exec("gh auth")`,
      `// spawner.spawn("gh", args)\nconst text = 'spawner.spawn("glab", args)'`,
      `spawner.spawn("git", args, { env: { GH_HOST: host, PATH: "gh" } })`,
    ]
    for (const source of quiet) expect(faultsOf(source)).toEqual([])
  })

  it("finds a gh or glab word that reaches a start of any binary, through a member, a call, a join, a shell line or Bun.spawn's own object", () => {
    const raw = `{ env: { ...process.env } }`
    const bins = `const BINS = { gh: "gh", glab: "glab" }\n`
    const bad = [
      `${bins}spawner.spawn(BINS.gh, args, ${raw})`,
      `${bins}spawner.spawn(BINS["glab"], args, ${raw})`,
      `const names = ["gh"]\nspawner.spawn(names[0], args, ${raw})`,
      `spawner.spawn(which("gh"), args, ${raw})`,
      `spawner.spawn(path.join(dir, "gh"), args, ${raw})`,
      `spawner.spawn(path.join(dir, "glab.exe"), args, ${raw})`,
      `spawner.spawn(\`\${dir}/gh\`, args, ${raw})`,
      `spawner.spawn(dir + "/glab", args, ${raw})`,
      `const bin = () => "gh"\nspawner.spawn(bin(), args, ${raw})`,
      `function bin() {\n  return "glab"\n}\nspawner.spawn(bin(), args, ${raw})`,
      `Bun.spawn({ cmd: ["gh", "x"], env: process.env })`,
      `Bun.spawn({ cmd: ["glab", "x"] })`,
      `const cmd = ["gh", "x"]\nBun.spawnSync({ cmd, ...rest })`,
      `const options = { cmd: ["gh", "x"], env: { ...process.env } }\nBun.spawn(options)`,
      `import { spawn } from "bun"\nspawn({ cmd: ["gh", "x"] })`,
      `spawner.spawn("sh", ["-c", "gh auth token"], ${raw})`,
      `spawner.spawn("bash", ["-lc", \`cd \${dir} && glab mr list\`], ${raw})`,
      `Bun.spawn(["sh", "-c", "gh auth status"])`,
      `const script = "gh auth token"\nspawner.spawn("sh", ["-c", script], ${raw})`,
      `const line = ["gh", "auth"].join(" ")\nspawner.spawn("sh", ["-c", line], ${raw})`,
      `import { execFileSync } from "node:child_process"\nexecFileSync("sh", ["-c", "glab x"])`,
      `import cp from "node:child_process"\ncp.exec("gh auth token")`,
      `const cp = require("node:child_process")\ncp.execSync("glab config get token")`,
      `spawner.spawn("env", ["gh", "auth"], ${raw})`,
      `Bun.spawn(["echo", "gh"], { env: process.env })`,
      `exec("ls gh")`,
    ]
    for (const source of bad) expect(faultsOf(source)).toHaveLength(1)
    expect(faultsOf(`${bins}spawner.spawn(BINS[provider], args, ${raw})`)).toEqual([
      expect.stringMatching(/starts gh with/u),
      expect.stringMatching(/starts glab with/u),
    ])
    expect(faultsOf(`${bins}spawner.spawn(BINS.glab, args, ${raw})`)).toEqual([
      expect.stringMatching(/starts glab with/u),
    ])
  })

  it("finds a gh or glab word in Bun's shell lines and in a promisified start, whichever way each is named", () => {
    const raw = `{ env: { ...process.env } }`
    const bad = [
      "Bun.$`gh auth status`",
      "Bun.$`gh auth status`.quiet()",
      "await Bun.$`glab auth status`.text()",
      "Bun.$`gh auth status`.env(process.env)",
      "Bun.$`gh auth status`.quiet().env({ ...process.env })",
      "Bun.$`gh auth status`.env(buildCliEnv(base, GLAB_ENV_OVERRIDES))",
      "Bun.$`glab auth status`.env(buildCliEnv(base, GH_ENV_OVERRIDES))",
      'import { $ } from "bun"\n$`gh auth token`',
      'import { $ as sh } from "bun"\nsh`gh x`',
      "const { $ } = Bun\n$`gh x`",
      "const { $: sh } = Bun\nsh`glab x`",
      "const sh = Bun.$\nsh`glab x`",
      'const bin = "gh"\nBun.$`${bin} auth status`',
      'const line = "glab auth status"\nBun.$`${line}`',
      "const go = (env) => Bun.$`gh x`.env(env)\ngo(process.env)",
      'import { execFile } from "node:child_process"\nimport { promisify } from "node:util"\nawait promisify(execFile)("gh", ["auth", "status"])',
      `util.promisify(execFile)("gh", ["x"], ${raw})`,
      'promisify(cp.execFile)("glab", ["x"])',
      'const run = promisify(execFile)\nawait run("gh", ["auth"])',
      `const run = util.promisify(cp.execFile)\nrun("gh", ["x"], ${raw})`,
      'import { execFile as ef } from "node:child_process"\nconst run = promisify(ef)\nrun("glab", ["x"])',
      'import cp from "node:child_process"\nconst run = promisify(cp.execFile)\nrun("gh", ["x"])',
      'const sh = promisify(exec)\nsh("gh auth token")',
      'promisify(exec)("glab config get token")',
      'const run = promisify(execFile)\nconst probe = (args) => run("gh", args)\nprobe(["x"])',
    ]
    for (const source of bad) expect(faultsOf(source), source).toHaveLength(1)
  })

  it("passes the same shell lines and promisified starts given an env built from their tool's overrides, and leaves a line or a promisified call with no gh or glab word alone", () => {
    const gh = `{ env: buildCliEnv(base, GH_ENV_OVERRIDES) }`
    const glab = `{ env: buildCliEnv(base, GLAB_ENV_OVERRIDES) }`
    const good = [
      "Bun.$`gh auth status`.env(buildCliEnv(base, GH_ENV_OVERRIDES))",
      "await Bun.$`glab auth status`.env(buildCliEnv(base, GLAB_ENV_OVERRIDES)).quiet()",
      "Bun.$`gh x`.quiet().env(buildCliEnv(base, GH_ENV_OVERRIDES))",
      'import { $ } from "bun"\n$`gh x`.env(buildCliEnv(base, GH_ENV_OVERRIDES))',
      "const go = (env) => Bun.$`gh x`.env(env)\ngo(buildCliEnv(base, GH_ENV_OVERRIDES))",
      "Bun.$`ls ${dir}`",
      "Bun.$`echo gh-pages`",
      "html`gh x`\nString.raw`glab x`",
      `promisify(execFile)("gh", ["x"], ${gh})`,
      `const run = promisify(execFile)\nrun("glab", ["x"], ${glab})`,
      `const sh = promisify(exec)\nsh("gh auth token", ${gh})`,
      'const run = promisify(execFile)\nrun("git", ["x"])',
      'promisify(setTimeout)("gh")',
      'const decompress = promisify(brotliDecompress)\ndecompress("gh")',
    ]
    for (const source of good) expect(faultsOf(source), source).toEqual([])
  })

  it("passes the same starts given an env built from their tool's overrides", () => {
    const gh = `{ env: buildCliEnv(base, GH_ENV_OVERRIDES) }`
    const glab = `{ env: buildCliEnv(base, GLAB_ENV_OVERRIDES) }`
    const bins = `const BINS = { gh: "gh", glab: "glab" }\n`
    const good = [
      `${bins}spawner.spawn(BINS.gh, args, ${gh})`,
      `${bins}spawner.spawn(BINS["glab"], args, ${glab})`,
      `spawner.spawn(which("gh"), args, ${gh})`,
      `spawner.spawn(path.join(dir, "gh"), args, ${gh})`,
      `spawner.spawn(\`\${dir}/glab\`, args, ${glab})`,
      `const bin = () => "gh"\nspawner.spawn(bin(), args, ${gh})`,
      `Bun.spawn({ cmd: ["gh", "x"], env: buildCliEnv(base, GH_ENV_OVERRIDES) })`,
      `const cmd = ["glab", "x"]\nBun.spawnSync({ cmd, env: buildCliEnv(base, GLAB_ENV_OVERRIDES) })`,
      `spawner.spawn("sh", ["-c", "gh auth token"], ${gh})`,
      `Bun.spawn(["sh", "-c", "glab auth status"], ${glab})`,
      `import cp from "node:child_process"\ncp.exec("gh auth token", ${gh})`,
      `const env = buildCliEnv(base, GH_ENV_OVERRIDES)\nconst other = {}\nother.PATH = "x"\nspawner.spawn("gh", args, { env })`,
    ]
    for (const source of good) expect(faultsOf(source)).toEqual([])
  })

  it("finds an env that is changed after buildCliEnv gave it", () => {
    const built = `const env = buildCliEnv(base, GH_ENV_OVERRIDES)\n`
    const start = `\nspawner.spawn("gh", args, { env })`
    const bad = [
      `${built}env.GITHUB_TOKEN = token${start}`,
      `${built}env["GH_TOKEN"] = token${start}`,
      `${built}env.PATH ??= path${start}`,
      `${built}Object.assign(env, process.env)${start}`,
      `${built}Object.defineProperty(env, "GH_TOKEN", { value: token })${start}`,
      `${built}env.nested.GH_TOKEN = token${start}`,
      `${built}const copy = env\ncopy.GH_TOKEN = token${start}`,
      `${built}const copy = env\ncopy.GH_TOKEN = token\nspawner.spawn("gh", args, { env: copy })`,
      `const go = (token) => {\n  ${built}  env.GH_TOKEN = token\n  return spawner.spawn("gh", args, { env })\n}`,
      `const go = (env) => {\n  env.GH_TOKEN = token\n  return spawner.spawn("gh", args, { env })\n}`,
      `const env = buildCliEnv(base, GH_ENV_OVERRIDES)\nconst go = () => {\n  Object.assign(env, process.env)\n}\nspawner.spawn("gh", args, { env })`,
    ]
    for (const source of bad)
      expect(faultsOf(source)).toEqual([
        expect.stringMatching(/starts gh with an env that is not/u),
      ])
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
      `detectCliToken(path.join(dir, "gh"), ["x"], 5000, GH_ENV_OVERRIDES)`,
      `const BINS = { gh: "gh" }\ndetectCliToken(BINS.gh, ["x"], 5000, GH_ENV_OVERRIDES)`,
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
      `const BINS = { gh: "gh" }\ndetectCliToken(BINS.gh, ["x"], 5000)`,
      `const BINS = ["glab"]\ndetectCliToken(BINS[0], ["x"], 5000, process.env)`,
      `detectCliToken(path.join(dir, "gh"), ["x"], 5000)`,
      `detectCliToken(which("glab"), ["x"], 5000, GH_ENV_OVERRIDES)`,
      `const bin = () => "gh"\ndetectCliToken(bin(), ["x"], 5000)`,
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
