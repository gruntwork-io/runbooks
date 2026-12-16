import { describe, expect, it } from "bun:test"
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
  type TaggedTemplateExpression,
  type TemplateLiteral,
} from "oxc-parser"
import { trackedText } from "./tracked-text.ts"

const ROOT = path.resolve(import.meta.dirname, "../..")

const TEST_FILE = /(?:\.test\.tsx?$|^e2e\/|\/test-utils\/|\/integration\/|\/fixtures\/)/u
const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs|jsx)$/u
const APP_TEST = /^(?:packages|blocks|e2e)\//u
const STARTING_FILES = 22

const SCAN_MS_PER_FILE = 20
const SCAN_FLOOR_MS = 10_000
const isScanned = (file: string) => SOURCE_FILE.test(file) && TEST_FILE.test(file)
const SCANNED_FILES = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: ROOT })
  .stdout.toString()
  .split("\0")
  .filter(isScanned).length

const CHILD_PROCESS = /^(?:node:)?child_process$/u
const BUN_MODULE = /^bun$/u
const GIT_COMMAND = /(?:^|[\\/])git(?:\.exe)?$/iu
const ENV_COMMAND = /(?:^|[\\/])env$/u
const SHELL_COMMAND = /(?:^|[\\/])(?:ba|z|da|k|fi)?sh$/u
const SHELL_FLAG = /^-[A-Za-z]*c[A-Za-z]*$/u
const ENV_ASSIGNMENT = /^([A-Za-z_]\w*)=/u
const ENV_OPTION = /^-/u
const SETS_ENV = /^(?:setEnv|stubEnv|env\.set)$/u
const LOOKUP = /(?:command\s+-v|which|type(?:\s+-p)?|whereis)\s+git(?![\w-])/u
const LOOKUP_CALL = /^(?:which|whichSync|resolve\w*|find\w*|locate\w*)$/u
const TEMP_FOLDER_CALL = /^(?:mkdtemp|mkdtempSync)$/u
const JOIN_CALL = /^join$/u
const TMPDIR_CALL = /^tmpdir$/u
const FS_MODULE = /^(?:node:)?fs(?:\/promises)?$/u
const PATH_MODULE = /^(?:node:)?path(?:\/(?:posix|win32))?$/u
const OS_MODULE = /^(?:node:)?os$/u
const SUB_MODULE = new Set(["promises", "posix", "win32"])
const PATH_CALL =
  /^(?:join|resolve|normalize|relative|dirname|realpath(?:Sync)?|native|toString|String|trim|replace|slice|concat|format|fileURLToPath)$/u
