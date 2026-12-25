import { describe, expect, it } from "bun:test"
import { Arbitrary, Effect, Layer, Predicate } from "effect"
import { blocksOf } from "@runbooks/blocks-core/registry"
import { parseRunbook, writtenProps } from "@runbooks/core/document/parse"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { anyOf, holds, oneOf } from "@runbooks/core/test-utils/holds"
import { testCredentialProviders } from "@runbooks/core/test-utils/TestCredentialProviders"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import {
  makeTestBoilerplate,
  makeTestGitClient,
  makeTestGitHubClient,
  makeTestGitLabClient,
} from "@runbooks/core/test-utils/TestLayer"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import * as registry from "./index.ts"

const RUNBOOK = "/rb/runbook.mdx"

const propsOf = (tag: string) =>
  blocksOf(registry, tag).flatMap((block) =>
    writtenProps(registry, block).flatMap((prop) => (prop.kind === "id" ? [] : [prop.name])),
  )
const TAGS = Object.keys(registry)
const FORMS = TAGS.filter((tag) =>
  blocksOf(registry, tag).some(({ children }) => children?.kind === "yaml"),
)
const RUN_A_COMMAND = TAGS.filter((tag) => propsOf(tag).includes("command"))

/** One for each place in a runbook: the last is the third over again. */
const IDS = ["a", "b", "c-d", "e", "c_d"]

const listOf = <A>(item: Arbitrary.Arbitrary<A>, maxLength: number) =>
  Arbitrary.array(item, { maxLength })
const once = <A>(named: ReadonlyArray<readonly [string, A]>) => [...new Map(named)]

const yaml = anyOf(
  oneOf([
    "a",
    "1",
    "true",
    "~",
    "''",
    "[1, a]",
    "[[1], [2]]",
    "{k: 1}",
    "{k: {j: [1]}}",
    "010",
    "2024-01-02",
    "'{{ .inputs.name }}'",
    "'{{ .outputs.a.out }}'",
  ]),
  oneOf(["1.5", ".inf", "[-.inf]", "{k: .nan}", "1e400", "-0.0", "1e21", "9007199254740993"]),
)

const aSetting = oneOf([
  ["description", "'{{ .inputs.name }}'"],
  ["options", "[a, 1, .inf]"],
  ["order", "2"],
  ["sensitive", "true"],
  ["validations", "[required]"],
  ["x-schema", "{k: string}"],
  ["x-section", "Main"],
  ["x-show-when", "{name: a}"],
] as const)
const anySetting = Arbitrary.all([
  oneOf([
    "description",
    "options",
    "order",
    "prefill",
    "sensitive",
    "validations",
    "x-options",
    "x-prefill",
    "x-schema",
    "x-section",
    "x-sensitive",
    "x-show-when",
    "x-suggest",
  ]),
  yaml,
])

const field = Arbitrary.map(
  Arbitrary.all({
    name: oneOf(["name", "tags", "n", "on", "a.b"]),
    type: oneOf(["string", "int", "float", "bool", "enum", "list", "map", "nope"]),
    preset: listOf(
      Arbitrary.map(yaml, (value) => ["default", value] as const),
      1,
    ),
    settings: listOf(anyOf<readonly [string, string]>(aSetting, aSetting, aSetting, anySetting), 2),
  }),
  ({ name, type, preset, settings }) =>
    [
      `  - name: ${name}`,
      `    type: ${type}`,
      ...once<string>([...preset, ...settings]).map(([key, value]) => `    ${key}: ${value}`),
    ].join("\n"),
)

const form = Arbitrary.map(
  listOf(field, 3),
  (fields) => `\`\`\`yaml\nvariables:\n${fields.join("\n") || "  []"}\n\`\`\``,
)

const text = oneOf([
  "plain",
  "{{ .inputs.name }}",
  "{{ .inputs.tags.env }}",
  "{{ .inputs.gone }}",
  "{{ .outputs.a.out }}",
  "{{ if .inputs.name }}x{{ end }}",
  "{{ if",
  "",
  " ",
  "it's",
  "a\\nb",
  "one\ntwo",
  "\u202e",
])

const written = Arbitrary.map(
  Arbitrary.all([oneOf([0, 0, 0, 1, 1, 1, 2, 3, 4, 5]), text]),
  ([how, value]) =>
    [
      `="${value}"`,
      `={${JSON.stringify(value)}}`,
      `={{ k: ${JSON.stringify(value)} }}`,
      `={[${JSON.stringify(value)}]}`,
      "={1e999}",
      "",
    ].at(how)!,
)

