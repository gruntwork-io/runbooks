import { describe, expect, it } from "bun:test"
import path from "node:path"
import {
  type Argument,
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
import { trackedText } from "./tracked-text.ts"

const ROOT = path.resolve(import.meta.dirname, "../..")

const TEST_FILE = /(?:\.test\.tsx?$|^e2e\/|\/test-utils\/|\/integration\/)/u
const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs|jsx)$/u
const APP_TEST = /^(?:packages|blocks|e2e)\//u

const CHILD_PROCESS = /^(?:node:)?child_process$/u
const GIT_COMMAND = /(?:^|[\\/])git(?:\.exe)?$/iu
const ENV_COMMAND = /(?:^|[\\/])env$/u
const ENV_ASSIGNMENT = /^([A-Za-z_]\w*)=/u
const ENV_OPTION = /^-/u
const SETS_ENV = /^(?:setEnv|stubEnv|env\.set)$/u

const SANDBOX: ReadonlyArray<{ readonly need: string; readonly keys: ReadonlyArray<string> }> = [
  { need: "GIT_CONFIG_GLOBAL or HOME", keys: ["GIT_CONFIG_GLOBAL", "HOME"] },
  {
    need: "GIT_CONFIG_NOSYSTEM or GIT_CONFIG_SYSTEM",
    keys: ["GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_SYSTEM"],
  },
]
const WRITES_CONFIG = new Set(["global", "system"].map((scope) => `--${scope}`))

type Value = Expression | FunctionNode
type Envs = ReadonlyArray<ReadonlySet<string>> | undefined

interface Facts {
  readonly spawns: Map<string, string>
  readonly namespaces: Set<string>
  readonly bindings: Map<string, Value[]>
  readonly returned: Map<object, Expression[]>
  readonly envKeys: Set<string>
  readonly processEnvAt: number[]
  readonly calls: CallExpression[]
  readonly strings: Array<{ readonly value: string; readonly start: number }>
}

interface GitStart {
  readonly env: Expression | undefined
  readonly assigned: ReadonlyArray<string>
}

const plain = (argument: Argument | undefined): Expression | undefined =>
  argument === undefined || argument.type === "SpreadElement" ? undefined : argument

const isNotFunction = (value: Value): value is Expression => !isFunction(value)

const isFunction = (value: Value): value is FunctionNode | ArrowFunctionExpression =>
  value.type === "FunctionDeclaration" ||
  value.type === "FunctionExpression" ||
  value.type === "ArrowFunctionExpression"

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

function isProcessEnv(node: Node): boolean {
  return (
    node.type === "MemberExpression" &&
    !node.computed &&
    node.object.type === "Identifier" &&
    node.object.name === "process" &&
    node.property.type === "Identifier" &&
    node.property.name === "env"
  )
}

function processEnvKey(target: Node): string | undefined {
  if (target.type !== "MemberExpression" || !isProcessEnv(target.object)) return undefined
  if (target.computed) return stringOf(target.property)
  return target.property.type === "Identifier" ? target.property.name : undefined
}

