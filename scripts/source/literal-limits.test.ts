import { describe, expect, it } from "bun:test"
import path from "node:path"
import { type Expression, type Node, parseSync, Visitor } from "oxc-parser"
import { CHECKED_TEST_SUPPORT } from "../checked-test-support.ts"
import { trackedText } from "./tracked-text.ts"

const ROOT = path.resolve(import.meta.dirname, "../..")

const GIT_CLIENT_TEST = "packages/platform-node/src/layers/GitCliClient.test.ts"

const LITERAL_LIMITS: ReadonlyArray<{ readonly file: string; readonly describes: string[] }> = [
  {
    file: GIT_CLIENT_TEST,
    describes: [
      "GitCliClientLive's deadlines for the gits it runs in a repository",
      "GitCliClientLive's bounds on what a git prints",
    ],
  },
]

const CONSTANT = /^[A-Z][A-Z0-9_]*$/u
const NOT_THE_CODE = /(?:^|\/)test-utils\/|\.test(?:\.|$)|^(?:bun:|node:|effect(?:\/|$))/u

function isCode(file: string, specifier: string): boolean {
  const named = specifier.startsWith(".")
    ? path.posix.join(path.posix.dirname(file), specifier)
    : specifier
  return (
    CHECKED_TEST_SUPPORT.has(named) ||
    CHECKED_TEST_SUPPORT.has(`${named}.ts`) ||
    !NOT_THE_CODE.test(specifier)
  )
}

const titleOf = (node: Expression | undefined): string | undefined =>
  node?.type === "Literal" && typeof node.value === "string" ? node.value : undefined

interface Declared {
  readonly names: ReadonlyArray<string>
  readonly start: number
  readonly end: number
}

interface Reaches {
  readonly text: string
  readonly module: string
  readonly as: string | undefined
}

const nameOfExport = (node: {
  readonly type: string
  readonly name?: string
  readonly value?: unknown
}) =>
  node.type === "Identifier" ? node.name : typeof node.value === "string" ? node.value : undefined

function bindingNames(pattern: Node | null | undefined): string[] {
  if (pattern === null || pattern === undefined) return []
  if (pattern.type === "Identifier") return [pattern.name]
  if (pattern.type === "AssignmentPattern") return bindingNames(pattern.left)
  if (pattern.type === "RestElement") return bindingNames(pattern.argument)
  if (pattern.type === "ArrayPattern") return pattern.elements.flatMap(bindingNames)
  if (pattern.type === "ObjectPattern")
    return pattern.properties.flatMap((property) =>
      bindingNames(property.type === "RestElement" ? property : property.value),
    )
  return []
}

