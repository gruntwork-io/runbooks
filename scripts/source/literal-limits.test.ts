import { describe, expect, it } from "bun:test"
import path from "node:path"
import { type Expression, parseSync, Visitor } from "oxc-parser"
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

const titleOf = (node: Expression | undefined): string | undefined =>
  node?.type === "Literal" && typeof node.value === "string" ? node.value : undefined

function limitsNamedIn(file: string, source: string, titles: ReadonlyArray<string>): string[] {
  const imported = new Map<string, string>()
  const describes = new Map<string, { start: number; end: number }>()
  const identifiers: Array<{ name: string; start: number }> = []
  const { program } = parseSync(file, source)
  new Visitor({
    ImportDeclaration(node) {
      if (node.importKind === "type" || NOT_THE_CODE.test(node.source.value)) return
      for (const specifier of node.specifiers)
        if (
          specifier.type === "ImportSpecifier" &&
          specifier.importKind !== "type" &&
          CONSTANT.test(specifier.local.name)
        )
          imported.set(specifier.local.name, node.source.value)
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
      identifiers.push({ name: node.name, start: node.start })
    },
  }).visit(program)
  const lineAt = (offset: number) => source.slice(0, offset).split("\n").length
  return titles.flatMap((title) => {
    const range = describes.get(title)
    if (range === undefined) return [`${file}: no describe is titled "${title}"`]
    return identifiers
      .filter(({ name, start }) => imported.has(name) && start >= range.start && start < range.end)
      .map(
        ({ name, start }) =>
          `${file}:${lineAt(start)}: the describe "${title}" uses ${name}, which ${imported.get(name)} exports: write the limit as a literal, as a caller is promised it`,
      )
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