function factsOf(file: string, source: string): Facts {
  const facts: Facts = {
    spawns: new Map(),
    namespaces: new Set(),
    bindings: new Map(),
    returned: new Map(),
    envKeys: new Set(),
    processEnvAt: [],
    calls: [],
    strings: [],
  }
  const bind = (name: string, value: Value) => {
    facts.bindings.set(name, [...(facts.bindings.get(name) ?? []), value])
  }
  const functions: Array<FunctionNode | ArrowFunctionExpression> = []
  const enter = (fn: FunctionNode | ArrowFunctionExpression) => {
    functions.push(fn)
    if (fn.type === "FunctionDeclaration" && fn.id !== null) bind(fn.id.name, fn)
  }
  const leave = () => {
    functions.pop()
  }
  new Visitor({
    ImportDeclaration(node) {
      if (!CHILD_PROCESS.test(node.source.value)) return
      for (const specifier of node.specifiers) {
        if (specifier.type !== "ImportSpecifier") facts.namespaces.add(specifier.local.name)
        else
          facts.spawns.set(
            specifier.local.name,
            specifier.imported.type === "Identifier"
              ? specifier.imported.name
              : String(specifier.imported.value),
          )
      }
    },
    VariableDeclarator(node) {
      if (node.id.type === "Identifier" && node.init !== null) bind(node.id.name, node.init)
    },
    AssignmentExpression(node) {
      if (node.left.type === "Identifier") bind(node.left.name, node.right)
      const key = processEnvKey(node.left)
      if (key !== undefined) facts.envKeys.add(key)
    },
    FunctionDeclaration: enter,
    "FunctionDeclaration:exit": leave,
    FunctionExpression: enter,
    "FunctionExpression:exit": leave,
    ArrowFunctionExpression: enter,
    "ArrowFunctionExpression:exit": leave,
    ReturnStatement(node) {
      const fn = functions.at(-1)
      if (fn === undefined || node.argument === null) return
      facts.returned.set(fn, [...(facts.returned.get(fn) ?? []), node.argument])
    },
    MemberExpression(node) {
      if (isProcessEnv(node)) facts.processEnvAt.push(node.start)
    },
    CallExpression(node) {
      facts.calls.push(node)
      const key = stringOf(plain(node.arguments[0]))
      if (
        key !== undefined &&
        node.arguments.length >= 2 &&
        SETS_ENV.test(source.slice(node.callee.start, node.callee.end))
      )
        facts.envKeys.add(key)
    },
    Literal(node) {
      if (typeof node.value === "string")
        facts.strings.push({ value: node.value, start: node.start })
    },
  }).visit(parseSync(file, source).program)
  return facts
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

function wordsOf(node: Expression | undefined, facts: Facts): Array<string | undefined> {
  const list = node === undefined ? undefined : unwrap(node)
  if (list?.type !== "ArrayExpression") return []
  return list.elements.map((element) =>
    element === null || element.type === "SpreadElement" ? undefined : textOf(element, facts),
  )
}

function lineWords(node: Expression | undefined, facts: Facts): Array<string | undefined> {
  const line = node === undefined ? undefined : unwrap(node)
  if (line?.type !== "TemplateLiteral" || line.expressions.length === 0)
    return (textOf(line, facts) ?? "").trim().split(/\s+/u).filter(Boolean)
  const head = line.quasis[0]?.value.cooked ?? ""
  const words = head.trim().split(/\s+/u).filter(Boolean)
  return /\s$/u.test(head) ? words : [...words.slice(0, -1), undefined]
}

function spawnedWords(call: CallExpression, facts: Facts): Array<string | undefined> | undefined {
  const { callee } = call
  const first = plain(call.arguments[0])
  const second = plain(call.arguments[1])
  let name: string | undefined
  if (callee.type === "Identifier") name = facts.spawns.get(callee.name)
  else if (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.type === "Identifier" &&
    callee.property.type === "Identifier"
  ) {
    if (facts.namespaces.has(callee.object.name)) name = callee.property.name
    else if (callee.object.name === "Bun" && /^spawn(?:Sync)?$/u.test(callee.property.name))
      return wordsOf(first, facts)
  }
  if (name === "spawn" || name === "spawnSync" || name === "execFile" || name === "execFileSync")
    return [textOf(first, facts), ...wordsOf(second, facts)]
  if (name === "exec" || name === "execSync") return lineWords(first, facts)
  return undefined
}

function gitStartOf(call: CallExpression, facts: Facts): GitStart | undefined {
  const words = spawnedWords(call, facts)
  if (words === undefined) return undefined
  const [first, ...rest] = words
  const assigned: string[] = []
  let command = first
  if (first !== undefined && ENV_COMMAND.test(first)) {
    command = undefined
    for (const word of rest) {
      if (word === undefined) break
      const assignment = ENV_ASSIGNMENT.exec(word)
      if (assignment?.[1] !== undefined) assigned.push(assignment[1])
      else if (!ENV_OPTION.test(word)) {
        command = word
        break
      }
    }
  }
  if (command === undefined || !GIT_COMMAND.test(command)) return undefined
  const options = call.arguments
    .slice(1)
    .map((argument) => objectOf(plain(argument), facts))
    .find((object) => object !== undefined)
  const env = options?.properties.find(
    (property): property is ObjectProperty =>
      property.type === "Property" && keyName(property) === "env",
  )?.value
  return { env, assigned }
}

function envsOf(node: Expression, facts: Facts, seen: ReadonlySet<object> = new Set()): Envs {
  const value = unwrap(node)
  if (seen.has(value)) return undefined
  const next = new Set(seen).add(value)
  const all = (nodes: ReadonlyArray<Expression>): Envs => {
    const each = nodes.map((one) => envsOf(one, facts, next))
    return each.some((envs) => envs === undefined) ? undefined : each.flatMap((envs) => envs ?? [])
  }
  if (value.type === "ObjectExpression") {
    let envs: Array<ReadonlySet<string>> = [new Set()]
    for (const property of value.properties) {
      if (property.type === "SpreadElement") {
        const spread = envsOf(property.argument, facts, next)
        if (spread === undefined) return undefined
        envs = envs.flatMap((env) => spread.map((more) => new Set([...env, ...more])))
      } else {
        const key = keyName(property)
        if (key !== undefined) envs = envs.map((env) => new Set(env).add(key))
      }
    }
    return envs
  }
  if (value.type === "MemberExpression") return isProcessEnv(value) ? [facts.envKeys] : undefined
  if (value.type === "Identifier") {
    const bound = facts.bindings.get(value.name) ?? []
    const values = bound.filter(isNotFunction)
    return bound.length === 0 || values.length < bound.length ? undefined : all(values)
  }
  if (value.type === "AwaitExpression") return envsOf(value.argument, facts, next)
  if (value.type === "CallExpression") {
    const bound =
      (value.callee.type === "Identifier" && facts.bindings.get(value.callee.name)) || []
    if (bound.length === 0)
      return facts.processEnvAt.some((at) => at >= value.start && at < value.end)
        ? [facts.envKeys]
        : undefined
    if (!bound.every(isFunction)) return undefined
    return all(
      bound.flatMap((fn) =>
        fn.type === "ArrowFunctionExpression" && fn.body.type !== "BlockStatement"
          ? [fn.body]
          : (facts.returned.get(fn) ?? []),
      ),
    )
  }
  if (value.type === "LogicalExpression") {
    const left = envsOf(value.left, facts, next)
    const right = envsOf(value.right, facts, next)
    return left === undefined ? right : right === undefined ? left : [...left, ...right]
  }
  if (value.type === "ConditionalExpression") return all([value.consequent, value.alternate])
  return undefined
}

function sandboxProblem(start: GitStart, facts: Facts): string | undefined {
  if (start.env === undefined && start.assigned.length === 0)
    return "starts git with no env: pass `env` with GIT_CONFIG_GLOBAL and GIT_CONFIG_NOSYSTEM set, as Bun.spawn gives a child the environment the process started with, not a test's sandbox"
  const envs = start.env === undefined ? [new Set<string>()] : envsOf(start.env, facts)
  if (envs === undefined)
    return "starts git with an env this file does not show: build it in the file, from an object that holds GIT_CONFIG_GLOBAL and GIT_CONFIG_NOSYSTEM, or from process.env after the file sets them"
  for (const env of envs) {
    const keys = new Set([...env, ...start.assigned])
    const missing = SANDBOX.filter(({ keys: accepted }) => !accepted.some((key) => keys.has(key)))
    if (missing.length > 0)
      return `starts git with an env that sets no ${missing.map(({ need }) => need).join(" and no ")}, so the machine's git config can change what git prints`
  }
  return undefined
}

const lineAt = (source: string, offset: number): number =>
  source.slice(0, offset).split("\n").length

function gitFaultsIn(file: string, source: string, app: boolean): string[] {
  const facts = factsOf(file, source)
  const faults: string[] = []
  if (app)
    for (const call of facts.calls) {
      const start = gitStartOf(call, facts)
      const problem = start === undefined ? undefined : sandboxProblem(start, facts)
      if (problem !== undefined) faults.push(`${file}:${lineAt(source, call.start)}: ${problem}`)
    }
  for (const { value, start } of facts.strings)
    if (WRITES_CONFIG.has(value))
      faults.push(
        `${file}:${lineAt(source, start)}: names git's ${value} config: a test never reads or writes the developer's git config, so write the file GIT_CONFIG_GLOBAL names`,
      )
  return faults.sort()
}

function gitStartsIn(file: string, source: string): number {
  const facts = factsOf(file, source)
  return facts.calls.filter((call) => gitStartOf(call, facts) !== undefined).length
}

describe("git a test starts", () => {
  const SANDBOXED = `{ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }`
  const CP = `import { execFileSync } from "node:child_process"`
  const faults = (source: string, file = "packages/x/y.test.ts") => gitFaultsIn(file, source, true)
  const from = (env: string, before = "") =>
    `${CP}\n${before}\nexecFileSync("git", ["init"], { env: ${env} })`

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
    ]
    for (const source of starts)
      expect(faults(source)).toEqual([
        expect.stringMatching(/^packages\/x\/y\.test\.ts:\d: starts git with no env: pass `env`/u),
      ])
  })

  it("finds no start in a call that does not run git", () => {
    const notStarts = [
      `spawner.spawn("git", ["status"])`,
      `${CP}\nexecFileSync("echo", ["git"])`,
      `${CP}\nexecFileSync(command, ["init"])`,
      `Bun.spawnSync(["gitk", "init"])\nBun.write("git", "x")`,
      `// execFileSync("git", ["init"])\nconst text = 'Bun.spawnSync(["git"])'`,
    ]
    for (const source of notStarts) expect(faults(source)).toEqual([])
  })

  it("passes an env that sets the global and the system config aside, built in the file or taken from process.env after the file sets them", () => {
    const sandboxed = [
      from(SANDBOXED),
      from(`{ ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }`),
      from(`{ HOME: home, GIT_CONFIG_NOSYSTEM: "1" }`),
      from(`{ ["HOME"]: home, "GIT_CONFIG_SYSTEM": "/dev/null" }`),
      from("env", `const env = { ...base, ...${SANDBOXED} }\nconst base = { PATH: "" }`),
      from("gitEnv()", `const gitEnv = () => ({ PATH: "", ...${SANDBOXED} })`),
      from("gitEnv()", `function gitEnv() {\n  return ${SANDBOXED}\n}`),
      from("(env as Record<string, string>)", `let env\nenv = ${SANDBOXED}`),
      from(
        "pick ? a : b",
        `const a = ${SANDBOXED}\nconst b = { HOME: x, GIT_CONFIG_SYSTEM: "/dev/null" }`,
      ),
      from("given ?? process.env", `process.env.HOME = x\nprocess.env.GIT_CONFIG_NOSYSTEM = "1"`),
      from(
        "await Effect.runPromise(spawnEnv(cwd, process.env).pipe(provide))",
        `process.env.GIT_CONFIG_GLOBAL = x\nprocess.env.GIT_CONFIG_SYSTEM = y`,
      ),
      from(
        "process.env",
        `beforeEach(() => {\n  process.env.HOME = x\n  process.env["GIT_CONFIG_GLOBAL"] = "/dev/null"\n  process.env.GIT_CONFIG_NOSYSTEM = "1"\n})`,
      ),
      from(
        "process.env",
        `setEnv("HOME", x)\nenv.set("GIT_CONFIG_GLOBAL", y)\nsetEnv("GIT_CONFIG_NOSYSTEM", "1")`,
      ),
      `${CP}\nexecFileSync("env", ["GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1", "-i", "git", "init"], { cwd: "/tmp" })`,
      `${CP}\nconst opts = { env: ${SANDBOXED} }\nexecFileSync("git", ["init"], opts)`,
      `Bun.spawnSync(["git", "init"], { env: ${SANDBOXED} })`,
    ]
    for (const source of sandboxed) expect(faults(source)).toEqual([])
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
  })

  it("is found when its env is not one the file shows", () => {
    const unseen = [
      from("env"),
      from("process.env.X"),
      from("makeEnv()", `import { makeEnv } from "./env.ts"`),
      from("{ ...given, ...process.env }", `import { given } from "./env.ts"`),
      from("await Effect.runPromise(makeEnv(cwd))"),
      from("env", `const env = ${SANDBOXED}\nenv = fromOutside`),
    ]
    for (const source of unseen)
      expect(faults(source)).toEqual([
        expect.stringMatching(/starts git with an env this file does not show/u),
      ])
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
    ]
    for (const source of named)
      expect(gitFaultsIn("scripts/x.test.ts", source, false)).toEqual([
        expect.stringMatching(/^scripts\/x\.test\.ts:1: names git's --(?:global|system) config:/u),
      ])
    const quoted = `const hint = "call: git config --global --add safe.directory /srv"\nconst b = "--globalx"`
    expect(gitFaultsIn("scripts/x.test.ts", quoted, false)).toEqual([])
  })

  it("is held in every test file of the repo: the app's tests pass a sandboxed env, and none names --global or --system", () => {
    const files = trackedText(ROOT).filter(
      ([file]) => SOURCE_FILE.test(file) && TEST_FILE.test(file),
    )
    const found = files.flatMap(([file, source]) => gitFaultsIn(file, source, APP_TEST.test(file)))
    expect(found).toEqual([])
    for (const folder of ["packages/", "blocks/", "e2e/"])
      expect(
        files.some(([file, source]) => file.startsWith(folder) && gitStartsIn(file, source) > 0),
      ).toBe(true)
  })
})
