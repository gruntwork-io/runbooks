import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { Array as Arr } from "effect"
import { type Expression, type Node, parseSync, Visitor } from "oxc-parser"
import { shrinkOnly } from "@runbooks/core/test-utils/shrinkOnly"
import { productionOf } from "../oxlint-plugin.ts"
import { CHECKED_TEST_SUPPORT } from "../checked-test-support.ts"

const REPO = path.resolve(import.meta.dirname, "../..")
const LIMIT = 300
const MARGIN = 10

const LONGER: Readonly<Record<string, number>> = {
  "packages/app-renderer/src/authView.tsx StateView": 407,
  "packages/app-renderer/src/frame.tsx BlockFrame": 458,
  "packages/app-renderer/src/logs/logView.tsx RunLog": 342,
  "packages/app-renderer/src/plan/viewPlan.tsx ViewPlan": 324,
  "packages/app-renderer/src/returning.ts useReturning": 310,
  "packages/app-renderer/src/sessions/sessionMenu.tsx SessionMenu": 320,
  "packages/app-renderer/src/suggestInput.tsx SuggestInput": 306,
  "packages/core/src/credential/plugin.ts openPluginProvider": 450,
  "packages/core/src/credential/plugin.ts openPluginProvider > Effect.gen": 446,
  "packages/core/src/domain/git/gitCliClient.ts makeGitClient": 419,
  "packages/core/src/domain/gitAuth/provider.ts makeGitProvider": 631,
  "packages/core/src/domain/gitAuth/provider.ts makeGitProvider > (inline)": 630,
  "packages/core/src/domain/gitAuth/provider.ts makeGitProvider > (inline) > Effect.gen": 629,
  "packages/core/src/engine/credentials.ts makeCredentials": 2788,
  "packages/core/src/engine/engine.ts Engine > layer": 1349,
  "packages/core/src/engine/engine.ts Engine > layer > Effect.gen": 1334,
  "packages/core/src/engine/saving.ts makeSaving": 315,
  "packages/core/src/engine/session.ts openSession": 1931,
  "packages/core/src/engine/sessionStore.ts make": 371,
  "packages/platform-node/src/layers/NodePluginProcess.ts start": 408,
  "packages/platform-node/src/layers/NodePluginProcess.ts start > Effect.gen": 399,
}

interface Found {
  readonly file: string
  readonly name: string
  readonly line: number
  readonly length: number
}

interface Held {
  readonly name: string
  readonly start?: number
}

const dotted = (node: Expression): string | undefined => {
  if (node.type === "Identifier") return node.name
  if (node.type !== "MemberExpression" || node.computed) return undefined
  const object = dotted(node.object)
  return object === undefined ? undefined : `${object}.${node.property.name}`
}

const isFunction = (node: Node) =>
  node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression"