const block = Arbitrary.flatMap(oneOf(TAGS), (tag) => {
  return Arbitrary.map(
    Arbitrary.all([
      listOf(Arbitrary.all([oneOf(propsOf(tag)), written]), 3),
      anyOf<string | undefined | null>(
        oneOf([undefined, undefined, undefined, undefined, undefined, null]),
        form,
        text,
      ),
    ]),
    ([attributes, body]) => {
      const open = [
        `<${tag} id="ID"`,
        ...once(attributes).map(([prop, value]) => `${prop}${value}`),
      ].join(" ")
      if (body === undefined) return `${open} />`
      return body === null ? `${open}>` : `${open}>\n\n${body}\n\n</${tag}>`
    },
  )
})

const inputs = Arbitrary.map(
  Arbitrary.all([oneOf(FORMS), form]),
  ([tag, body]) => `<${tag} id="ID">\n\n${body}\n\n</${tag}>`,
)

const command = Arbitrary.map(
  Arbitrary.all([
    oneOf(RUN_A_COMMAND),
    oneOf([
      'id="ID" title="Run" command="echo out=1" outputs={["out"]}',
      'id="ID" title="Run" command="echo $X" env={{ X: "{{ .inputs.name }}" }}',
    ]),
  ]),
  ([tag, props]) => `<${tag} ${props} />`,
)

const around = oneOf([
  "# Title",
  "- [ ] do it",
  "text `{{ .inputs.name }}`",
  "text {{ .inputs.name }}",
  "| a |\n|---|\n| `{{ .inputs.n }}` |",
  "<b>x</b>",
  "{1 + 1}",
  "[a](b){c}",
  "<!-- c -->",
])

const runbook = Arbitrary.map(
  Arbitrary.all([
    oneOf(["", "", "---\ntitle: x\n---\n\n"]),
    Arbitrary.array(anyOf(around, inputs, inputs, command, block, block, block), {
      minLength: 1,
      maxLength: 5,
    }),
  ]),
  ([frontMatter, parts]) =>
    frontMatter + parts.map((part, at) => part.replace("ID", IDS[at]!)).join("\n\n"),
)

const engineOver = (source: string) =>
  serveEngine({
    registry,
    appVersion: "0.36.0",
    workingFolders: "/work",
    stateFolders: "/state",
    processEnvironment: {},
  }).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        testCredentialProviders({}, []),
        testSettingsStore({}),
        testSessionStore({}),
        makeTestGitClient(),
        makeTestGitHubClient(),
        makeTestGitLabClient(),
        makeTestSpawner(),
        makeTestBoilerplate(),
        Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: source }, ["/work"])),
      ),
    ),
  )

/** What a runbook is read as, but for its hash and the line endings that its code and a TemplateInline keep. */
const read = (source: string) => {
  const parsed = parseRunbook(source, registry, { file: "rb/runbook.mdx", appVersion: "0.36.0" })
  return JSON.stringify(
    parsed._tag === "Invalid" ? parsed : [parsed.document, parsed.texts],
    (key, value: unknown) => {
      if (key === "hash") return undefined
      if (Predicate.isString(value) && ["source", "template", "value"].includes(key))
        return value.replaceAll("\r\n", "\n")
      return value instanceof Map ? [...value] : value
    },
    2,
  )
}

describe("any runbook of the registry's tags and their props", () => {
  it("is refused with a reason, or opens and gives each block's view", () =>
    holds(runbook, { runs: 80, size: 20, least: { opened: 30, refused: 15 } }, (source) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const person = yield* makeInProcessClient("person")
          const open = yield* person.OpenSession({ path: RUNBOOK })
          if (open._tag === "Invalid") {
            for (const { message } of open.errors) expect(message).toMatch(/\w/)
            return "refused"
          }
          const { session, trust, blocks } = open.session
          yield* person.TrustSession({ session, hash: trust.hash })
          yield* person.GetDocument({ session })
          for (const each of blocks) yield* person.GetBlock({ session, block: each.block })
          return blocks.length > 0 ? "opened" : undefined
        }).pipe(Effect.scoped, Effect.provide(engineOver(source))),
      ),
    ))

  it("reads alike with Windows line endings", () =>
    holds(runbook, { runs: 150, size: 20, least: { "of more lines": 120 } }, (source) => {
      expect(read(source.replaceAll("\n", "\r\n"))).toBe(read(source))
      return source.includes("\n") ? "of more lines" : undefined
    }))
})