function limitsNamedIn(file: string, source: string, titles: ReadonlyArray<string>): string[] {
  const imported = new Map<string, { module: string; as: string | undefined }>()
  const namespaces = new Map<string, string>()
  const members = new Map<number, { property: string | undefined }>()
  const notNames = new Set<number>()
  const declared: Declared[] = []
  const describes = new Map<string, { start: number; end: number }>()
  const identifiers: Array<{ name: string; start: number }> = []
  const { program } = parseSync(file, source)
  new Visitor({
    ImportDeclaration(node) {
      if (node.importKind === "type" || !isCode(file, node.source.value)) return
      for (const specifier of node.specifiers) {
        if (specifier.type === "ImportNamespaceSpecifier")
          namespaces.set(specifier.local.name, node.source.value)
        if (specifier.type !== "ImportSpecifier" || specifier.importKind === "type") continue
        const name = nameOfExport(specifier.imported)
        if (name !== undefined && CONSTANT.test(name))
          imported.set(specifier.local.name, {
            module: node.source.value,
            as: specifier.local.name === name ? undefined : name,
          })
      }
    },
    MemberExpression(node) {
      if (!node.computed) notNames.add(node.property.start)
      if (node.object.type === "Identifier")
        members.set(node.object.start, {
          property: node.computed
            ? node.property.type === "Literal"
              ? nameOfExport(node.property)
              : undefined
            : nameOfExport(node.property),
        })
    },
    Property(node) {
      if (!node.computed && !node.shorthand) notNames.add(node.key.start)
    },
    CallExpression(node) {
      const [title, body] = node.arguments
      const name =
        title === undefined || title.type === "SpreadElement" ? undefined : titleOf(title)
      if (
        node.callee.type === "Identifier" &&
        node.callee.name === "describe" &&
        name !== undefined
      )
        describes.set(name, { start: body?.start ?? node.start, end: node.end })
    },
    Identifier(node) {
      if (!notNames.has(node.start)) identifiers.push({ name: node.name, start: node.start })
    },
  }).visit(program)
  for (const statement of program.body) {
    const top = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement
    if (top?.type === "VariableDeclaration")
      for (const { id, init } of top.declarations)
        if (init !== null)
          declared.push({ names: bindingNames(id), start: init.start, end: init.end })
    if (top?.type === "FunctionDeclaration" && top.body !== null)
      declared.push({ names: bindingNames(top.id), start: top.body.start, end: top.body.end })
  }
  const lineAt = (offset: number) => source.slice(0, offset).split("\n").length
  const reaches = (name: string, start: number): Reaches | undefined => {
    const direct = imported.get(name)
    if (direct !== undefined) return { text: name, ...direct }
    const module = namespaces.get(name)
    if (module === undefined) return undefined
    const member = members.get(start)
    if (member === undefined) return { text: name, module, as: undefined }
    if (member.property === undefined || CONSTANT.test(member.property))
      return { text: `${name}.${member.property ?? "[...]"}`, module, as: undefined }
    return undefined
  }
  return titles.flatMap((title) => {
    const range = describes.get(title)
    if (range === undefined) return [`${file}: no describe is titled "${title}"`]
    const inside = ({ start }: { start: number }) => start >= range.start && start < range.end
    const derived = new Map<string, Reaches>()
    for (let grown = true; grown;) {
      grown = false
      for (const { names, start, end } of declared) {
        const found = identifiers
          .filter((one) => one.start >= start && one.start < end)
          .map((one) => reaches(one.name, one.start) ?? derived.get(one.name))
          .find((one) => one !== undefined)
        if (found !== undefined)
          for (const name of names)
            if (!derived.has(name)) {
              derived.set(name, found)
              grown = true
            }
      }
    }
    return identifiers.filter(inside).flatMap(({ name, start }) => {
      const direct = reaches(name, start)
      const where = `${file}:${lineAt(start)}: the describe "${title}" uses`
      const rule = "write the limit as a literal, as a caller is promised it"
      if (direct !== undefined)
        return [
          `${where} ${direct.text}, which ${direct.module} exports${direct.as === undefined ? "" : ` as ${direct.as}`}: ${rule}`,
        ]
      const from = derived.get(name)
      return from === undefined
        ? []
        : [`${where} ${name}, which is worked out from ${from.text} of ${from.module}: ${rule}`]
    })
  })
}