function functionsIn(file: string, source: string): ReadonlyArray<Found> {
  const found: Found[] = []
  const held = new Map<number, Held>()
  const around: string[] = []
  const textOf = (node: { readonly start: number; readonly end: number }) =>
    source.slice(node.start, node.end)
  const lineAt = (offset: number) => source.slice(0, offset).split("\n").length

  const enterNamed = (node: Node, id: { readonly name: string } | null) => {
    const name = id?.name ?? held.get(node.start)?.name
    if (name !== undefined) around.push(name)
  }
  const leaveNamed = (node: Node, id: { readonly name: string } | null) => {
    if ((id?.name ?? held.get(node.start)?.name) !== undefined) around.pop()
  }
  const enterFunction = (
    node: Node,
    id: { readonly name: string } | null,
    body: Node | null | undefined,
  ) => {
    const holder = held.get(node.start)
    around.push(id?.name ?? holder?.name ?? "(inline)")
    if (body === null || body === undefined) return
    const line = lineAt(holder?.start ?? node.start)
    found.push({ file, name: around.join(" > "), line, length: lineAt(node.end) - line + 1 })
  }
  const leaveFunction = () => {
    around.pop()
  }

  const { program } = parseSync(file, source)
  new Visitor({
    VariableDeclarator(node) {
      if (node.init !== null && node.id.type === "Identifier")
        held.set(node.init.start, { name: node.id.name })
    },
    AssignmentExpression(node) {
      held.set(node.right.start, { name: textOf(node.left) })
    },
    Property(node) {
      const fromKey = node.method || node.kind !== "init"
      held.set(node.value.start, {
        name: textOf(node.key),
        ...(fromKey ? { start: node.start } : {}),
      })
    },
    MethodDefinition(node) {
      held.set(node.value.start, { name: textOf(node.key), start: node.start })
    },
    PropertyDefinition(node) {
      if (node.value !== null) held.set(node.value.start, { name: textOf(node.key) })
    },
    CallExpression(node) {
      const name = held.get(node.start)?.name ?? dotted(node.callee)
      if (name === undefined) return
      for (const argument of node.arguments)
        if (isFunction(argument)) held.set(argument.start, { name })
    },
    ClassDeclaration: (node) => enterNamed(node, node.id),
    "ClassDeclaration:exit": (node) => leaveNamed(node, node.id),
    ClassExpression: (node) => enterNamed(node, node.id),
    "ClassExpression:exit": (node) => leaveNamed(node, node.id),
    ObjectExpression: (node) => enterNamed(node, null),
    "ObjectExpression:exit": (node) => leaveNamed(node, null),
    FunctionDeclaration: (node) => enterFunction(node, node.id, node.body),
    "FunctionDeclaration:exit": leaveFunction,
    FunctionExpression: (node) => enterFunction(node, node.id, node.body),
    "FunctionExpression:exit": leaveFunction,
    ArrowFunctionExpression: (node) => enterFunction(node, null, node.body),
    "ArrowFunctionExpression:exit": leaveFunction,
  }).visit(program)
  return found
}

function problemsOf(
  functions: ReadonlyArray<Found>,
  numbers: ReadonlyArray<readonly [entry: string, lines: number]>,
): ReadonlyArray<string> {
  const entryOf = ({ file, name }: Found) => `${file} ${name}`
  const listed = new Set(numbers.map(([entry]) => entry))
  const named = Arr.groupBy(functions, entryOf)
  const takeOut = (entry: string, why: string) =>
    `${entry}: ${why}: take the entry out of the list and lower its ceiling.`
  return [
    ...functions
      .filter((one) => one.length > LIMIT && !listed.has(entryOf(one)))
      .map(
        ({ file, line, name, length }) =>
          `${file}:${line}: ${name} is ${length} lines, over the limit of ${LIMIT}: split it. The list of longer functions takes no new entry.`,
      ),
    ...numbers.flatMap(([entry, lines]) => {
      const sharing = named[entry] ?? []
      const [first] = sharing
      if (first !== undefined && sharing.length > 1)
        return [
          `${first.file}: ${sharing.length} functions go by ${first.name}, which is listed as over the limit of ${LIMIT}: ${sharing.map(({ line, length }) => `line ${line} (${length} lines)`).join(", ")}. The entry can't tell them apart: give each a name of its own.`,
        ]
      if (first === undefined || first.length <= LIMIT)
        return [takeOut(entry, `no function of this name is over ${LIMIT} lines`)]
      const is = `${first.file}:${first.line}: ${first.name} is ${first.length} lines`
      if (first.length > lines) return [`${is}, over its number of ${lines}: split it.`]
      if (first.length < lines - MARGIN)
        return [`${is}, under its number of ${lines}: write ${first.length} as its number.`]
      return []
    }),
  ]
}

describe("a function's length", () => {
  it("is at most 300 lines in production code, but for the listed ones", () => {
    const files = [...new Bun.Glob("{packages,blocks}/**/*.{ts,tsx}").scanSync({ cwd: REPO })]
      .filter((file) => productionOf(file) !== undefined && !CHECKED_TEST_SUPPORT.has(file))
      .filter((file) => !file.startsWith("packages/core/src/plugin/generated/"))
      .sort()
    expect(files.length).toBeGreaterThan(400)
    const functions = files.flatMap((file) =>
      functionsIn(file, readFileSync(path.join(REPO, file), "utf8")),
    )
    expect(problemsOf(functions, shrinkOnly(Object.entries(LONGER), 21))).toEqual([])
  })
})