const DESCRIBE_CALL = /^(?:[\w$]+\.)?describe(?:\.\w+)*$/u
const HOOK_CALL = /^(?:[\w$]+\.)?(?:beforeAll|beforeEach)$/u
const ALL_HOOK_CALL = /^(?:[\w$]+\.)?(?:beforeAll|afterAll)$/u
const EACH_HOOK_CALL = /^(?:[\w$]+\.)?beforeEach$/u
const SEPARATORS = /&&|\|\||\$\(|[;|&\n(){}`]/u
const SHELL_ASSIGNMENT = /(?:^|[\s;&|(])([A-Za-z_]\w*)=([^\s;&|)]*)/gu
const SHELL_PREFIX = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "time"])
const SHELL_WRAPPER = new Set(["exec", "nohup", "nice", "sudo", "builtin", "xargs"])
const SHELL_LOOKUP = new Set(["which", "type", "hash", "whereis"])
const DEVELOPER_TEXT = /^(?:~|\$HOME|\$\{HOME\}|\/Users\/|\/home\/|\/root(?:\/|$))/u
const SANDBOX_TEXT =
  /^(?:\/tmp|\/var\/tmp|\/var\/folders|\/private\/(?:tmp|var)|\/nonexistent|\/dev\/null)(?:\/|$)/u
const WORD_SPLIT = /\s+/u
const HOLE = String.fromCodePoint(1)

const NODE_ARGV = new Set(["spawn", "spawnSync", "execFile", "execFileSync"])
const NODE_LINE = new Set(["exec", "execSync"])
const BUN_ARGV = new Set(["spawn", "spawnSync"])
const NAMES_CONFIG = /^--(?:global|system)(?:=.*)?$/u
const LOOKUP_NAME = /(?:^|\.)which(?:Sync|\.sync)?$/u
const TEST_SCOPE_CALL =
  /^(?:[\w$]+\.)?(?:beforeAll|beforeEach|afterAll|afterEach|it|test|describe)(?:\.\w+)*$/u

const SANDBOX_KEYS = ["HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_SYSTEM"]
const REQUIRED: ReadonlyArray<{ readonly need: string; readonly keys: ReadonlyArray<string> }> = [
  { need: "GIT_CONFIG_GLOBAL or HOME", keys: ["GIT_CONFIG_GLOBAL", "HOME"] },
  {
    need: "GIT_CONFIG_NOSYSTEM or GIT_CONFIG_SYSTEM",
    keys: ["GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_SYSTEM"],
  },
]
const EXPECTED: Readonly<Record<string, string>> = {
  HOME: "a folder the test made with mkdtemp, never the developer's home",
  GIT_CONFIG_GLOBAL: `"/dev/null" or a file the test made`,
  GIT_CONFIG_NOSYSTEM: `"1"`,
  GIT_CONFIG_SYSTEM: `"/dev/null" or a file the test made`,
}

type Fn = FunctionNode | ArrowFunctionExpression
type Value = Expression | Fn
type Setting = { readonly node: Expression } | { readonly text: string } | "inherited"
type EnvMap = ReadonlyMap<string, Setting>
type Envs = ReadonlyArray<EnvMap> | undefined
type Verdict = "sandbox" | "developer" | "unshown"
type NodeModule = "fs" | "path" | "os"

interface Site {
  readonly node: CallExpression | TaggedTemplateExpression
  readonly ancestors: ReadonlyArray<Node>
}

interface Link {
  readonly site: Site
  readonly fn: Fn | undefined
}

type Chain = ReadonlyArray<Link>

interface EnvSet {
  readonly key: string
  readonly value: Expression | undefined
  readonly at: number
  readonly holder: Node | undefined
  readonly helper: Fn | undefined
  readonly after: number
  readonly deferred: boolean
  readonly hook?: Fn
  readonly each?: true
}

interface CallSite extends Site {
  readonly node: CallExpression
}

interface Facts {
  readonly source: string
  readonly spawns: Map<string, string>
  readonly namespaces: Set<string>
  readonly bunSpawns: Map<string, string>
  readonly bunNames: Set<string>
  readonly named: Map<string, { readonly module: NodeModule; readonly imported: string }>
  readonly modules: Map<string, NodeModule>
  readonly bindings: Map<string, Value[]>
  readonly returned: Map<object, Expression[]>
  readonly params: Map<string, Array<{ readonly fn: Fn; readonly index: number }>>
  readonly fallbacks: Map<string, Expression[]>
  readonly fnNames: Map<object, string>
  readonly callsByName: Map<string, CallSite[]>
  readonly properties: Map<string, Expression[]>
  readonly envSets: EnvSet[]
  readonly shellEnvs: Map<object, Expression>
  readonly sites: Site[]
  readonly strings: Array<{ readonly value: string; readonly start: number }>
}

interface Found {
  readonly assigned: ReadonlyMap<string, string>
  readonly names: string | undefined
}

interface GitStart extends Found {
  readonly env: Expression | undefined
  readonly unshown: boolean
}

interface Options {
  readonly env: Expression | undefined
  readonly unshown: boolean
  readonly shell: boolean
}

const plain = (argument: Argument | undefined): Expression | undefined =>
  argument === undefined || argument.type === "SpreadElement" ? undefined : argument

const isNotFunction = (value: Value): value is Expression => !isFunction(value)

const isFunction = (value: Node): value is Fn =>
  value.type === "FunctionDeclaration" ||
  value.type === "FunctionExpression" ||
  value.type === "ArrowFunctionExpression"

const isNode = (value: unknown): value is Node =>
  typeof value === "object" &&
  value !== null &&
  "type" in value &&
  typeof value.type === "string" &&
  "start" in value

function walk(
  node: Node,
  enter: (node: Node, ancestors: ReadonlyArray<Node>) => void,
  ancestors: Node[] = [],
): void {
  enter(node, ancestors)
  ancestors.push(node)
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent") continue
    if (Array.isArray(value)) for (const one of value) if (isNode(one)) walk(one, enter, ancestors)
    if (isNode(value)) walk(value, enter, ancestors)
  }
  ancestors.pop()
}

function contains(node: Node, test: (node: Node) => boolean): boolean {
  let found = false
  walk(node, (one) => {
    found = found || test(one)
  })
  return found
}

function unwrap(node: Expression): Expression {
  return node.type === "ParenthesizedExpression" ||
    node.type === "TSAsExpression" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "TSNonNullExpression" ||
    node.type === "TSTypeAssertion" ||
    node.type === "ChainExpression"
    ? unwrap(node.expression)
    : node
}

function stringOf(node: Expression | null | undefined): string | undefined {
  if (node === null || node === undefined) return undefined
  if (node.type === "Literal") return typeof node.value === "string" ? node.value : undefined
  if (node.type === "TemplateLiteral" && node.expressions.length === 0)
    return node.quasis[0]?.value.cooked ?? undefined
  return undefined
}

function keyName(property: ObjectProperty): string | undefined {
  const { key } = property
  if (key.type === "PrivateIdentifier") return undefined
  if (!property.computed && key.type === "Identifier") return key.name
  return stringOf(key)
}

function isEnvObject(node: Node): boolean {
  if (node.type !== "MemberExpression" || node.computed || node.property.type !== "Identifier")
    return false
  if (node.property.name !== "env") return false
  const { object } = node
  return (
    (object.type === "Identifier" && (object.name === "process" || object.name === "Bun")) ||
    (object.type === "MetaProperty" && object.meta.name === "import")
  )
}

function envKey(target: Node): string | undefined {
  if (target.type !== "MemberExpression" || !isEnvObject(unwrap(target.object))) return undefined
  if (target.computed) return stringOf(target.property)
  return target.property.type === "Identifier" ? target.property.name : undefined
}

const isUndefined = (node: Expression | undefined): boolean => {
  const value = node === undefined ? undefined : unwrap(node)
  return (
    value === undefined ||
    (value.type === "Identifier" && value.name === "undefined") ||
    (value.type === "Literal" && value.value === null) ||
    (value.type === "UnaryExpression" && value.operator === "void")
  )
}

function calleeName(callee: Expression): string | undefined {
  const value = unwrap(callee)
  if (value.type === "Identifier") return value.name
  if (value.type !== "MemberExpression") return undefined
  if (!value.computed) return value.property.type === "Identifier" ? value.property.name : undefined
  return stringOf(value.property)
}

const calleeText = (call: CallExpression, source: string): string =>
  source.slice(call.callee.start, call.callee.end).split("(")[0] ?? ""

const isDescribe = (call: CallExpression, source: string): boolean =>
  DESCRIBE_CALL.test(calleeText(call, source))

const isHook = (call: CallExpression, source: string): boolean =>
  HOOK_CALL.test(calleeText(call, source))

function moduleOf(source: string): "child" | "bun" | undefined {
  if (CHILD_PROCESS.test(source)) return "child"
  return BUN_MODULE.test(source) ? "bun" : undefined
}

function nodeModuleOf(source: string): NodeModule | undefined {
  if (FS_MODULE.test(source)) return "fs"
  if (PATH_MODULE.test(source)) return "path"
  return OS_MODULE.test(source) ? "os" : undefined
}

function loadedSpecifier(node: Expression): string | undefined {
  const value = unwrap(node)
  if (value.type === "AwaitExpression") return loadedSpecifier(value.argument)
  if (value.type === "ImportExpression") return stringOf(value.source)
  if (
    value.type === "CallExpression" &&
    value.callee.type === "Identifier" &&
    value.callee.name === "require"
  )
    return stringOf(plain(value.arguments[0]))
  return undefined
}

function loadedModule(node: Expression): "child" | "bun" | undefined {
  const spec = loadedSpecifier(node)
  return spec === undefined ? undefined : moduleOf(spec)
}

function loadedNodeModule(node: Expression): NodeModule | undefined {
  const spec = loadedSpecifier(node)
  return spec === undefined ? undefined : nodeModuleOf(spec)
}

interface Placement {
  readonly holder: Node | undefined
  readonly helper: Fn | undefined
  readonly after: number
  readonly deferred: boolean
  readonly hook?: Fn
  readonly each?: true
}

function hookPlacement(
  ancestors: ReadonlyArray<Node>,
  hookAt: number,
  source: string,
  end: number,
  callback: Fn,
): Placement | undefined {
  const statement = ancestors[hookAt - 1]
  const block = ancestors[hookAt - 2]
  const hook = ancestors[hookAt]
  const each =
    hook?.type === "CallExpression" && EACH_HOOK_CALL.test(calleeText(hook, source))
      ? ({ each: true } as const)
      : {}
  const own = { after: end, deferred: true, hook: callback, ...each }
  if (statement?.type !== "ExpressionStatement") return undefined
  if (block?.type === "Program") return { holder: block, helper: undefined, ...own }
  if (block?.type !== "BlockStatement") return undefined
  const fn = ancestors[hookAt - 3]
  const call = ancestors[hookAt - 4]
  if (fn === undefined || !isFunction(fn)) return undefined
  if (call?.type === "CallExpression" && isDescribe(call, source))
    return { holder: fn, helper: undefined, ...own }
  return { holder: undefined, helper: fn, ...own }
}

function placementOf(
  node: Node,
  ancestors: ReadonlyArray<Node>,
  source: string,
): Placement | undefined {
  let last = ancestors.length - 1
  while (ancestors[last]?.type === "ParenthesizedExpression") last -= 1
  const parent = ancestors[last]
  const functionPlacement = (fnAt: number, end: number): Placement | undefined => {
    const fn = ancestors[fnAt]
    const call = ancestors[fnAt - 1]
    if (fn === undefined || call?.type !== "CallExpression")
      return { holder: fn ?? node, helper: undefined, after: end, deferred: false }
    if (isHook(call, source) && isFunction(fn))
      return hookPlacement(ancestors, fnAt - 1, source, end, fn)
    return { holder: fn, helper: undefined, after: end, deferred: isDescribe(call, source) }
  }
  if (parent?.type === "ArrowFunctionExpression" && parent.expression)
    return functionPlacement(last, node.end)
  if (parent?.type !== "ExpressionStatement") return undefined
  const holder = ancestors[last - 1]
  if (holder?.type === "Program")
    return { holder, helper: undefined, after: parent.end, deferred: true }
  const fn = ancestors[last - 2]
  if (holder?.type !== "BlockStatement" || fn === undefined || !isFunction(fn)) return undefined
  return functionPlacement(last - 2, parent.end)
}

function factsOf(file: string, source: string): Facts {
  const facts: Facts = {
    source,
    spawns: new Map(),
    namespaces: new Set(),
    bunSpawns: new Map(),
    bunNames: new Set(["Bun"]),
    named: new Map(),
    modules: new Map(),
    bindings: new Map(),
    returned: new Map(),
    params: new Map(),
    fallbacks: new Map(),
    fnNames: new Map(),
    callsByName: new Map(),
    properties: new Map(),
    envSets: [],
    shellEnvs: new Map(),
    sites: [],
    strings: [],
  }
  const bind = (name: string, value: Value) => {
    facts.bindings.set(name, [...(facts.bindings.get(name) ?? []), value])
  }
  const named = (fn: Value, name: string) => {
    if (isFunction(fn) && !facts.fnNames.has(fn)) facts.fnNames.set(fn, name)
  }
  const register = (module: "child" | "bun", local: string, imported: string) => {
    if (module === "child") facts.spawns.set(local, imported)
    else facts.bunSpawns.set(local, imported)
  }
  const registerNamespace = (module: "child" | "bun", local: string) => {
    if (module === "child") facts.namespaces.add(local)
    else facts.bunNames.add(local)
  }
  const recordSet = (
    key: string,
    value: Expression | undefined,
    node: Node,
    ancestors: ReadonlyArray<Node>,
  ) => {
    const placement = placementOf(node, ancestors, source)
    if (placement !== undefined) facts.envSets.push({ key, value, at: node.start, ...placement })
  }
  const program = parseSync(file, source).program
  walk(program, (node, ancestors) => {
    if (node.type === "ImportDeclaration") {
      const module = moduleOf(node.source.value)
      const nodeModule = nodeModuleOf(node.source.value)
      for (const specifier of node.specifiers) {
        const imported =
          specifier.type !== "ImportSpecifier"
            ? undefined
            : specifier.imported.type === "Identifier"
              ? specifier.imported.name
              : String(specifier.imported.value)
        if (nodeModule !== undefined) {
          if (imported === undefined) facts.modules.set(specifier.local.name, nodeModule)
          else facts.named.set(specifier.local.name, { module: nodeModule, imported })
        }
        if (module === undefined) continue
        if (imported === undefined) registerNamespace(module, specifier.local.name)
        else register(module, specifier.local.name, imported)
      }
    } else if (node.type === "VariableDeclarator" && node.init !== null) {
      const module = loadedModule(node.init)
      const init = unwrap(node.init)
      const nodeModule =
        loadedNodeModule(node.init) ??
        (init.type === "Identifier" ? facts.modules.get(init.name) : undefined)
      if (nodeModule !== undefined && node.id.type === "Identifier")
        facts.modules.set(node.id.name, nodeModule)
      if (nodeModule !== undefined && node.id.type === "ObjectPattern")
        for (const property of node.id.properties) {
          if (property.type !== "Property") continue
          const local =
            property.value.type === "AssignmentPattern" ? property.value.left : property.value
          if (local.type === "Identifier" && property.key.type === "Identifier")
            facts.named.set(local.name, { module: nodeModule, imported: property.key.name })
        }
      if (node.id.type === "Identifier") {
        if (module !== undefined) registerNamespace(module, node.id.name)
        bind(node.id.name, node.init)
        named(init, node.id.name)
      } else if (node.id.type === "ObjectPattern") {
        const from =
          module ??
          (init.type === "Identifier" && facts.bunNames.has(init.name) ? "bun" : undefined)
        for (const property of node.id.properties) {
          if (from === undefined || property.type !== "Property") continue
          const local =
            property.value.type === "AssignmentPattern" ? property.value.left : property.value
          const key = property.key
          if (local.type === "Identifier" && key.type === "Identifier")
            register(from, local.name, key.name)
        }
      }
    } else if (node.type === "AssignmentExpression") {
      if (node.left.type === "Identifier") bind(node.left.name, node.right)
      if (
        node.left.type === "MemberExpression" &&
        !node.left.computed &&
        node.left.property.type === "Identifier"
      )
        facts.properties.set(node.left.property.name, [
          ...(facts.properties.get(node.left.property.name) ?? []),
          node.right,
        ])
      const key = envKey(node.left)
      if (key !== undefined && node.operator === "=")
        recordSet(key, isUndefined(node.right) ? undefined : node.right, node, ancestors)
    } else if (node.type === "UnaryExpression" && node.operator === "delete") {
      const key = envKey(unwrap(node.argument))
      if (key !== undefined) recordSet(key, undefined, node, ancestors)
    } else if (isFunction(node)) {
      if (node.type === "FunctionDeclaration" && node.id !== null) {
        bind(node.id.name, node)
        named(node, node.id.name)
      }
      node.params.forEach((param, index) => {
        const target = param.type === "AssignmentPattern" ? param.left : param
        if (target.type !== "Identifier") return
        const list = facts.params.get(target.name) ?? []
        facts.params.set(target.name, [...list, { fn: node, index }])
        if (param.type === "AssignmentPattern")
          facts.fallbacks.set(target.name, [
            ...(facts.fallbacks.get(target.name) ?? []),
            param.right,
          ])
      })
    } else if (node.type === "Property" && ancestors.at(-1)?.type === "ObjectExpression") {
      const parent = ancestors.at(-1)
      const property =
        parent?.type === "ObjectExpression"
          ? parent.properties.find((one) => one === node)
          : undefined
      const key = property?.type === "Property" ? keyName(property) : undefined
      if (property?.type !== "Property" || key === undefined) return
      if (isFunction(property.value)) named(property.value, `.${key}`)
      else facts.properties.set(key, [...(facts.properties.get(key) ?? []), property.value])
    } else if (node.type === "ReturnStatement") {
      const fn = [...ancestors].reverse().find(isFunction)
      if (fn !== undefined && node.argument !== null)
        facts.returned.set(fn, [...(facts.returned.get(fn) ?? []), node.argument])
    } else if (node.type === "TaggedTemplateExpression") {
      facts.sites.push({ node, ancestors: [...ancestors] })
    } else if (node.type === "CallExpression") {
      const site = { node, ancestors: [...ancestors] }
      facts.sites.push(site)
      const name = calleeName(node.callee)
      const callee = unwrap(node.callee)
      const called = callee.type === "MemberExpression" ? `.${name}` : name
      if (name !== undefined && called !== undefined)
        facts.callsByName.set(called, [...(facts.callsByName.get(called) ?? []), site])
      const key = stringOf(plain(node.arguments[0]))
      const value = plain(node.arguments[1])
      if (
        key !== undefined &&
        node.arguments.length >= 2 &&
        SETS_ENV.test(calleeText(node, source))
      )
        recordSet(key, isUndefined(value) ? undefined : value, node, ancestors)
      const target = plain(node.arguments[0])
      const assigned = plain(node.arguments[1])
      if (
        calleeText(node, source) === "Object.assign" &&
        target !== undefined &&
        isEnvObject(unwrap(target)) &&
        assigned?.type === "ObjectExpression"
      )
        for (const property of assigned.properties)
          if (property.type === "Property" && keyName(property) !== undefined)
            recordSet(
              keyName(property) ?? "",
              isUndefined(property.value) ? undefined : property.value,
              node,
              ancestors,
            )
      if (
        callee.type === "MemberExpression" &&
        !callee.computed &&
        callee.property.type === "Identifier" &&
        callee.property.name === "env"
      ) {
        let chain: Expression = unwrap(callee.object)
        while (chain.type === "CallExpression" && memberOf(chain.callee) !== undefined)
          chain = memberOf(chain.callee)?.object ?? chain
        const arg = plain(node.arguments[0])
        if (chain.type === "TaggedTemplateExpression" && arg !== undefined)
          facts.shellEnvs.set(chain, arg)
      }
    } else if (node.type === "Literal" && typeof node.value === "string") {
      facts.strings.push({ value: node.value, start: node.start })
    } else if (node.type === "TemplateLiteral") {
      const text = node.quasis.map((quasi) => quasi.value.cooked ?? "").join(HOLE)
      facts.strings.push({ value: text, start: node.start })
    }
  })
  return facts
}

function wordsOf(
  array: ArrayExpression,
  facts: Facts,
  seen: ReadonlySet<object> = new Set(),
): Array<Expression | undefined> {
  return array.elements.flatMap((element): Array<Expression | undefined> => {
    if (element === null) return [undefined]
    if (element.type !== "SpreadElement") return [element]
    const spread = unwrap(element.argument)
    const bound =
      spread.type === "Identifier" ? (facts.bindings.get(spread.name) ?? []).map(unwrap) : [spread]
    const only = bound.length === 1 ? bound[0] : undefined
    return only?.type === "ArrayExpression" && !seen.has(only)
      ? wordsOf(only, facts, new Set(seen).add(only))
      : [undefined]
  })
}

function textOf(node: Expression | null | undefined, facts: Facts, depth = 0): string | undefined {
  if (node === null || node === undefined) return undefined
  const direct = stringOf(unwrap(node))
  if (direct !== undefined || node.type !== "Identifier" || depth > 3) return direct
  const values = facts.bindings.get(node.name)
  const only = values?.length === 1 ? values[0] : undefined
  return only === undefined || isFunction(only) ? undefined : textOf(only, facts, depth + 1)
}

function objectOf(node: Expression | undefined, facts: Facts): ObjectExpression | undefined {
  if (node === undefined) return undefined
  const value = unwrap(node)
  if (value.type === "ObjectExpression") return value
  if (value.type !== "Identifier") return undefined
  const values = facts.bindings.get(value.name)
  const only = values?.length === 1 ? values[0] : undefined
  return only?.type === "ObjectExpression" ? only : undefined
}

function valuesOf(name: string, facts: Facts): Expression[] {
  const bound = (facts.bindings.get(name) ?? []).filter(isNotFunction)
  const fed = (facts.params.get(name) ?? []).flatMap(({ fn, index }) => {
    const fnName = facts.fnNames.get(fn)
    const calls = fnName === undefined ? [] : (facts.callsByName.get(fnName) ?? [])
    return calls.flatMap(({ node: call }) => {
      const arg = call.arguments[index]
      const spread = call.arguments.slice(0, index + 1).some((one) => one.type === "SpreadElement")
      return arg === undefined || spread ? [] : [plain(arg) ?? []].flat()
    })
  })
  return [...bound, ...fed, ...(facts.fallbacks.get(name) ?? [])]
}

function templateText(node: TemplateLiteral, facts: Facts): string {
  return node.quasis
    .map((quasi, at) => {
      const expression = node.expressions[at]
      const filled = expression === undefined ? "" : (textOf(expression, facts) ?? HOLE)
      return `${quasi.value.cooked ?? ""}${filled}`
    })
    .join("")
}

function lineText(node: Expression, facts: Facts): string | undefined {
  const value = unwrap(node)
  if (value.type === "TemplateLiteral") return templateText(value, facts)
  return textOf(value, facts)
}

const unquote = (word: string): string => word.replace(/^["']|["']$/gu, "")

function commandAt(words: ReadonlyArray<string>): number | undefined {
  let at = 0
  while (at < words.length) {
    const word = words[at] ?? ""
    if (SHELL_PREFIX.has(word) || SHELL_WRAPPER.has(word) || ENV_ASSIGNMENT.test(word)) at += 1
    else if (ENV_COMMAND.test(word)) {
      at += 1
      while (ENV_OPTION.test(words[at] ?? "") || ENV_ASSIGNMENT.test(words[at] ?? "")) at += 1
    } else if (word === "command") {
      if (/^-[vV]/u.test(words[at + 1] ?? "")) return undefined
      at += 1
    } else return SHELL_LOOKUP.has(word) || word === "export" ? undefined : at
  }
  return undefined
}

function shellStart(text: string, leading = false): Found | undefined {
  for (const segment of text.split(SEPARATORS).slice(0, leading ? 1 : undefined)) {
    const words = segment.trim().split(WORD_SPLIT).filter(Boolean)
    const at = commandAt(words)
    const command = at === undefined ? undefined : unquote(words[at] ?? "")
    if (at === undefined || command === undefined || !GIT_COMMAND.test(command)) continue
    const assigned = new Map<string, string>()
    for (const [, key, value] of text.matchAll(SHELL_ASSIGNMENT))
      if (key !== undefined && SANDBOX_KEYS.includes(key)) assigned.set(key, unquote(value ?? ""))
    const names = words.slice(at).find((word) => NAMES_CONFIG.test(unquote(word)))
    return { assigned, names }
  }
  return undefined
}

function hasLookup(node: Node): boolean {
  return contains(node, (one) => {
    if (one.type === "Literal") return typeof one.value === "string" && LOOKUP.test(one.value)
    if (one.type === "TemplateElement") return LOOKUP.test(one.value.cooked ?? "")
    return false
  })
}

function gitCommand(
  node: Expression | null | undefined,
  facts: Facts,
  seen: Set<object> = new Set(),
): boolean {
  if (node === null || node === undefined || seen.size > 200) return false
  const value = unwrap(node)
  if (seen.has(value)) return false
  const next = seen.add(value)
  const text = stringOf(value)
  if (text !== undefined) return GIT_COMMAND.test(text)
  if (value.type === "Identifier")
    return valuesOf(value.name, facts).some((one) => gitCommand(one, facts, next))
  if (value.type === "AwaitExpression") return gitCommand(value.argument, facts, next)
  if (value.type === "LogicalExpression")
    return gitCommand(value.left, facts, next) || gitCommand(value.right, facts, next)
  if (value.type === "ConditionalExpression")
    return gitCommand(value.consequent, facts, next) || gitCommand(value.alternate, facts, next)
  if (value.type === "MemberExpression") {
    const index = value.computed ? unwrap(value.property) : undefined
    if (index?.type === "Literal" && index.value === 0)
      return gitFirst(value.object, facts, next) !== undefined
    return hasLookup(value)
  }
  if (value.type === "CallExpression") {
    const name = calleeName(value.callee)
    if (
      (name !== undefined && LOOKUP_CALL.test(name)) ||
      LOOKUP_NAME.test(calleeText(value, facts.source))
    )
      return gitCommand(plain(value.arguments[0]), facts, next)
    return hasLookup(value)
  }
  return false
}

function argvGit(
  words: ReadonlyArray<Expression | undefined>,
  facts: Facts,
  seen: Set<object>,
): Found | undefined {
  const [first, ...rest] = words
  if (first === undefined) return undefined
  const head = textOf(first, facts)
  if (head !== undefined && ENV_COMMAND.test(head)) {
    const assigned = new Map<string, string>()
    for (const word of rest) {
      if (word === undefined) return undefined
      const text = lineText(word, facts)
      if (text === undefined)
        return gitCommand(word, facts, seen) ? { assigned, names: undefined } : undefined
      const match = ENV_ASSIGNMENT.exec(text)
      if (match?.[1] !== undefined) assigned.set(match[1], text.slice(match[0].length))
      else if (!ENV_OPTION.test(text))
        return GIT_COMMAND.test(text) ? { assigned, names: undefined } : undefined
    }
    return undefined
  }
  if (head !== undefined && SHELL_COMMAND.test(head)) {
    const flag = rest.findIndex((word) => SHELL_FLAG.test(textOf(word, facts) ?? ""))
    const script = flag === -1 ? undefined : rest[flag + 1]
    return script === undefined ? undefined : gitFirst(script, facts, seen)
  }
  return gitCommand(first, facts, seen) ? { assigned: new Map(), names: undefined } : undefined
}

function gitFirst(
  node: Expression | null | undefined,
  facts: Facts,
  seen: Set<object> = new Set(),
): Found | undefined {
  if (node === null || node === undefined || seen.size > 200) return undefined
  const value = unwrap(node)
  if (seen.has(value)) return undefined
  const next = seen.add(value)
  if (value.type === "ArrayExpression") return argvGit(wordsOf(value, facts), facts, next)
  if (value.type === "Identifier") {
    for (const one of valuesOf(value.name, facts)) {
      const found = gitFirst(one, facts, next)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (value.type === "AwaitExpression") return gitFirst(value.argument, facts, next)
  const line = lineText(value, facts)
  return line === undefined ? undefined : shellStart(line)
}

function memberOf(node: Expression): { object: Expression; name: string } | undefined {
  const value = unwrap(node)
  if (value.type !== "MemberExpression") return undefined
  const name = calleeName(value)
  return name === undefined ? undefined : { object: unwrap(value.object), name }
}

function isBunShell(tag: Expression, facts: Facts): boolean {
  const value = unwrap(tag)
  if (value.type === "Identifier")
    return value.name === "$" || facts.bunSpawns.get(value.name) === "$"
  const member = memberOf(value)
  return (
    member !== undefined &&
    member.name === "$" &&
    member.object.type === "Identifier" &&
    facts.bunNames.has(member.object.name)
  )
}

type Api = "argv" | "line" | "bun"

function apiOf(
  callee: Expression,
  facts: Facts,
  seen: ReadonlySet<object> = new Set(),
): Api | undefined {
  const value = unwrap(callee)
  if (seen.has(value)) return undefined
  const next = new Set(seen).add(value)
  const fromNode = (name: string): Api | undefined =>
    NODE_ARGV.has(name) ? "argv" : NODE_LINE.has(name) ? "line" : undefined
  if (value.type === "Identifier") {
    const node = facts.spawns.get(value.name)
    if (node !== undefined) return fromNode(node)
    const bun = facts.bunSpawns.get(value.name)
    if (bun !== undefined) return BUN_ARGV.has(bun) ? "bun" : undefined
    const promisified = (facts.bindings.get(value.name) ?? [])
      .filter(isNotFunction)
      .flatMap((init) => {
        const call = unwrap(init)
        return call.type === "CallExpression" && calleeName(call.callee) === "promisify"
          ? [plain(call.arguments[0])]
          : []
      })
    const wrapped = promisified[0]
    if (wrapped !== undefined) return apiOf(wrapped, facts, next)
    for (const init of (facts.bindings.get(value.name) ?? []).filter(isNotFunction)) {
      const target = unwrap(init)
      const api =
        target.type === "Identifier" || target.type === "MemberExpression"
          ? apiOf(target, facts, next)
          : undefined
      if (api !== undefined) return api
    }
    return undefined
  }
  const member = memberOf(value)
  if (member === undefined) return undefined
  const { object, name } = member
  if (object.type === "Identifier" && facts.namespaces.has(object.name)) return fromNode(name)
  if (loadedModule(object) === "child") return fromNode(name)
  const bunObject =
    (object.type === "Identifier" && facts.bunNames.has(object.name)) ||
    memberOf(object)?.name === "Bun" ||
    loadedModule(object) === "bun"
  if (bunObject) return BUN_ARGV.has(name) ? "bun" : undefined
  return name === "spawn" || name === "spawnSync" ? "argv" : undefined
}

function optionsOf(candidates: ReadonlyArray<Expression>, facts: Facts): Options {
  let env: Expression | undefined
  let unshown = false
  let shell = false
  const read = (object: ObjectExpression, depth: number) => {
    for (const property of object.properties) {
      if (property.type === "SpreadElement") {
        const spread = objectOf(property.argument, facts)
        if (spread !== undefined && depth < 4) read(spread, depth + 1)
        else unshown = true
      } else {
        const key = keyName(property)
        if (key === "env" && env === undefined) env = property.value
        if (key === "shell") {
          const flag = unwrap(property.value)
          shell = !(flag.type === "Literal" && (flag.value === false || flag.value === null))
        }
      }
    }
  }
  for (const candidate of candidates) {
    const value = unwrap(candidate)
    if (isUndefined(value) || isFunction(value) || value.type === "ArrayExpression") continue
    const object = objectOf(value, facts)
    if (object !== undefined) read(object, 0)
    else if (
      value.type === "Identifier" &&
      valuesOf(value.name, facts).some((one) => unwrap(one).type === "ArrayExpression")
    )
      continue
    else unshown = true
  }
  return { env, unshown: unshown && env === undefined, shell }
}

function startOf(site: Site, facts: Facts): GitStart | undefined {
  const { node } = site
  if (node.type === "TaggedTemplateExpression") {
    if (!isBunShell(node.tag, facts)) return undefined
    const found = shellStart(templateText(node.quasi, facts))
    return found === undefined
      ? undefined
      : { ...found, env: facts.shellEnvs.get(node), unshown: false }
  }
  const api = apiOf(node.callee, facts)
  if (api === undefined) return undefined
  const args = node.arguments.map(plain)
  const first = args[0]
  if (api === "line") {
    const found = gitFirst(first, facts)
    const options = optionsOf(
      args.slice(1, 2).flatMap((one) => (one === undefined ? [] : [one])),
      facts,
    )
    return found === undefined ? undefined : { ...found, ...options }
  }
  if (api === "bun") {
    const object = first === undefined ? undefined : objectOf(first, facts)
    const cmd = object?.properties.find(
      (property): property is ObjectProperty =>
        property.type === "Property" && keyName(property) === "cmd",
    )?.value
    const found = gitFirst(object === undefined ? first : cmd, facts)
    const candidates = [object === undefined ? undefined : first, args[1]].flatMap((one) =>
      one === undefined ? [] : [one],
    )
    return found === undefined ? undefined : { ...found, ...optionsOf(candidates, facts) }
  }
  const rest = args.slice(1).flatMap((one) => (one === undefined ? [] : [one]))
  const options = optionsOf(args.length > 2 ? rest.slice(1) : rest, facts)
  const array = args[1] === undefined ? undefined : unwrap(args[1])
  const words = [first, ...(array?.type === "ArrayExpression" ? wordsOf(array, facts) : [])]
  const found = options.shell ? gitFirst(first, facts) : argvGit(words, facts, new Set())
  return found === undefined ? undefined : { ...found, ...options }
}

function processEnvOf(chain: Chain, facts: Facts): EnvMap {
  const env = new Map<string, Setting>(SANDBOX_KEYS.map((key) => [key, "inherited"]))
  const sets = facts.envSets
    .filter((set) => SANDBOX_KEYS.includes(set.key))
    .sort((a, b) => a.at - b.at)
  for (const link of [...chain].reverse())
    for (const set of sets) {
      if (!applies(set, link, facts)) continue
      if (set.value === undefined) env.set(set.key, "inherited")
      else env.set(set.key, { node: set.value })
    }
  return env
}

interface Holder {
  readonly node: Node
  readonly at: number
}

function holdersOf(set: EnvSet, facts: Facts): Holder[] {
  if (set.holder !== undefined) return [{ node: set.holder, at: set.at }]
  const name = set.helper === undefined ? undefined : facts.fnNames.get(set.helper)
  const calls = name === undefined ? [] : (facts.callsByName.get(name) ?? [])
  return calls.flatMap(({ node, ancestors }): Holder[] => {
    const [fn, call] = [ancestors.at(-3), ancestors.at(-4)]
    if (ancestors.at(-1)?.type !== "ExpressionStatement") return []
    const block = ancestors.at(-2)
    if (block?.type === "Program") return [{ node: block, at: node.start }]
    return block?.type === "BlockStatement" &&
      fn !== undefined &&
      call?.type === "CallExpression" &&
      isDescribe(call, facts.source)
      ? [{ node: fn, at: node.start }]
      : []
  })
}

function innermostHook(ancestors: ReadonlyArray<Node>, source: string): number {
  for (let at = ancestors.length - 1; at >= 0; at -= 1) {
    const node = ancestors[at]
    if (node?.type === "CallExpression" && HOOK_CALL.test(calleeText(node, source))) return at
  }
  return -1
}

function applies(set: EnvSet, link: Link, facts: Facts): boolean {
  const { ancestors } = link.site
  const inAllHook = ancestors.some(
    (node) => node.type === "CallExpression" && ALL_HOOK_CALL.test(calleeText(node, facts.source)),
  )
  if (set.each === true && inAllHook) return false
  const reach = link.fn === undefined ? 0 : ancestors.indexOf(link.fn)
  return holdersOf(set, facts).some((holder) => {
    const below = ancestors.indexOf(holder.node)
    if (below === -1 || below < reach) return false
    const nested = ancestors.slice(below + 1).some(isFunction)
    if (set.hook === undefined) return link.site.node.start >= set.after || (set.deferred && nested)
    if (ancestors.includes(set.hook)) return link.site.node.start >= set.after
    if (!nested) return false
    const hookAt = innermostHook(ancestors, facts.source)
    const hook = ancestors[hookAt]
    if (hook?.type !== "CallExpression") return true
    const sameKind = EACH_HOOK_CALL.test(calleeText(hook, facts.source)) === (set.each === true)
    const block = ancestors[hookAt - 2]
    const scope =
      block?.type === "Program"
        ? block
        : block?.type === "BlockStatement"
          ? ancestors[hookAt - 3]
          : undefined
    return !(sameKind && scope === holder.node && holder.at >= hook.start)
  })
}

function overlay(bases: ReadonlyArray<EnvMap>, more: ReadonlyArray<EnvMap>): EnvMap[] {
  return bases.flatMap((base) => more.map((extra) => new Map([...base, ...extra])))
}

function envsOf(
  node: Expression,
  facts: Facts,
  chain: Chain,
  seen: ReadonlySet<object> = new Set(),
): Envs {
  const value = unwrap(node)
  if (seen.has(value)) return undefined
  const next = new Set(seen).add(value)
  const each = (nodes: ReadonlyArray<Expression>): Envs => {
    const found = nodes.map((one) => envsOf(one, facts, chain, next))
    return found.some((envs) => envs === undefined)
      ? undefined
      : found.flatMap((envs) => envs ?? [])
  }
  if (value.type === "ObjectExpression") {
    let envs: EnvMap[] = [new Map()]
    for (const property of value.properties) {
      if (property.type === "SpreadElement") {
        const spread = envsOf(property.argument, facts, chain, next)
        if (spread === undefined) return undefined
        envs = overlay(envs, spread)
      } else {
        const key = keyName(property)
        if (key !== undefined)
          envs = envs.map((env) => new Map(env).set(key, { node: property.value as Expression }))
      }
    }
    return envs
  }
  if (isEnvObject(value)) return [processEnvOf(chain, facts)]
  if (value.type === "Identifier") {
    const bound = facts.bindings.get(value.name) ?? []
    const values = bound.filter(isNotFunction)
    return bound.length === 0 || values.length < bound.length ? undefined : each(values)
  }
  if (value.type === "AwaitExpression") return envsOf(value.argument, facts, chain, next)
  if (value.type === "CallExpression") {
    if (calleeText(value, facts.source) === "Object.assign") {
      let envs: EnvMap[] = [new Map()]
      for (const argument of value.arguments) {
        const one = plain(argument)
        const more = one === undefined ? undefined : envsOf(one, facts, chain, next)
        if (more === undefined) return undefined
        envs = overlay(envs, more)
      }
      return envs
    }
    const bound =
      (value.callee.type === "Identifier" && facts.bindings.get(value.callee.name)) || []
    if (bound.length === 0)
      return contains(value, isEnvObject) ? [processEnvOf(chain, facts)] : undefined
    if (!bound.every(isFunction)) return undefined
    return each(
      bound.flatMap((fn) =>
        fn.type === "ArrowFunctionExpression" && fn.body.type !== "BlockStatement"
          ? [fn.body]
          : (facts.returned.get(fn) ?? []),
      ),
    )
  }
  if (value.type === "LogicalExpression") {
    const left = envsOf(value.left, facts, chain, next)
    const right = envsOf(value.right, facts, chain, next)
    return left === undefined ? right : right === undefined ? left : [...left, ...right]
  }
  if (value.type === "ConditionalExpression") return each([value.consequent, value.alternate])
  return undefined
}

const combine = (verdicts: ReadonlyArray<Verdict>): Verdict =>
  verdicts.includes("developer")
    ? "developer"
    : verdicts.includes("sandbox")
      ? "sandbox"
      : "unshown"

function textVerdict(text: string): Verdict {
  if (DEVELOPER_TEXT.test(text)) return "developer"
  return SANDBOX_TEXT.test(text) ? "sandbox" : "unshown"
}

function pathVerdict(
  node: Expression | null | undefined,
  facts: Facts,
  memo: Map<object, Verdict> = new Map(),
): Verdict {
  if (node === null || node === undefined) return "unshown"
  const value = unwrap(node)
  const known = memo.get(value)
  if (known !== undefined) return known
  memo.set(value, "unshown")
  const verdict = verdictOf(value, facts, memo)
  memo.set(value, verdict)
  return verdict
}

function isNodeModule(node: Expression, module: NodeModule, facts: Facts): boolean {
  const value = unwrap(node)
  if (value.type === "Identifier") {
    if (facts.modules.get(value.name) === module) return true
    const named = facts.named.get(value.name)
    return named?.module === module && SUB_MODULE.has(named.imported)
  }
  if (loadedNodeModule(value) === module) return true
  const member = memberOf(value)
  return (
    member !== undefined &&
    SUB_MODULE.has(member.name) &&
    isNodeModule(member.object, module, facts)
  )
}

function isNodeCall(callee: Expression, module: NodeModule, names: RegExp, facts: Facts): boolean {
  const value = unwrap(callee)
  if (value.type === "Identifier") {
    const named = facts.named.get(value.name)
    return named?.module === module && names.test(named.imported)
  }
  const member = memberOf(value)
  return (
    member !== undefined && names.test(member.name) && isNodeModule(member.object, module, facts)
  )
}

function isTestOutputPath(callee: Expression): boolean {
  const member = memberOf(callee)
  if (member?.name !== "outputPath") return false
  const { object } = member
  if (object.type === "Identifier") return object.name === "testInfo"
  const info = object.type === "CallExpression" ? memberOf(object.callee) : undefined
  return info?.name === "info" && info.object.type === "Identifier" && info.object.name === "test"
}

function isTempRoot(node: Expression | null | undefined, facts: Facts, depth = 0): boolean {
  if (node === null || node === undefined || depth > 3) return false
  const value = unwrap(node)
  if (value.type === "Identifier") {
    const values = valuesOf(value.name, facts)
    return values.length > 0 && values.every((one) => isTempRoot(one, facts, depth + 1))
  }
  if (value.type === "AwaitExpression") return isTempRoot(value.argument, facts, depth + 1)
  return value.type === "CallExpression" && isNodeCall(value.callee, "os", TMPDIR_CALL, facts)
}

function verdictOf(value: Expression, facts: Facts, memo: Map<object, Verdict>): Verdict {
  const of = (nodes: ReadonlyArray<Expression | null | undefined>): Verdict =>
    combine(nodes.map((one) => pathVerdict(one, facts, memo)))
  const text = stringOf(value)
  if (text !== undefined) return textVerdict(text)
  if (value.type === "Identifier") return of(valuesOf(value.name, facts))
  if (value.type === "AwaitExpression") return of([value.argument])
  if (value.type === "MemberExpression") {
    if (isEnvObject(value.object)) return "developer"
    if (!value.computed && value.property.type === "Identifier") {
      if (value.property.name === "devNull") return "sandbox"
      const held =
        value.object.type === "CallExpression"
          ? undefined
          : facts.properties.get(value.property.name)
      if (held !== undefined) return combine([of(held), of([value.object])])
    }
    return of([value.object])
  }
  if (value.type === "TemplateLiteral")
    return combine([
      ...value.quasis.map((quasi) => textVerdict(quasi.value.cooked ?? "")),
      of(value.expressions),
      value.expressions.some((one) => isTempRoot(one, facts)) &&
      value.quasis.some((quasi) => (quasi.value.cooked ?? "") !== "")
        ? "sandbox"
        : "unshown",
    ])
  if (value.type === "CallExpression") {
    const name = calleeName(value.callee)
    if (name !== undefined && /^(?:homedir|userInfo)$/u.test(name)) return "developer"
    const callee = unwrap(value.callee)
    const local = (
      callee.type === "Identifier" ? (facts.bindings.get(callee.name) ?? []) : []
    ).filter(isFunction)
    const returned = local.flatMap((fn) =>
      fn.type === "ArrowFunctionExpression" && fn.body.type !== "BlockStatement"
        ? [fn.body]
        : (facts.returned.get(fn) ?? []),
    )
    if (isNodeCall(callee, "os", TMPDIR_CALL, facts)) return "unshown"
    const makesTempFolder =
      isNodeCall(callee, "fs", TEMP_FOLDER_CALL, facts) || isTestOutputPath(callee)
    if (makesTempFolder && local.length === 0) return "sandbox"
    const given = value.arguments.map((argument) =>
      argument.type === "SpreadElement" ? argument.argument : argument,
    )
    const joined = name !== undefined && PATH_CALL.test(name)
    return combine([
      of([
        ...returned,
        callee.type === "MemberExpression" ? callee.object : undefined,
        ...(joined ? given : []),
      ]),
      isNodeCall(callee, "path", JOIN_CALL, facts) &&
      given.length > 1 &&
      given.some((one) => isTempRoot(one, facts))
        ? "sandbox"
        : "unshown",
    ])
  }
  if (value.type === "BinaryExpression" || value.type === "LogicalExpression")
    return combine([
      of([value.left.type === "PrivateIdentifier" ? undefined : value.left, value.right]),
      value.type === "BinaryExpression" &&
      value.operator === "+" &&
      (isTempRoot(value.left as Expression, facts) || isTempRoot(value.right, facts))
        ? "sandbox"
        : "unshown",
    ])
  if (value.type === "ConditionalExpression") return of([value.consequent, value.alternate])
  return "unshown"
}

function settingProblem(key: string, setting: Setting, facts: Facts): string | undefined {
  if (setting === "inherited") return undefined
  const shown =
    "node" in setting ? facts.source.slice(setting.node.start, setting.node.end) : setting.text
  const cut = shown.length > 60 ? `${shown.slice(0, 57)}...` : shown
  const flat = cut.replace(/\s+/gu, " ")
  let verdict: Verdict
  if (key === "GIT_CONFIG_NOSYSTEM") {
    const text = "node" in setting ? textOf(setting.node, facts) : setting.text
    verdict = text === "1" ? "sandbox" : "unshown"
  } else if ("node" in setting) verdict = pathVerdict(setting.node, facts)
  else verdict = textVerdict(setting.text)
  if (verdict === "sandbox") return undefined
  const expected = EXPECTED[key] ?? ""
  return verdict === "developer"
    ? `starts git with ${key} set to \`${flat}\`, which is the developer's own: set it to ${expected}`
    : `starts git with ${key} set to \`${flat}\`, which this file does not show to be ${expected}`
}

function sandboxProblem(start: GitStart, chain: Chain, facts: Facts): string | undefined {
  if (start.env === undefined && start.assigned.size === 0 && !start.unshown)
    return "starts git with no env: pass `env` with GIT_CONFIG_GLOBAL and GIT_CONFIG_NOSYSTEM set, as Bun.spawn gives a child the environment the process started with, not a test's sandbox"
  const envs =
    start.env === undefined ? [new Map<string, Setting>()] : envsOf(start.env, facts, chain)
  if (envs === undefined || (start.unshown && start.env === undefined))
    return "starts git with an env this file does not show: build it in the file, from an object that holds GIT_CONFIG_GLOBAL and GIT_CONFIG_NOSYSTEM, or from process.env after the file sets them"
  for (const own of envs) {
    const env = new Map(own)
    for (const [key, text] of start.assigned) env.set(key, { text })
    for (const key of SANDBOX_KEYS) {
      const setting = env.get(key)
      const problem = setting === undefined ? undefined : settingProblem(key, setting, facts)
      if (problem !== undefined) return problem
    }
    const set = (key: string) => {
      const setting = env.get(key)
      return setting !== undefined && setting !== "inherited"
    }
    const missing = REQUIRED.filter(({ keys }) => !keys.some(set))
    if (missing.length > 0)
      return `starts git with an env that sets no ${missing.map(({ need }) => need).join(" and no ")}, so the machine's git config can change what git prints`
  }
  return undefined
}

const lineAt = (source: string, offset: number): number =>
  source.slice(0, offset).split("\n").length

function namedAround(site: Site, facts: Facts): Fn | undefined {
  for (let at = site.ancestors.length - 1; at >= 0; at -= 1) {
    const node = site.ancestors[at]
    if (node === undefined || !isFunction(node)) continue
    if (facts.fnNames.has(node)) return node
    const parent = site.ancestors[at - 1]
    if (parent?.type === "CallExpression" && TEST_SCOPE_CALL.test(calleeText(parent, facts.source)))
      return undefined
  }
  return undefined
}

function chainsOf(site: Site, facts: Facts, inside: ReadonlyArray<Fn> = []): Chain[] {
  const fn = namedAround(site, facts)
  const name = fn === undefined ? undefined : facts.fnNames.get(fn)
  const calls =
    fn === undefined || name === undefined || inside.includes(fn)
      ? []
      : (facts.callsByName.get(name) ?? []).filter((call) => !call.ancestors.includes(fn))
  if (fn === undefined || calls.length === 0) return [[{ site, fn: undefined }]]
  return calls.flatMap((call) =>
    chainsOf(call, facts, [...inside, fn]).map((chain): Chain => [{ site, fn }, ...chain]),
  )
}

function gitFaultsIn(
  file: string,
  source: string,
  app: boolean,
  facts = factsOf(file, source),
): string[] {
  const faults = new Set<string>()
  const names = (word: string, offset: number) =>
    faults.add(
      `${file}:${lineAt(source, offset)}: names git's ${word.replace(/=.*$/u, "")} config: a test never reads or writes the developer's git config, so write the file GIT_CONFIG_GLOBAL names`,
    )
  for (const site of facts.sites) {
    const start = startOf(site, facts)
    if (start === undefined) continue
    if (start.names !== undefined) names(start.names, site.node.start)
    if (!app) continue
    const reached = new Map<string, number[]>()
    for (const chain of chainsOf(site, facts)) {
      const problem = sandboxProblem(start, chain, facts)
      const outer = chain.at(-1)?.site
      if (problem === undefined || outer === undefined) continue
      const lines = reached.get(problem) ?? []
      if (chain.length > 1) lines.push(lineAt(source, outer.node.start))
      reached.set(problem, lines)
    }
    for (const [problem, lines] of reached) {
      const calls = [...new Set(lines)]
      const via =
        calls.length === 0
          ? ""
          : ` (the helper that starts it is called at ${calls.length === 1 ? "line" : "lines"} ${calls.join(", ")})`
      faults.add(`${file}:${lineAt(source, site.node.start)}: ${problem}${via}`)
    }
  }
  for (const { value, start } of facts.strings) {
    const found = NAMES_CONFIG.test(value) ? { names: value } : shellStart(value, true)
    if (found?.names !== undefined) names(found.names, start)
  }
  return [...faults].sort()
}

function gitStartsIn(file: string, source: string, facts = factsOf(file, source)): number {
  return facts.sites.filter((site) => startOf(site, facts) !== undefined).length
}

describe("git a test starts", () => {
  const SANDBOXED = `{ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }`
  const NODE = `import fs from "node:fs"; import os from "node:os"; import path from "node:path"`
  const CP = `import { execFileSync } from "node:child_process"; ${NODE}`
  const MKDTEMP = `const home = fs.mkdtempSync(path.join(os.tmpdir(), "x-"))`
  const faults = (source: string, file = "packages/x/y.test.ts") => gitFaultsIn(file, source, true)
  const from = (env: string, before = "") =>
    `${CP}\n${before}\nexecFileSync("git", ["init"], { env: ${env} })`
  const inTest = (env: string, before = "") =>
    `${CP}\n${before}\nit("a", () => {\n  execFileSync("git", ["init"], { env: ${env} })\n})`
  const noEnv = [
    expect.stringMatching(/^packages\/x\/y\.test\.ts:\d: starts git with no env: pass `env`/u),
  ]
  const notShown = [expect.stringMatching(/starts git with an env this file does not show/u)]
  const problemLike = (what: RegExp) => [expect.stringMatching(what)]

  it("finds a start of git with no env, in each way a test starts a process", () => {
    const starts = [
      `${CP}\nexecFileSync("git", ["init"], { cwd: "/tmp" })`,
      `import { spawnSync as run } from "child_process"\nrun("git", ["init"])`,
      `import * as cp from "node:child_process"\ncp.execFile("git", ["init"], { cwd: "/tmp" }, () => {})`,
      `import cp from "node:child_process"\ncp.execSync("git init")`,
      "import { execSync } from 'node:child_process'\nexecSync(`git log ${ref}`)",
      `Bun.spawnSync(["git", "init"], { cwd: "/tmp" })`,
      `Bun.spawn(["/usr/bin/git", ...args])`,
      `${CP}\nconst GIT = "git"\nexecFileSync(GIT, ["init"])`,
      `Bun.spawnSync({ cmd: ["git", "init"], cwd: "/tmp" })`,
      `Bun.spawn({ cmd: ["git", ...args], stdout: "pipe" })`,
      `import { spawn } from "bun"\nspawn(["git", "init"])`,
      `Bun.$\`git init\``,
      `import { $ } from "bun"\n$\`git status\``,
      `Bun.$\`cd /tmp && git init\`.quiet()`,
      `${CP.replace("execFileSync", "execSync")}\nexecSync("cd x && git init")`,
      `${CP.replace("execFileSync", "exec")}\nexec("echo ok; git init", () => {})`,
      `${CP.replace("execFileSync", "execSync")}\nexecSync("true || (git init)")`,
      `${CP.replace("execFileSync", "execSync")}\nexecSync("env FOO=1 git init")`,
      `${CP}\nexecFileSync("sh", ["-c", "git init"])`,
      `${CP}\nexecFileSync("/bin/bash", ["-lc", "cd x && git init"])`,
      `${CP}\nexecFileSync("git init", { shell: true })`,
      `${CP}\nexecFileSync("git", ["init"], { shell: true })`,
      `const { execSync } = require("node:child_process")\nexecSync("git init")`,
      `const cp = require("child_process")\ncp.execSync("git init")`,
      `require("node:child_process").execSync("git init")`,
      `const { execSync } = await import("node:child_process")\nexecSync("git init")`,
      `const cp = await import("node:child_process")\ncp.spawnSync("git", ["init"])`,
      `;(await import("node:child_process")).execSync("git init")`,
      `import { promisify } from "node:util"\nimport { execFile } from "node:child_process"\nconst run = promisify(execFile)\nawait run("git", ["init"])`,
      `${CP.replace("execFileSync", "spawnSync")}\nconst REAL_GIT = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim()\nspawnSync(REAL_GIT, ["init"])`,
      `const found = Bun.which("git")\nBun.spawn([found!, "init"])`,
      `const run = async (command: ReadonlyArray<string>) => {\n  const found = Bun.which(command[0]!)\n  Bun.spawn([found, ...command.slice(1)], { cwd: "/tmp" })\n}\nconst args = ["git", "ls-remote"]\nawait run(args)`,
      `${CP.replace("execFileSync", "execSync")}\nconst run = (line: string) => execSync(line)\nrun("git init")`,
      `spawner.spawn("git", ["status"])`,
      `const run = Bun.spawnSync\nrun(["git", "init"])`,
      `const run = Bun.spawn\nconst again = run\nagain({ cmd: ["git", "init"] })`,
      `import * as child from "node:child_process"\nconst run = child.execFileSync\nrun("git", ["init"])`,
      `${CP}\nconst run = execFileSync\nrun("git", ["init"])`,
      `const GIT = ["git"]\nBun.spawnSync([...GIT, "init"])`,
      `const GIT = ["git"]\nconst RUN = [...GIT, "-C", "/tmp"]\nBun.spawn({ cmd: [...RUN, "init"] })`,
      `import which from "which"\n${CP}\nexecFileSync(which.sync("git"), ["init"])`,
      `import which from "which"\n${CP}\nexecFileSync(which.sync("git")!, ["init"], { cwd: "/tmp" })`,
    ]
    for (const source of starts) expect(faults(source), source).toEqual(noEnv)
    const wrapped = `const live = { spawn: (command: string, args: string[]) => inner.spawn(command, args) }\nlive.spawn("git", ["status"])`
    expect(faults(wrapped)).toEqual([...noEnv, ...noEnv])
  })

  it("finds no start in a call that does not run git", () => {
    const notStarts = [
      `${CP}\nexecFileSync("echo", ["git"])`,
      `${CP}\nexecFileSync(command, ["init"])`,
      `Bun.spawnSync(["gitk", "init"])\nBun.write("git", "x")`,
      `// execFileSync("git", ["init"])\nconst text = 'Bun.spawnSync(["git"])'`,
      `${CP}\nexecFileSync("sh", ["-c", "command -v git"])`,
      `${CP.replace("execFileSync", "execSync")}\nexecSync("which git")\nexecSync("echo git status")\nexecSync("gitk")`,
      `${CP.replace("execFileSync", "execSync")}\nexecSync("type -p git || true")\nexecSync("command -v git >/dev/null")`,
      `Bun.spawn(["echo", "git"])\nBun.spawnSync({ cmd: ["node", "git.js"] })`,
      `Bun.$\`gh pr list\`\nBun.$\`echo git\`\n$\`\${tool} status\``,
      `const run = (c: string[]) => Bun.spawn([Bun.which(c[0]!)!, ...c.slice(1)])\nrun(["node", "-e", "1"])`,
      `${CP.replace("execFileSync", "execSync")}\nconst run = (line: string) => execSync(line)\nrun("echo hi")`,
      `String.raw\`git init\`\ndb.exec("git is a tool")\nre.exec("git init")`,
      `const live = { spawn: (command: string, args: string[]) => inner.spawn(command, args) }\nlive.spawn("node", [])`,
      `spawner.spawn(command, args, options)`,
      `const run = Bun.spawnSync\nrun(["echo", "git"])`,
      `const GIT = ["echo"]\nBun.spawnSync([...GIT, "git"])`,
      `const GIT = [...given]\nBun.spawnSync([...GIT, "init"])`,
      `import which from "which"\n${CP}\nexecFileSync(which.sync("node"), ["init"])`,
    ]
    for (const source of notStarts) expect(faults(source), source).toEqual([])
  })

  it("passes an env that sets the global and the system config aside, built in the file or taken from process.env after the file sets them", () => {
    const sandboxed = [
      from(SANDBOXED),
      from(`{ ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: "/dev/null" }`),
      from(`{ HOME: home, GIT_CONFIG_NOSYSTEM: "1" }`, MKDTEMP),
      from(`{ ["HOME"]: home, "GIT_CONFIG_SYSTEM": "/dev/null" }`, MKDTEMP),
      from(`{ HOME: path.join(home, "h"), GIT_CONFIG_NOSYSTEM: "1" }`, MKDTEMP),
      from(`{ HOME: \`\${home}/h\`, GIT_CONFIG_NOSYSTEM: "1" }`, MKDTEMP),
      from(`{ HOME: "/tmp/h", GIT_CONFIG_NOSYSTEM: "1" }`),
      from(
        `{ HOME: tmp, GIT_CONFIG_NOSYSTEM: "1" }`,
        `let tmp = ""\nbeforeEach(() => { tmp = fs.mkdtempSync("/tmp/x-") })`,
      ),
      from(
        `{ HOME: home, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: "1" }`,
        `${MKDTEMP}\nconst gitconfig = path.join(home, "gitconfig")`,
      ),
      from(
        `{ HOME: at("h"), GIT_CONFIG_NOSYSTEM: "1" }`,
        `${MKDTEMP}\nconst at = (...parts: string[]) => path.join(home, ...parts)`,
      ),
      from(
        `{ HOME: out.home, GIT_CONFIG_NOSYSTEM: "1" }`,
        `const out = { home: testInfo.outputPath("home") }`,
      ),
      from("env", `const env = { ...base, ...${SANDBOXED} }\nconst base = { PATH: "" }`),
      from("gitEnv()", `const gitEnv = () => ({ PATH: "", ...${SANDBOXED} })`),
      from("gitEnv()", `function gitEnv() {\n  return ${SANDBOXED}\n}`),
      from("(env as Record<string, string>)", `let env\nenv = ${SANDBOXED}`),
      from(
        "pick ? a : b",
        `const a = ${SANDBOXED}\nconst b = { HOME: "/tmp/x", GIT_CONFIG_SYSTEM: "/dev/null" }`,
      ),
      from(`Object.assign({}, ${SANDBOXED}, { PATH: "" })`),
      from(
        "given ?? process.env",
        `${MKDTEMP}\nprocess.env.HOME = home\nprocess.env.GIT_CONFIG_NOSYSTEM = "1"`,
      ),
      from(
        "await Effect.runPromise(spawnEnv(cwd, process.env).pipe(provide))",
        `process.env.GIT_CONFIG_GLOBAL = "/dev/null"\nprocess.env.GIT_CONFIG_SYSTEM = "/dev/null"`,
      ),
      inTest(
        "process.env",
        `${MKDTEMP}\nbeforeEach(() => {\n  process.env.HOME = home\n  process.env["GIT_CONFIG_GLOBAL"] = "/dev/null"\n  process.env.GIT_CONFIG_NOSYSTEM = "1"\n})`,
      ),
      inTest(
        "process.env",
        `${MKDTEMP}\nbeforeAll(() => Object.assign(process.env, { HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }))`,
      ),
      from(
        "process.env",
        `${MKDTEMP}\nsetEnv("HOME", home)\nenv.set("GIT_CONFIG_GLOBAL", "/dev/null")\nsetEnv("GIT_CONFIG_NOSYSTEM", "1")`,
      ),
      `${CP}\ndescribe("x", () => {\n  ${MKDTEMP}\n  beforeAll(() => {\n    process.env.HOME = home\n    process.env.GIT_CONFIG_GLOBAL = "/dev/null"\n    process.env.GIT_CONFIG_NOSYSTEM = "1"\n  })\n  describe("y", () => {\n    it("z", () => {\n      execFileSync("git", ["init"], { env: process.env })\n    })\n  })\n})`,
      `${CP}\n${MKDTEMP}\nconst sandbox = () => {\n  beforeEach(() => {\n    process.env.HOME = home\n    process.env.GIT_CONFIG_GLOBAL = "/dev/null"\n    process.env.GIT_CONFIG_NOSYSTEM = "1"\n  })\n}\nsandbox()\nconst git = () => execFileSync("git", ["init"], { env: process.env })`,
      `${CP}\n${MKDTEMP}\nfunction sandbox() {\n  beforeEach(() => {\n    process.env.HOME = home\n    process.env.GIT_CONFIG_GLOBAL = "/dev/null"\n    process.env.GIT_CONFIG_NOSYSTEM = "1"\n  })\n}\ndescribe("x", () => {\n  sandbox()\n  it("y", () => {\n    execFileSync("git", ["init"], { env: process.env })\n  })\n})`,
      `${CP}\n${MKDTEMP}\nit("x", () => {\n  process.env.HOME = home\n  process.env.GIT_CONFIG_GLOBAL = "/dev/null"\n  process.env.GIT_CONFIG_NOSYSTEM = "1"\n  execFileSync("git", ["init"], { env: process.env })\n})`,
      `${CP}\n${MKDTEMP}\nprocess.env.HOME = home\nprocess.env.GIT_CONFIG_GLOBAL = "/dev/null"\nprocess.env.GIT_CONFIG_NOSYSTEM = "1"\nconst git = () => execFileSync("git", ["init"], { env: process.env })`,
      `${CP}\nexecFileSync("env", ["GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1", "-i", "git", "init"], { cwd: "/tmp" })`,
      `${CP}\nconst opts = { env: ${SANDBOXED} }\nexecFileSync("git", ["init"], opts)`,
      `${CP}\nconst base = { cwd: "/tmp" }\nexecFileSync("git", ["init"], { ...base, env: ${SANDBOXED} })`,
      `Bun.spawnSync(["git", "init"], { env: ${SANDBOXED} })`,
      `Bun.spawn({ cmd: ["git", "init"], env: ${SANDBOXED} })`,
      `Bun.$\`git init\`.env(${SANDBOXED})`,
      `Bun.$\`git init\`.cwd("/tmp").env(${SANDBOXED}).quiet()`,
      `Bun.$\`GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git init\``,
      `${CP.replace("execFileSync", "execSync")}\nexecSync("cd x && git init", { env: ${SANDBOXED} })`,
      `${CP.replace("execFileSync", "execSync")}\nexecSync("GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git init")`,
      `${CP}\nexecFileSync("sh", ["-c", "git init"], { env: ${SANDBOXED} })`,
      `const run = async (command: ReadonlyArray<string>) => {\n  const found = Bun.which(command[0]!)\n  Bun.spawn([found, ...command.slice(1)], { env: ${SANDBOXED} })\n}\nawait run(["git", "ls-remote"])`,
      `spawner.spawn("git", ["status"], { env: ${SANDBOXED} })`,
      from(`{ HOME: path.join(os.tmpdir(), "h"), GIT_CONFIG_NOSYSTEM: "1" }`),
      from('{ HOME: `${os.tmpdir()}/h`, GIT_CONFIG_NOSYSTEM: "1" }'),
      from(`{ HOME: os.tmpdir() + "/h", GIT_CONFIG_NOSYSTEM: "1" }`),
      from(`{ HOME: path.join(root, "h"), GIT_CONFIG_NOSYSTEM: "1" }`, `const root = os.tmpdir()`),
      from(
        `{ HOME: tempHome(), GIT_CONFIG_NOSYSTEM: "1" }`,
        `const tempHome = () => fs.mkdtempSync(path.join(os.tmpdir(), "x-"))`,
      ),
      from(`{ HOME: testInfo.outputPath("h"), GIT_CONFIG_NOSYSTEM: "1" }`),
      from(`{ HOME: test.info().outputPath("h"), GIT_CONFIG_NOSYSTEM: "1" }`),
      from(
        `{ HOME: mkdtempSync(path.join(tmpdir(), "x")), GIT_CONFIG_NOSYSTEM: "1" }`,
        `import { mkdtempSync } from "node:fs"\nimport { tmpdir } from "node:os"`,
      ),
      from(
        `{ HOME: makeFolder(join(scratch(), "x")), GIT_CONFIG_NOSYSTEM: "1" }`,
        `import { mkdtempSync as makeFolder } from "fs"\nimport { tmpdir as scratch } from "os"\nimport { join } from "path"`,
      ),
      from(
        `{ HOME: await fsp.mkdtemp(path.join(os.tmpdir(), "x-")), GIT_CONFIG_NOSYSTEM: "1" }`,
        `import fsp from "node:fs/promises"`,
      ),
      from(
        `{ HOME: await mkdtemp(\`\${os.tmpdir()}/x-\`), GIT_CONFIG_NOSYSTEM: "1" }`,
        `import { mkdtemp } from "node:fs/promises"`,
      ),
      from(
        `{ HOME: nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "x-")), GIT_CONFIG_NOSYSTEM: "1" }`,
        `import * as nodeFs from "fs"\nimport * as nodePath from "path"\nimport * as nodeOs from "os"`,
      ),
      from(
        `{ HOME: await fsp.mkdtemp(path.join(os.tmpdir(), "x-")), GIT_CONFIG_NOSYSTEM: "1" }`,
        `import { promises as fsp } from "node:fs"`,
      ),
      from(
        `{ HOME: fs.promises.mkdtemp(path.posix.join(os.tmpdir(), "x-")), GIT_CONFIG_NOSYSTEM: "1" }`,
      ),
      from(
        `{ HOME: nodeFs.mkdtempSync(path.join(os.tmpdir(), "x-")), GIT_CONFIG_NOSYSTEM: "1" }`,
        `const nodeFs = require("node:fs")`,
      ),
      from(
        `{ HOME: mkdtempSync(path.join(os.tmpdir(), "x-")), GIT_CONFIG_NOSYSTEM: "1" }`,
        `const { mkdtempSync } = require("fs")`,
      ),
      from(
        `{ HOME: (await import("node:fs/promises")).mkdtemp(path.join(os.tmpdir(), "x-")), GIT_CONFIG_NOSYSTEM: "1" }`,
      ),
      `const GIT = ["git"]\nBun.spawnSync([...GIT, "init"], { env: ${SANDBOXED} })`,
      `const run = Bun.spawnSync\nrun(["git", "init"], { env: ${SANDBOXED} })`,
    ]
    for (const source of sandboxed) expect(faults(source), source).toEqual([])
  })

  it("is found with its line when its env leaves the machine's git config in reach", () => {
    const noSystem =
      /^packages\/x\/y\.test\.ts:3: starts git with an env that sets no GIT_CONFIG_NOSYSTEM or GIT_CONFIG_SYSTEM,/u
    const noGlobal =
      /^packages\/x\/y\.test\.ts:3: starts git with an env that sets no GIT_CONFIG_GLOBAL or HOME,/u
    expect(faults(from(`{ ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" }`))).toEqual([
      expect.stringMatching(noSystem),
    ])
    expect(faults(from(`{ ...process.env, GIT_AUTHOR_NAME: "t" }`))).toEqual([
      expect.stringMatching(/no GIT_CONFIG_GLOBAL or HOME and no GIT_CONFIG_NOSYSTEM or/u),
    ])
    expect(faults(from("process.env", `process.env.GIT_CONFIG_NOSYSTEM = "1"`))).toEqual([
      expect.stringMatching(noGlobal),
    ])
    expect(
      faults(from("gitEnv()", `const gitEnv = () => ({ GIT_CONFIG_GLOBAL: "/dev/null" })`)),
    ).toEqual([expect.stringMatching(noSystem)])
    expect(faults(from("pick ? a : b", `const a = ${SANDBOXED}\nconst b = { PATH: "" }`))).toEqual([
      expect.stringMatching(/no GIT_CONFIG_GLOBAL or HOME and no/u),
    ])
    expect(
      faults(`${CP}\nexecFileSync("env", ["GIT_AUTHOR_NAME=t", "git", "init"], { cwd: "/tmp" })`),
    ).toEqual([expect.stringMatching(/:2: starts git with an env that sets no GIT_CONFIG_GLOBAL/u)])
    expect(faults(from(`{ ${SANDBOXED.slice(2, -2)}, ...process.env }`))).toEqual([
      expect.stringMatching(/no GIT_CONFIG_GLOBAL or HOME and no GIT_CONFIG_NOSYSTEM or/u),
    ])
    const set = `${MKDTEMP}\nprocess.env.HOME = home\nprocess.env.GIT_CONFIG_NOSYSTEM = "1"`
    expect(faults(from("process.env", `${set}\ndelete process.env.GIT_CONFIG_NOSYSTEM`))).toEqual([
      expect.stringMatching(/no GIT_CONFIG_NOSYSTEM or GIT_CONFIG_SYSTEM,/u),
    ])
    expect(faults(from("process.env", `${set}\ndelete process.env["HOME"]`))).toEqual([
      expect.stringMatching(/no GIT_CONFIG_GLOBAL or HOME,/u),
    ])
    expect(faults(from("process.env", `${set}\ndelete (process.env).HOME`))).toEqual([
      expect.stringMatching(/no GIT_CONFIG_GLOBAL or HOME,/u),
    ])
    expect(faults(from("process.env", `${set}\ndelete process.env.PATH`))).toEqual([])
  })

  it("is found when its env is not one the file shows", () => {
    const unseen = [
      from("env"),
      from("process.env.X"),
      from("makeEnv()", `import { makeEnv } from "./env.ts"`),
      from("{ ...given, ...process.env }", `import { given } from "./env.ts"`),
      from("await Effect.runPromise(makeEnv(cwd))"),
      from("env", `const env = ${SANDBOXED}\nenv = fromOutside`),
      `${CP}\nexecFileSync("git", ["init"], opts)`,
      `${CP}\nexecFileSync("git", ["init"], { ...opts })`,
      `${CP}\nconst opts = { ...given }\nexecFileSync("git", ["init"], opts)`,
    ]
    for (const source of unseen) expect(faults(source), source).toEqual(notShown)
  })

  it("is found when HOME, the global config or the system switch is set to a value that is not a sandbox: the developer's home, a path nothing shows, or a switch that is not 1", () => {
    const home = (env: string, before = "") => faults(from(env, before))
    const named = (key: string, shown: string) =>
      new RegExp(`starts git with ${key} set to \`${shown}\`, which `, "u")
    const developer = (key: string, shown: string) =>
      problemLike(
        new RegExp(`starts git with ${key} set to \`${shown}\`, which is the developer's own`, "u"),
      )
    const unshown = (key: string, shown: string) =>
      problemLike(
        new RegExp(
          `starts git with ${key} set to \`${shown}\`, which this file does not show to be`,
          "u",
        ),
      )
    expect(home(`{ HOME: os.homedir(), GIT_CONFIG_NOSYSTEM: "1" }`)).toEqual(
      developer("HOME", "os\\.homedir\\(\\)"),
    )
    expect(home(`{ HOME: homedir(), GIT_CONFIG_NOSYSTEM: "1" }`)).toEqual(
      developer("HOME", "homedir\\(\\)"),
    )
    expect(home(`{ HOME: process.env.HOME, GIT_CONFIG_NOSYSTEM: "1" }`)).toEqual(
      developer("HOME", "process\\.env\\.HOME"),
    )
    expect(home(`{ HOME: process.env["HOME"], GIT_CONFIG_NOSYSTEM: "1" }`)).toEqual(
      developer("HOME", 'process\\.env\\["HOME"\\]'),
    )
    expect(home(`{ HOME: Bun.env.HOME, GIT_CONFIG_NOSYSTEM: "1" }`)).toEqual(
      developer("HOME", "Bun\\.env\\.HOME"),
    )
    expect(home(`{ HOME: process.env.HOME ?? "/tmp/x", GIT_CONFIG_NOSYSTEM: "1" }`)).toEqual(
      developer("HOME", ".*"),
    )
    expect(home(`{ HOME: "/Users/someone", GIT_CONFIG_NOSYSTEM: "1" }`)).toEqual(
      developer("HOME", '"/Users/someone"'),
    )
    expect(home(`{ HOME: "~", GIT_CONFIG_NOSYSTEM: "1" }`)).toEqual(developer("HOME", '"~"'))
    expect(home(`{ HOME: home, GIT_CONFIG_NOSYSTEM: "1" }`, "const home = os.homedir()")).toEqual(
      developer("HOME", "home"),
    )
    expect(home(`{ HOME: path.join(os.homedir(), "x"), GIT_CONFIG_NOSYSTEM: "1" }`)).toEqual(
      developer("HOME", ".*"),
    )
    expect(
      home(
        `{ GIT_CONFIG_GLOBAL: path.join(process.env.HOME, ".gitconfig"), GIT_CONFIG_NOSYSTEM: "1" }`,
      ),
    ).toEqual(developer("GIT_CONFIG_GLOBAL", ".*"))
    expect(home(`{ GIT_CONFIG_GLOBAL: "/home/me/.gitconfig", GIT_CONFIG_NOSYSTEM: "1" }`)).toEqual(
      developer("GIT_CONFIG_GLOBAL", '"/home/me/.gitconfig"'),
    )
    expect(
      home(`{ HOME: home, GIT_CONFIG_NOSYSTEM: "1" }`, `import { home } from "./home.ts"`),
    ).toEqual(unshown("HOME", "home"))
    expect(
      home(
        `{ HOME: given, GIT_CONFIG_NOSYSTEM: "1" }`,
        `const run = (given: string) => 1\nrun("x")`,
      ),
    ).toEqual(unshown("HOME", "given"))
    expect(
      home(
        `{ GIT_CONFIG_GLOBAL: file, GIT_CONFIG_NOSYSTEM: "1" }`,
        `import { file } from "./home.ts"`,
      ),
    ).toEqual(unshown("GIT_CONFIG_GLOBAL", "file"))
    for (const [name, line] of [
      ["tempHome", `import { tempHome } from "./homes.ts"`],
      ["scratchDir", `import { scratchDir } from "./homes.ts"`],
      ["sandboxHome", `import { sandboxHome } from "./homes.ts"`],
      ["tmpHome", `import { tmpHome } from "./homes.ts"`],
      ["outputPath", `import { outputPath } from "./homes.ts"`],
      ["tempHome", `import tempHome from "./homes.ts"`],
      ["tempHome", `const { tempHome } = require("./homes.ts")`],
    ] as const)
      expect(home(`{ HOME: ${name}(), GIT_CONFIG_NOSYSTEM: "1" }`, line), line).toEqual(
        unshown("HOME", `${name}\\(\\)`),
      )
    expect(
      home(
        `{ HOME: homes.tempHome(), GIT_CONFIG_NOSYSTEM: "1" }`,
        `import * as homes from "./homes.ts"`,
      ),
    ).toEqual(unshown("HOME", "homes\\.tempHome\\(\\)"))
    const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
    const homes = `import * as homes from "./homes.ts"`
    for (const [shown, line] of [
      [`homes.outputPath("h")`, homes],
      [`test.outputPath("h")`, ""],
      [`homes.info().outputPath("h")`, homes],
      [`info().outputPath("h")`, `import { info } from "./homes.ts"`],
      [`mkdtemp(os.tmpdir())`, `import { mkdtemp } from "./local.ts"`],
      [`mkdtempSync(os.tmpdir())`, `import { mkdtempSync } from "./local.ts"`],
      [`mkdtempSync(os.tmpdir())`, `import { mkdtempSync } from "fs-extra"`],
      [`mkdtempSync(os.tmpdir())`, ""],
      [`local.mkdtempSync(os.tmpdir())`, `import * as local from "./local.ts"`],
      [`local.mkdtemp(os.tmpdir())`, `import local from "./local.ts"`],
      [`nodeFs.mkdtempSync(os.tmpdir())`, `const nodeFs = require("./local.ts")`],
      [`path.resolve(os.tmpdir(), "h")`, ""],
      [`resolve(os.tmpdir(), "h")`, `import { resolve } from "node:path"`],
      [`join(os.tmpdir(), "h")`, `import { join } from "./paths.ts"`],
      [`paths.join(os.tmpdir(), "h")`, `import * as paths from "./paths.ts"`],
      [`path.join(tmpdir(), "h")`, `import { tmpdir } from "./local.ts"`],
    ] as const)
      expect(home(`{ HOME: ${shown}, GIT_CONFIG_NOSYSTEM: "1" }`, line), shown).toEqual(
        unshown("HOME", escaped(shown)),
      )
    expect(
      home(
        `{ HOME: path.join(tmpdir(), "h"), GIT_CONFIG_NOSYSTEM: "1" }`,
        `const tmpdir = () => os.homedir()`,
      ),
    ).toEqual(developer("HOME", ".*"))
    expect(
      home(`{ HOME: path.resolve(os.tmpdir(), os.homedir()), GIT_CONFIG_NOSYSTEM: "1" }`),
    ).toEqual(developer("HOME", ".*"))
    expect(
      home(`{ HOME: tempHome(), GIT_CONFIG_NOSYSTEM: "1" }`, "declare function tempHome(): string"),
    ).toEqual(unshown("HOME", "tempHome\\(\\)"))
    expect(home(`{ GIT_CONFIG_GLOBAL: "gitconfig", GIT_CONFIG_NOSYSTEM: "1" }`)).toEqual(
      unshown("GIT_CONFIG_GLOBAL", '"gitconfig"'),
    )
    expect(home(`{ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "0" }`)).toEqual(
      unshown("GIT_CONFIG_NOSYSTEM", '"0"'),
    )
    expect(home(`{ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "" }`)).toEqual(
      unshown("GIT_CONFIG_NOSYSTEM", '""'),
    )
    expect(home(`{ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: process.env.X }`)).toEqual(
      unshown("GIT_CONFIG_NOSYSTEM", "process\\.env\\.X"),
    )
    expect(
      home(`{ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/Users/x/gitconfig" }`),
    ).toEqual(developer("GIT_CONFIG_SYSTEM", '"/Users/x/gitconfig"'))
    expect(
      faults(
        from(
          "process.env",
          `process.env.HOME = os.homedir()\nprocess.env.GIT_CONFIG_NOSYSTEM = "1"`,
        ),
      ),
    ).toEqual(developer("HOME", "os\\.homedir\\(\\)"))
    expect(
      faults(
        from(
          "process.env",
          `${MKDTEMP}\nprocess.env.HOME = home\nprocess.env.GIT_CONFIG_NOSYSTEM = "0"`,
        ),
      ),
    ).toEqual(unshown("GIT_CONFIG_NOSYSTEM", '"0"'))
    expect(
      faults(
        `${CP}\nexecFileSync("env", ["HOME=/Users/me", "GIT_CONFIG_NOSYSTEM=1", "git", "init"])`,
      ),
    ).toEqual(developer("HOME", "/Users/me"))
    expect(faults(`Bun.$\`HOME=~ GIT_CONFIG_NOSYSTEM=1 git init\``)).toEqual(developer("HOME", "~"))
    expect(home(`{ HOME: os.tmpdir(), GIT_CONFIG_NOSYSTEM: "1" }`)).toEqual(
      unshown("HOME", "os\\.tmpdir\\(\\)"),
    )
    expect(home(`{ HOME: tmp, GIT_CONFIG_NOSYSTEM: "1" }`, "const tmp = os.tmpdir()")).toEqual(
      unshown("HOME", "tmp"),
    )
    expect(
      home(`{ HOME: tempHome(), GIT_CONFIG_NOSYSTEM: "1" }`, "const tempHome = () => os.homedir()"),
    ).toEqual(developer("HOME", "tempHome\\(\\)"))
    expect(
      home(
        `{ HOME: tempHome(), GIT_CONFIG_NOSYSTEM: "1" }`,
        `function tempHome() {\n  return "/Users/me"\n}`,
      ),
    ).toEqual(developer("HOME", "tempHome\\(\\)"))
    expect(
      home(
        `{ HOME: sandboxDir(), GIT_CONFIG_NOSYSTEM: "1" }`,
        "const sandboxDir = () => process.env.HOME",
      ),
    ).toEqual(developer("HOME", "sandboxDir\\(\\)"))
    expect(named("HOME", "x").test("starts git with HOME set to `x`, which is")).toBe(true)
  })

  it("counts a set of process.env only where it is certain to run before the start: at the file's top level, in a hook of a describe around the start, or earlier in the start's own function", () => {
    const set = `${MKDTEMP}\nprocess.env.HOME = home\nprocess.env.GIT_CONFIG_NOSYSTEM = "1"`
    const start = `execFileSync("git", ["init"], { env: process.env })`
    const missing = problemLike(/starts git with an env that sets no GIT_CONFIG_GLOBAL or HOME/u)
    const unreached = [
      `${CP}\n${MKDTEMP}\nit("a", () => {\n  process.env.HOME = home\n  process.env.GIT_CONFIG_NOSYSTEM = "1"\n})\nit("b", () => {\n  ${start}\n})`,
      `${CP}\n${MKDTEMP}\ndescribe("a", () => {\n  beforeEach(() => {\n    process.env.HOME = home\n    process.env.GIT_CONFIG_NOSYSTEM = "1"\n  })\n})\ndescribe("b", () => {\n  it("c", () => {\n    ${start}\n  })\n})`,
      `${CP}\n${MKDTEMP}\nfunction sandbox() {\n  process.env.HOME = home\n  process.env.GIT_CONFIG_NOSYSTEM = "1"\n}\nit("a", () => {\n  ${start}\n})`,
      `${CP}\n${MKDTEMP}\nfunction sandbox() {\n  beforeEach(() => {\n    process.env.HOME = home\n    process.env.GIT_CONFIG_NOSYSTEM = "1"\n  })\n}\nit("a", () => {\n  ${start}\n})`,
      `${CP}\n${MKDTEMP}\nif (false) {\n  process.env.HOME = home\n  process.env.GIT_CONFIG_NOSYSTEM = "1"\n}\n${start}`,
      `${CP}\n${MKDTEMP}\nit("a", () => {\n  if (home) process.env.HOME = home\n  process.env.GIT_CONFIG_NOSYSTEM = "1"\n  ${start}\n})`,
      `${CP}\n${start}\n${set}`,
      `${CP}\n${MKDTEMP}\nbeforeEach(() => {\n  process.env.HOME = home\n  process.env.GIT_CONFIG_NOSYSTEM = "1"\n})\nbeforeAll(() => {\n  ${start}\n})`,
      `${CP}\n${MKDTEMP}\nbeforeEach(() => {\n  process.env.HOME = home\n  process.env.GIT_CONFIG_NOSYSTEM = "1"\n})\nafterAll(() => {\n  ${start}\n})`,
      `${CP}\n${MKDTEMP}\nit("a", () => {\n  ${start}\n  process.env.HOME = home\n  process.env.GIT_CONFIG_NOSYSTEM = "1"\n})`,
      `${CP}\n${MKDTEMP}\nafterEach(() => {\n  process.env.HOME = home\n  process.env.GIT_CONFIG_NOSYSTEM = "1"\n})\nit("a", () => {\n  ${start}\n})`,
      `${CP}\n${MKDTEMP}\nbeforeEach(() => {\n  process.env.HOME ??= home\n  process.env.GIT_CONFIG_NOSYSTEM ||= "1"\n})\nit("a", () => {\n  ${start}\n})`,
      `${CP}\n${MKDTEMP}\ndescribe("a", () => {\n  beforeEach(() => {\n    process.env.HOME = home\n    process.env.GIT_CONFIG_NOSYSTEM = "1"\n  })\n})\nconst git = () => ${start}`,
      `${CP}\n${MKDTEMP}\nit("a", () => {\n  try {\n    process.env.HOME = home\n    process.env.GIT_CONFIG_NOSYSTEM = "1"\n  } finally {}\n  ${start}\n})`,
      `${CP}\n${MKDTEMP}\nit("a", () => {\n  process.env.HOME = home\n  process.env.GIT_CONFIG_NOSYSTEM = "1"\n})\nit("b", () => {\n  ${start}\n})\nit("c", () => {\n  setEnv("HOME", home)\n})`,
    ]
    for (const source of unreached) expect(faults(source), source).toEqual(missing)
    const reached = [
      `${CP}\n${set}\n${start}`,
      `${CP}\n${set}\nit("a", () => {\n  ${start}\n})`,
      `${CP}\n${MKDTEMP}\nbeforeAll(() => {\n  process.env.HOME = home\n  process.env.GIT_CONFIG_NOSYSTEM = "1"\n})\nit("a", () => {\n  ${start}\n})`,
      `${CP}\n${MKDTEMP}\ndescribe("a", () => {\n  beforeEach(() => {\n    process.env.HOME = home\n    process.env.GIT_CONFIG_NOSYSTEM = "1"\n  })\n  const git = () => ${start}\n  it("b", () => {\n    git()\n  })\n})`,
      `${CP}\n${MKDTEMP}\ndescribe("a", () => {\n  beforeEach(() => {\n    process.env.HOME = home\n    process.env.GIT_CONFIG_NOSYSTEM = "1"\n  })\n  describe("b", () => {\n    it("c", () => {\n      ${start}\n    })\n  })\n})`,
      `${CP}\n${MKDTEMP}\nit("a", () => {\n  process.env.HOME = home\n  process.env.GIT_CONFIG_NOSYSTEM = "1"\n  ${start}\n})`,
      `${CP}\n${MKDTEMP}\nit("a", () => {\n  process.env.HOME = home\n  process.env.GIT_CONFIG_NOSYSTEM = "1"\n  const later = () => ${start}\n  later()\n})`,
      `${CP}\n${MKDTEMP}\nit("a", () => {\n  setEnv("HOME", home)\n  setEnv("GIT_CONFIG_NOSYSTEM", "1")\n  ${start}\n})`,
    ]
    for (const source of reached) expect(faults(source), source).toEqual([])
  })

  it("counts a set made in a hook only for a start the hook runs before: one after it in the same hook, a later hook of its kind, or a test, but never an earlier statement, an earlier hook or the describe's own body", () => {
    const set = `process.env.HOME = home\n  process.env.GIT_CONFIG_NOSYSTEM = "1"`
    const start = `execFileSync("git", ["init"], { env: process.env })`
    const hook = (kind: string) => `${kind}(() => {\n  ${set}\n})`
    const missing = problemLike(/starts git with an env that sets no GIT_CONFIG_GLOBAL or HOME/u)
    const unreached = [
      `${CP}\n${MKDTEMP}\nbeforeAll(() => {\n  ${start}\n  ${set}\n})`,
      `${CP}\n${MKDTEMP}\nbeforeEach(() => {\n  ${start}\n  ${set}\n})`,
      `${CP}\n${MKDTEMP}\ndescribe("a", () => {\n  beforeAll(() => {\n    ${start}\n    ${set}\n  })\n})`,
      `${CP}\n${MKDTEMP}\nbeforeAll(() => {\n  ${start}\n})\n${hook("beforeAll")}`,
      `${CP}\n${MKDTEMP}\nbeforeEach(() => {\n  ${start}\n})\n${hook("beforeEach")}`,
      `${CP}\n${MKDTEMP}\ndescribe("a", () => {\n  ${hook("beforeAll")}\n  ${start}\n})`,
      `${CP}\n${MKDTEMP}\ndescribe("a", () => {\n  ${hook("beforeEach")}\n  ${start}\n})`,
      `${CP}\n${MKDTEMP}\nbeforeAll(() => Object.assign(process.env, { HOME: home, GIT_CONFIG_NOSYSTEM: "1" }))\n${start}`,
      `${CP}\n${MKDTEMP}\nbeforeAll(() => {\n  ${start}\n  Object.assign(process.env, { HOME: home, GIT_CONFIG_NOSYSTEM: "1" })\n})`,
    ]
    for (const source of unreached) expect(faults(source), source).toEqual(missing)
    const reached = [
      `${CP}\n${MKDTEMP}\nbeforeAll(() => {\n  ${set}\n  ${start}\n})`,
      `${CP}\n${MKDTEMP}\n${hook("beforeAll")}\nbeforeAll(() => {\n  ${start}\n})`,
      `${CP}\n${MKDTEMP}\n${hook("beforeEach")}\nbeforeEach(() => {\n  ${start}\n})`,
      `${CP}\n${MKDTEMP}\n${hook("beforeAll")}\nbeforeEach(() => {\n  ${start}\n})`,
      `${CP}\n${MKDTEMP}\n${hook("beforeAll")}\nafterAll(() => {\n  ${start}\n})`,
      `${CP}\n${MKDTEMP}\n${hook("beforeEach")}\nafterEach(() => {\n  ${start}\n})`,
      `${CP}\n${MKDTEMP}\n${hook("beforeAll")}\ndescribe("a", () => {\n  beforeAll(() => {\n    ${start}\n  })\n})`,
      `${CP}\n${MKDTEMP}\ndescribe("a", () => {\n  describe("b", () => {\n    it("c", () => {\n      ${start}\n    })\n  })\n  ${hook("beforeAll")}\n})`,
    ]
    for (const source of reached) expect(faults(source), source).toEqual([])
  })

  it("judges a start inside a helper at each place the file calls the helper, as the helper's own place says nothing of when it runs", () => {
    const set = `process.env.HOME = home\n  process.env.GIT_CONFIG_NOSYSTEM = "1"`
    const start = `execFileSync("git", ["init"], { env: process.env })`
    const hook = (kind: string) => `${kind}(() => {\n  ${set}\n})`
    const helper = `const git = () => ${start}`
    const missing = problemLike(
      /starts git with an env that sets no GIT_CONFIG_GLOBAL or HOME.*\(the helper that starts it is called at lines? \d+(?:, \d+)*\)$/u,
    )
    const unreached = [
      `${CP}\n${MKDTEMP}\n${helper}\n${hook("beforeEach")}\nbeforeAll(() => {\n  git()\n})`,
      `${CP}\n${MKDTEMP}\n${helper}\n${hook("beforeEach")}\nafterAll(() => {\n  git()\n})`,
      `${CP}\n${MKDTEMP}\n${helper}\nbeforeAll(() => {\n  git()\n  ${set}\n})`,
      `${CP}\n${MKDTEMP}\n${helper}\n${hook("beforeAll")}\ngit()`,
      `${CP}\n${MKDTEMP}\n${helper}\nbeforeAll(() => {\n  git()\n})\n${hook("beforeAll")}`,
      `${CP}\n${MKDTEMP}\n${helper}\n${hook("beforeEach")}\nit("a", () => {\n  git()\n})\nbeforeAll(() => {\n  git()\n})`,
      `${CP}\n${MKDTEMP}\nconst inner = () => ${start}\nconst outer = () => inner()\n${hook("beforeEach")}\nbeforeAll(() => {\n  outer()\n})`,
      `${CP}\n${MKDTEMP}\nfunction git() {\n  ${start}\n}\ndescribe("a", () => {\n  ${hook("beforeEach")}\n  beforeAll(async () => {\n    await git()\n  })\n})`,
    ]
    for (const source of unreached) expect(faults(source), source).toEqual(missing)
    const called = faults(
      `${CP}\n${MKDTEMP}\nfunction git() {\n  ${start}\n}\n${hook("beforeEach")}\nbeforeAll(() => {\n  git()\n  git()\n})`,
    )
    expect(called).toEqual(
      problemLike(
        /^packages\/x\/y\.test\.ts:\d+:.*\(the helper that starts it is called at lines 11, 12\)$/u,
      ),
    )
    const reached = [
      `${CP}\n${MKDTEMP}\n${helper}\n${hook("beforeAll")}\nbeforeAll(() => {\n  git()\n})`,
      `${CP}\n${MKDTEMP}\n${helper}\n${hook("beforeEach")}\nit("a", () => {\n  git()\n})`,
      `${CP}\n${MKDTEMP}\n${helper}\n${hook("beforeAll")}\nit("a", () => {\n  git()\n})\nafterAll(() => {\n  git()\n})`,
      `${CP}\n${MKDTEMP}\nfunction git() {\n  ${set}\n  ${start}\n}\nbeforeAll(() => {\n  git()\n})`,
      `${CP}\n${MKDTEMP}\nconst inner = () => ${start}\nconst outer = () => inner()\n${hook("beforeAll")}\nit("a", () => {\n  outer()\n})`,
      `${CP}\n${MKDTEMP}\nconst inner = () => ${start}\nconst outer = () => {\n  ${set}\n  inner()\n}\nbeforeAll(() => {\n  outer()\n})`,
      `${CP}\n${MKDTEMP}\nbeforeAll(() => {\n  ${set}\n  const git = () => ${start}\n  git()\n})`,
      `${CP}\n${MKDTEMP}\ndescribe("a", () => {\n  ${helper}\n  ${hook("beforeAll")}\n  beforeAll(() => {\n    git()\n  })\n})`,
    ]
    for (const source of reached) expect(faults(source), source).toEqual([])
    const wherever = `${CP}\nexport const git = () => ${start}`
    expect(faults(wherever)).toEqual(
      problemLike(/^packages\/x\/y\.test\.ts:2: starts git with an env that sets no/u),
    )
  })

  it("leaves a start outside the app's tests alone: it reads the checkout", () => {
    const source = `Bun.spawnSync(["git", "ls-files"], { cwd: "/repo" })`
    expect(gitFaultsIn("scripts/source/x.test.ts", source, false)).toEqual([])
    expect(gitFaultsIn("e2e/x.spec.ts", source, true)).toHaveLength(1)
    expect(gitStartsIn("scripts/source/x.test.ts", source)).toBe(1)
  })

  it("never names the developer's config as git's --global or --system, wherever a test starts git or wraps it", () => {
    const named = [
      `execFileSync("git", ["config", "--global", "core.sshCommand", "x"], { env })`,
      `git(repo, "config", "--system", "user.name", "x")`,
      `const ARGS = ["config", "--global", "--get", "user.name"]`,
      `${CP.replace("execFileSync", "execSync")}\nexecSync(\`git config --global user.name \${name}\`, { env })`,
      `${CP.replace("execFileSync", "execSync")}\nexecSync("git config --system user.name x")`,
      `Bun.$\`git config --global user.name x\``,
      `${CP}\nexecFileSync("sh", ["-c", "cd x && git config --global core.x y"])`,
      `${CP}\nexecFileSync("git", ["config", "--global=true", "core.x", "y"], { env })`,
      `${CP.replace("execFileSync", "execSync")}\nexecSync("git config --system=on user.name x")`,
      `git(repo, "config", "--system=0", "user.name", "x")`,
    ]
    for (const source of named)
      expect(gitFaultsIn("scripts/x.test.ts", source, false), source).toEqual([
        expect.stringMatching(/^scripts\/x\.test\.ts:\d: names git's --(?:global|system) config:/u),
      ])
    const bound = `${CP.replace("execFileSync", "execSync")}\nconst line = "git config --global x y"\nexecSync(line)`
    expect(gitFaultsIn("scripts/x.test.ts", bound, false)).toEqual([
      expect.stringMatching(/^scripts\/x\.test\.ts:2: names git's --global config:/u),
      expect.stringMatching(/^scripts\/x\.test\.ts:3: names git's --global config:/u),
    ])
    const quoted = `const hint = "call: git config --global --add safe.directory /srv"\nconst b = "--globalx"\nconst t = \`run \\\`git config --global x\\\`\``
    expect(gitFaultsIn("scripts/x.test.ts", quoted, false)).toEqual([])
  })

  it("scans the test files and the test support in the folders a test keeps them in", () => {
    for (const file of [
      "packages/core/src/x.test.ts",
      "packages/ui/src/x.test.tsx",
      "e2e/fixtures.ts",
      "e2e/x.spec.ts",
      "packages/core/src/test-utils/x.ts",
      "packages/platform-node/src/integration/x/y.ts",
      "packages/platform-node/src/fixtures/credentialFake.ts",
      "blocks/x/fixtures/y.ts",
    ])
      expect(TEST_FILE.test(file), file).toBe(true)
    for (const file of [
      "packages/core/src/x.ts",
      "blocks/x/block.ts",
      "packages/app-main/src/fixturesx.ts",
    ])
      expect(TEST_FILE.test(file), file).toBe(false)
  })

  it(
    "is held in every test file of the repo for each start a file writes itself or reaches through a helper it declares, though a start inside a helper imported from another file is not seen: the app's tests pass a sandboxed env, and none names --global or --system",
    () => {
      const scanned = trackedText(ROOT)
        .filter(([file]) => isScanned(file))
        .map(([file, source]) => {
          const facts = factsOf(file, source)
          return {
            file,
            found: gitFaultsIn(file, source, APP_TEST.test(file), facts),
            starts: gitStartsIn(file, source, facts),
          }
        })
      expect(scanned.length, "the files its time limit counts").toBeLessThanOrEqual(SCANNED_FILES)
      expect(scanned.flatMap(({ found }) => found)).toEqual([])
      const starting = scanned.filter(({ starts }) => starts > 0).map(({ file }) => file)
      expect(starting.length).toBeGreaterThanOrEqual(STARTING_FILES)
      for (const file of [
        "blocks/git-clone/block.test.ts",
        "packages/platform-node/src/integration/domain/tls/caBundle.test.ts",
        "packages/platform-node/src/layers/GitCliClient.test.ts",
        "e2e/git-clone.spec.ts",
      ])
        expect(starting).toContain(file)
      for (const folder of ["packages/", "blocks/", "e2e/"])
        expect(starting.some((file) => file.startsWith(folder))).toBe(true)
    },
    Math.max(SCAN_FLOOR_MS, SCANNED_FILES * SCAN_MS_PER_FILE),
  )
})
