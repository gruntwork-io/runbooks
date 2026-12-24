import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { Predicate } from "effect"
import { type Node, parseSync, Visitor } from "oxc-parser"
import * as registry from "@runbooks/blocks"
import { blocksOf, isAlias, suggestsOf } from "@runbooks/blocks-core/registry"

const REPO = path.resolve(import.meta.dirname, "../..")
const GENERATED = "packages/core/src/plugin/generated/"
const NOT_PRODUCTION = /\.test\.ts$|\/(?:test-utils|integration)\//

const GIT = "git"
const GIT_ITSELF = "packages/core/src/domain/git/"

const strings = (value: unknown): ReadonlyArray<string> =>
  typeof value === "string"
    ? [value]
    : Predicate.isObjectOrArray(value)
      ? Object.values(value).flatMap(strings)
      : []

const signIns = Object.entries(registry).flatMap(([tag, entry]) =>
  isAlias(entry)
    ? []
    : blocksOf(registry, tag).flatMap((block) => (block.class === "credential" ? [block] : [])),
)
const SHOWN = ["AWS", "Azure", "Google Cloud"]
const names = [...new Set(signIns.flatMap(({ scope, provider }) => [scope, provider]))]
const itsOwn = [
  ...new Set(
    signIns.flatMap(({ scope, taskProp, reach, envNames }) => [
      ...strings(taskProp),
      ...strings(reach),
      ...(scope === GIT ? [] : envNames),
    ]),
  ),
]
const lists = signIns.flatMap((block) =>
  Object.keys(suggestsOf(block, {})?.lists ?? {}).map((list) => `${block.scope}/${list}`),
)

const oneOf = (words: ReadonlyArray<string>): string =>
  [...words]
    .sort((a, b) => b.length - a.length)
    .map((word) => RegExp.escape(word))
    .join("|")
const NAMED = new RegExp(`^(${oneOf(names)})$|"(${oneOf(names)})"`, "g")
const LISTED = new RegExp(`(?<![\\w./-])(?:${oneOf(names)})/[\\w-]+`, "g")
const OWN = new RegExp(`(?<![A-Za-z0-9])(?:${oneOf(itsOwn)})(?![a-z])`, "g")
const SAID = new RegExp(`(?<![\\w-])(?:${oneOf(SHOWN)})(?![\\w-])`, "g")

const wordsOf = (text: string, file: string): ReadonlyArray<string> => [
  ...Array.from(text.matchAll(NAMED), ([, whole, quoted]) => whole ?? quoted ?? "").filter(
    (name) => !(name === GIT && file.startsWith(GIT_ITSELF)),
  ),
  ...Array.from(text.matchAll(LISTED), ([list]) => list).filter((list) => !lists.includes(list)),
  ...Array.from(text.matchAll(OWN), ([word]) => word),
  ...Array.from(text.matchAll(SAID), ([shown]) => shown),
]

const wordsIn = (file: string, source: string): ReadonlyArray<string> => {
  const modules = new Set<number>()
  const texts: { readonly start: number; readonly text: string }[] = []
  const from = (node: { readonly source: Node | null }) => {
    if (node.source !== null) modules.add(node.source.start)
  }
  const key = (node: { readonly key: Node; readonly computed: boolean }) => {
    if (!node.computed && node.key.type === "Identifier")
      texts.push({ start: node.key.start, text: node.key.name })
  }
  new Visitor({
    ImportDeclaration: from,
    ExportNamedDeclaration: from,
    ExportAllDeclaration: from,
    Literal: ({ start, value }) => {
      if (typeof value === "string") texts.push({ start, text: value })
    },
    TemplateElement: ({ start, value }) => {
      texts.push({ start, text: value.cooked ?? value.raw })
    },
    Property: key,
    TSPropertySignature: key,
  }).visit(parseSync(file, source).program)
  return texts
    .filter(({ start }) => !modules.has(start))
    .sort((a, b) => a.start - b.start)
    .flatMap(({ start, text }) =>
      wordsOf(text, file).map(
        (word) => `${file}:${source.slice(0, start).split("\n").length} ${word}`,
      ),
    )
}

describe("the words of one sign-in block", () => {
  it("are read from the registry: its scope and provider, the props a task names it by, what it reaches, its variables and its lists", () => {
    expect(names).toEqual(expect.arrayContaining(["aws", "azure", "google", "git"]))
    expect(itsOwn).toEqual(
      expect.arrayContaining([
        "awsAuthId",
        "azureAuthId",
        "googleAuthId",
        "gitAuthId",
        "githubAuthId",
        "tenant",
        "tenants",
        "AZURE_TENANT_",
        "azureTenants",
        "AWS_PROFILE",
        "ARM_CLIENT_SECRET",
        "GOOGLE_APPLICATION_CREDENTIALS",
      ]),
    )
    expect(lists).toEqual(expect.arrayContaining(["aws/region", "azure/tenant", "google/project"]))
  })

  it("are found as a whole text, a key, a quoted word, a list, a word of a sentence and a shown name, and not in a longer word or a module's name", () => {
    const source = [
      'export const a = { scope: "aws", azure: 1, ["google"]: 2 }',
      'export const b = `set x="aws" to ${a.scope}, or "azure"`',
      'export const c = "a tenant is missing: set AZURE_TENANT_ID or tenantId"',
      'export const d = ["awsome", "tenantry", "aws and more"]',
      'import x from "aws"',
      'export * from "google"',
      "interface E { readonly tenants: string }",
      'export const f = "such as aws/region or aws/planet"',
      'export const g = "git"',
      "export const h = `Sign in to AWS first, or to Google Cloud. ${a} Azure`",
      'export const i = "AWSOME, or AWS_CA_BUNDLE, or Google"',
    ].join("\n")
    const found = [
      "1 aws",
      "1 azure",
      "1 google",
      "2 aws",
      "2 azure",
      "3 tenant",
      "3 AZURE_TENANT_ID",
      "3 tenant",
      "7 tenants",
      "8 aws/planet",
    ]
    const shown = ["10 AWS", "10 Google Cloud", "10 Azure"]
    const at = (file: string, lines: ReadonlyArray<string>) =>
      lines.map((line) => `${file}:${line}`)
    const file = "packages/core/src/a.ts"
    expect(wordsIn(file, source)).toEqual(at(file, [...found, "9 git", ...shown]))
    const git = `${GIT_ITSELF}a.ts`
    expect(wordsIn(git, source)).toEqual(at(git, [...found, ...shown]))
  })

  it("are written nowhere in the core, which asks the block for them, but for a list a sign-in offers, as an example", () => {
    const files = [...new Bun.Glob("packages/core/src/**/*.ts").scanSync({ cwd: REPO })]
      .filter((file) => !NOT_PRODUCTION.test(file) && !file.startsWith(GENERATED))
      .sort()
    expect(files.length).toBeGreaterThan(100)
    expect(
      files.flatMap((file) => wordsIn(file, readFileSync(path.join(REPO, file), "utf8"))),
    ).toEqual([])
  })
})