describe("a describe that pins the limits a caller is promised", () => {
  const TITLE = "bounds"
  const imports = `import { CLONE_MAX_BYTES } from "@runbooks/core/services/GitClient"\n`

  it("is found with its line when it uses a constant its file imports from the code", () => {
    const source = `${imports}describe("bounds", () => {\n  it("x", () => {\n    expect(CLONE_MAX_BYTES).toBe(1)\n  })\n})\n`
    expect(limitsNamedIn("a.test.ts", source, [TITLE])).toEqual([
      expect.stringMatching(
        /^a\.test\.ts:4: the describe "bounds" uses CLONE_MAX_BYTES, which @runbooks\/core\/services\/GitClient exports:/u,
      ),
    ])
  })

  it("passes a literal, a constant of the test's own, one from test support, and a constant used in another describe", () => {
    const source = [
      imports,
      `import { STOP_WAIT_MS } from "../test-utils/stuckCommand.ts"`,
      `import type { LIMIT } from "@runbooks/core/services/GitClient"`,
      `import { Effect } from "effect"`,
      `const MINUTE = 60_000`,
      `describe("bounds", () => {`,
      `  it("x", () => expect([MINUTE, STOP_WAIT_MS, 65_536]).toEqual([1]))`,
      `})`,
      `describe("other", () => {`,
      `  it("y", () => expect(CLONE_MAX_BYTES).toBe(1))`,
      `})`,
    ].join("\n")
    expect(limitsNamedIn("a.test.ts", source, [TITLE])).toEqual([])
  })

  it("is found when the constant comes from test support that is checked like the code, and not from the rest of it", () => {
    const found = (specifier: string) =>
      limitsNamedIn(
        GIT_CLIENT_TEST,
        `import { LIMIT } from "${specifier}"\ndescribe("bounds", () => {\n  expect(LIMIT).toBe(1)\n})\n`,
        [TITLE],
      )
    for (const specifier of [
      "../test-utils/credentialFake.ts",
      "../test-utils/pluginStub",
      "../test-utils/previewParserUnderNode.ts",
      "../../../ui/src/test-utils/test-dom.ts",
    ])
      expect(found(specifier), specifier).toHaveLength(1)
    expect(found("../test-utils/stuckCommand.ts")).toEqual([])
  })

  it("is found through an import's other name, a namespace import, and a top-level value or function worked out from a limit", () => {
    const GIT_CLIENT = "@runbooks/core/services/GitClient"
    const inDescribe = (head: string, use: string) =>
      `${head}\ndescribe("bounds", () => {\n  it("x", () => {\n    ${use}\n  })\n})\n`
    const found = (source: string) => limitsNamedIn("a.test.ts", source, [TITLE])
    const alias = found(
      inDescribe(`import { CLONE_MAX_BYTES as cap } from "${GIT_CLIENT}"`, "expect(cap).toBe(1)"),
    )
    expect(alias).toEqual([
      expect.stringMatching(
        /^a\.test\.ts:4: the describe "bounds" uses cap, which @runbooks\/core\/services\/GitClient exports as CLONE_MAX_BYTES:/u,
      ),
    ])
    const names = `import * as client from "${GIT_CLIENT}"`
    for (const use of [
      "expect(client.CLONE_MAX_BYTES).toBe(1)",
      `expect(client["CLONE_MAX_BYTES"]).toBe(1)`,
      "expect(client[name]).toBe(1)",
      "expect(Object.values(client)).toEqual([])",
    ])
      expect(found(inDescribe(names, use))).toHaveLength(1)
    const derived = [
      `const MAX = CLONE_MAX_BYTES * 2`,
      `const MAX = { bytes: CLONE_MAX_BYTES }.bytes`,
      `const first = CLONE_MAX_BYTES\nconst MAX = () => first + 1`,
      `function MAX() {\n  return CLONE_MAX_BYTES + 1\n}`,
      `export const MAX = [CLONE_MAX_BYTES]`,
    ]
    for (const head of derived)
      expect(found(inDescribe(`${imports}${head}`, "expect(MAX).toBe(1)"))).toEqual([
        expect.stringMatching(
          /^a\.test\.ts:\d+: the describe "bounds" uses MAX, which is worked out from CLONE_MAX_BYTES of @runbooks\/core\/services\/GitClient:/u,
        ),
      ])
    expect(
      found(inDescribe(`${names}\nconst { CLONE_MAX_BYTES: MAX } = client`, "expect(MAX).toBe(1)")),
    ).toHaveLength(1)
  })

  it("passes a namespace's function, an import under another constant's name, and a value not worked out from a limit", () => {
    const GIT_CLIENT = "@runbooks/core/services/GitClient"
    const source = [
      `import * as client from "${GIT_CLIENT}"`,
      `import { makeClient as MAKE } from "${GIT_CLIENT}"`,
      `const MINUTE = 60_000`,
      `const MAX = MINUTE * 2`,
      `describe("bounds", () => {`,
      `  it("x", () => expect([client.makeClient(), MAKE(), MAX, { CLONE_MAX_BYTES: 1 }.CLONE_MAX_BYTES]).toEqual([]))`,
      `})`,
    ].join("\n")
    expect(limitsNamedIn("a.test.ts", source, [TITLE])).toEqual([])
  })

  it("is found when its describe is gone or renamed", () => {
    expect(limitsNamedIn("a.test.ts", `describe("other", () => {})`, [TITLE])).toEqual([
      `a.test.ts: no describe is titled "bounds"`,
    ])
  })

  it("holds in the describes that name the limits a caller is promised", () => {
    const files = new Map(trackedText(ROOT))
    const found = LITERAL_LIMITS.flatMap(({ file, describes }) =>
      limitsNamedIn(file, files.get(file) ?? "", describes),
    )
    expect(found).toEqual([])
  })
})
