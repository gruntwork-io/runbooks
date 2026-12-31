import { describe, expect, it, spyOn } from "bun:test"
import path from "node:path"
import { Deferred, Effect, Layer, Redacted, Result, Schema, Stream, Scope } from "effect"
import { RE2JS } from "re2js"
import {
  BlockId,
  defineCredential,
  defineTask,
  type Suggests,
} from "@runbooks/blocks-core/contract"
import type { Registry } from "@runbooks/blocks-core/registry"
import { type FieldValue, MAX_PATTERN_CHARS, templateText } from "@runbooks/blocks-core/form"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import {
  type ConfigError,
  type ConfigWarning,
  MAX_WARNINGS,
} from "@runbooks/core/document/configError"
import { INVISIBLE_CHARACTER } from "@runbooks/core/document/invisible"
import { readBoilerplateFile } from "@runbooks/core/domain/boilerplate/formSpec"
import { MAX_DOCUMENT_PROGRAM } from "@runbooks/core/domain/boilerplate/goRegex"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { DocumentBlock, EngineClient, SessionId } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import {
  cloudFoundOnce,
  testCredentialProviders,
} from "@runbooks/core/test-utils/TestCredentialProviders"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestBoilerplate, makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { asForm, asTask, statusOf } from "@runbooks/core/test-utils/views"
import { inputs } from "./block.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const reader = () => {
  const runs: Array<Record<string, FieldValue>> = []
  const envs: Array<ReadonlyArray<string>> = []
  const echo = defineTask({
    name: "Echo",
    since: "0.1.0",
    class: "task",
    props: Schema.Struct({}),
    children: { kind: "markdown" },
    references: {},
    effects: [],
    outputs: () => ({}),
    run: (_p, input) =>
      Stream.suspend(() => {
        runs.push(
          Object.fromEntries(
            Array.from(input.values, ([name, value]) => [name, Redacted.value(value)]),
          ),
        )
        return Stream.empty
      }),
    instruction: (_p, reads) => [
      {
        kind: "text",
        markdown: Array.from(
          reads.values,
          ([name, value]) => `${name}=${templateText(Redacted.value(value))}`,
        ).join(" "),
      },
    ],
  })
  const fill = defineTask({
    ...echo,
    name: "Fill",
    effects: ["process"],
    ignoredSettings: () => [],
    fields: () =>
      Effect.succeed({
        fields: [
          {
            name: "Org",
            type: "string" as const,
            description: "",
            required: false,
            validations: [],
            sensitive: false,
            locked: false,
            hidden: false,
            suggest: { provider: "cloud", list: "org", value: "id" as const },
          },
        ],
        sections: [],
      }),
    run: (_p, input) =>
      Stream.suspend(() => {
        envs.push(Object.keys(input.env))
        return Stream.empty
      }),
  })
  return { echo, fill, runs, envs }
}

const listRegions = defineTask({
  name: "ListRegions",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  effects: [],
  outputs: () => ({ regions: { sensitive: false }, account: { sensitive: false } }),
  run: () =>
    Stream.make(
      {
        _tag: "Output",
        key: "regions",
        value: '[{"value": "eastus", "label": "East US"}, "westus2"]',
      },
      { _tag: "Output", key: "account", value: "1234" },
    ),
  instruction: () => [],
})

interface Session {
  readonly client: EngineClient
  readonly session: SessionId
  readonly blocks: ReadonlyArray<DocumentBlock>
  readonly warnings: ReadonlyArray<ConfigWarning>
  readonly runs: ReadonlyArray<Record<string, FieldValue>>
  readonly envs: ReadonlyArray<ReadonlyArray<string>>
  readonly shown: (block: string) => Effect.Effect<string | undefined, unknown>
  readonly set: (block: string, values: Record<string, FieldValue>) => Effect.Effect<void, unknown>
  readonly submit: (block: string) => Effect.Effect<unknown, unknown>
  readonly run: (block: string) => Effect.Effect<BlockStatus | undefined, unknown>
  readonly status: (block: string) => Effect.Effect<BlockStatus | undefined, unknown>
  readonly fields: (block: string) => Effect.Effect<ReadonlyArray<unknown>, unknown>
  readonly errors: (block: string) => Effect.Effect<Record<string, string>, unknown>
  readonly trusted: Effect.Effect<void, unknown>
}

const SUGGESTS: Suggests = {
  principal: "account",
  lists: {
    org: { from: "targets", current: { id: "account", name: "account" } },
    team: { from: "targets", under: "org", current: { id: "account" } },
    site: { from: "choices", under: "team" },
    rack: { from: "choices", under: "site", current: { id: "account" } },
  },
}

const SIGN_INS = {
  SignIn: defineCredential({
    ...TOY_REGISTRY.CloudLogin,
    name: "SignIn",
    suggests: () => SUGGESTS,
  }),
  SignInToo: defineCredential({
    ...TOY_REGISTRY.CloudLogin,
    name: "SignInToo",
    suggests: () => SUGGESTS,
  }),
  ElsewhereLogin: defineCredential({
    ...TOY_REGISTRY.CloudLogin,
    name: "ElsewhereLogin",
    provider: "elsewhere",
    suggests: () => ({ lists: { spot: { from: "targets" } } }),
  }),
}

type Served = Layer.Success<ReturnType<typeof serveEngine>> | Scope.Scope

const served = <A, E>(
  program: Effect.Effect<A, E, Served>,
  runbook: string,
  files: Record<string, string>,
  providers = testCredentialProviders({}, []),
  toys: Registry = {},
) => {
  const all = {
    [RUNBOOK]: runbook,
    ...Object.fromEntries(Object.entries(files).map(([file, text]) => [`/rb/${file}`, text])),
  }
  const folders = [
    "/rb",
    ...Object.keys(all).flatMap((file) => {
      const parts = path.posix.dirname(file).split("/")
      return parts
        .map((_, i) => parts.slice(0, i + 1).join("/"))
        .filter((f) => f.startsWith("/rb/"))
    }),
  ]
  return Effect.runPromise(
    Effect.scoped(
      program.pipe(
        Effect.provide(
          serveEngine({
            registry: { ...TOY_REGISTRY, ...SIGN_INS, Inputs: inputs, ...toys },
            appVersion: "0.31.0",
            workingFolders: "/work",
            stateFolders: "/state",
            processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone" },
          }),
        ),
        Effect.provide(providers),
        Effect.provide(testSettingsStore()),
        Effect.provide(makeTestBoilerplate()),
        Effect.provide(makeTestGitClient()),
        Effect.provide(testSessionStore()),
        Effect.provide(makeTestSpawner()),
        Effect.provide(Layer.succeed(FileSystem, testFileSystem(all, folders))),
      ),
    ),
  )
}

const withSession = <A>(
  runbook: string,
  use: (s: Session) => Effect.Effect<A, unknown>,
  files: Record<string, string> = {},
  providers = testCredentialProviders({}, []),
  opens: "trusted" | "untrusted" = "trusted",
): Promise<A> => {
  const { echo, fill, runs, envs } = reader()
  return served(
    Effect.gen(function* () {
      const client = yield* makeInProcessClient("person")
      const opened = yield* client.OpenSession({ path: RUNBOOK })
      if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join())
      const { session, trust } = opened.session
      const trusted = Effect.asVoid(client.TrustSession({ session, hash: trust.hash }))
      if (opens === "trusted") yield* trusted
      const document = yield* client.GetDocument({ session })
      const target = (block: string) => ({ session, block: blockId(block) })
      const view = (block: string) => client.GetBlock(target(block))
      return yield* use({
        client,
        session,
        blocks: document.blocks,
        warnings: document.warnings,
        runs,
        envs,
        trusted,
        shown: (block) =>
          Effect.map(view(block), (shown) => {
            const [part] = asTask(shown).instruction ?? []
            return part?.kind === "text" ? part.markdown : undefined
          }),
        set: (block, values) => Effect.asVoid(client.SetValues({ ...target(block), values })),
        submit: (block) => client.RunBlock(target(block)),
        run: (block) =>
          Effect.andThen(
            client.RunBlock(target(block)),
            Effect.map(client.WaitForBlock({ ...target(block), timeoutMillis: 10_000 }), (ended) =>
              statusOf(ended.block),
            ),
          ),
        status: (block) => Effect.map(view(block), statusOf),
        fields: (block) =>
          Effect.map(Effect.map(view(block), asForm), ({ fields }) =>
            (fields ?? []).map((field) => [field.name, field.value ?? null]),
          ),
        errors: (block) =>
          Effect.map(Effect.map(view(block), asForm), ({ fields }) =>
            Object.fromEntries(
              (fields ?? []).flatMap((field) =>
                field.error === undefined ? [] : [[field.name, field.error]],
              ),
            ),
          ),
      })
    }),
    runbook,
    files,
    providers,
    { Echo: echo, Fill: fill, ListRegions: listRegions },
  )
}

const errorsOf = (blocks: ReadonlyArray<DocumentBlock>): ReadonlyArray<unknown> =>
  blocks.flatMap((block) =>
    block._tag === "Misconfigured"
      ? [
          [
            block.id,
            block.errors.map((e: ConfigError) => [e.code, e.location.span.start.line, e.message]),
          ],
        ]
      : [],
  )

const openErrors = (runbook: string, files: Record<string, string> = {}) =>
  withSession(runbook, (s) => Effect.succeed(errorsOf(s.blocks)), files)

const refusedAt = (runbook: string, files: Record<string, string> = {}) =>
  served(
    Effect.gen(function* () {
      const client = yield* makeInProcessClient("person")
      const opened = yield* client.OpenSession({ path: RUNBOOK })
      return opened._tag === "Invalid"
        ? opened.errors.map((e: ConfigError) => [
            e.code,
            e.location.file,
            e.location.span.start.line,
            e.message,
          ])
        : []
    }),
    runbook,
    files,
  )

const shown = (value: FieldValue) => ({ _tag: "Shown", value })

const fenced = (open: string, yaml: ReadonlyArray<string>) =>
  [open, "```yaml", ...yaml, "```", "</Inputs>"].join("\n")

const CONFIG = fenced('<Inputs id="config">', [
  "variables:",
  "  - name: Region",
  "    default: us-east-1",
  "  - name: Count",
  "    type: int",
  "    default: 3",
])

describe("Inputs", () => {
  it("reads its fields from the YAML inside it, a boilerplate config, in the form's order", async () => {
    const fields = await withSession(
      fenced('<Inputs id="config">', [
        "variables:",
        "  - name: Later",
        "    order: 2",
        "  - name: Region",
        "    type: enum",
        "    options: [us-east-1, eu-west-1]",
        "    default: eu-west-1",
        "  - name: Count",
        "    type: int",
        "    default: 3",
      ]),
      (s) => s.fields("config"),
    )
    expect(fields).toEqual([
      ["Region", shown("eu-west-1")],
      ["Count", shown(3)],
      ["Later", null],
    ])
  })

  it("is misconfigured by a type Boilerplate refuses, at the type's line in its YAML or in its file, saying how to write it", async () => {
    const atType = (errors: ReadonlyArray<unknown>) =>
      (
        errors as ReadonlyArray<readonly [string, ReadonlyArray<readonly [string, number, string]>]>
      ).map(([id, found]) => [id, found.map(([code, line]) => [code, line])])
    const inline = await openErrors(
      fenced('<Inputs id="config">', [
        "variables:",
        "  - name: Region",
        "    type: Enum",
        "    options: [a, b]",
      ]),
    )
    expect(atType(inline)).toEqual([["config", [["badChildren", 5]]]])
    expect(JSON.stringify(inline)).toContain("`enum`")
    const inFile = await openErrors('<Inputs id="config" path="vpc" />', {
      "vpc/boilerplate.yml": "variables:\n  - name: Region\n    type: String\n",
    })
    expect(atType(inFile)).toEqual([["config", [["badProp", 3]]]])
    expect(JSON.stringify(inFile)).toContain("`string`")
  })

  it("reads them from the file its `path` names, or the folder's boilerplate.yml, or else its boilerplate.yaml", async () => {
    const config = "variables:\n  - name: Region\n    default: from-"
    const read = (runbook: string, files: Record<string, string>) =>
      withSession(runbook, (s) => s.fields("config"), files)
    expect(
      await read('<Inputs id="config" path="vars.yml" />', { "vars.yml": `${config}file` }),
    ).toEqual([["Region", shown("from-file")]])
    expect(
      await read('<Inputs id="config" path="vpc" />', {
        "vpc/boilerplate.yml": `${config}yml`,
        "vpc/boilerplate.yaml": `${config}yaml`,
      }),
    ).toEqual([["Region", shown("from-yml")]])
    expect(
      await read('<Inputs id="config" path="vpc/" />', { "vpc/boilerplate.yaml": `${config}yaml` }),
    ).toEqual([["Region", shown("from-yaml")]])
    expect(
      await openErrors('<Inputs id="config" path="vpc" />', { "vpc/other.yml": config }),
    ).toEqual([
      ["config", [["badProp", 1, "There is no boilerplate.yml or boilerplate.yaml in vpc."]]],
    ])
  })

  it("makes each problem in the file its `path` names an error of its own, at its line in that file", async () => {
    const placed = (files: Record<string, string>) =>
      withSession(
        '# Vars\n\n<Inputs id="config" path="vpc" />',
        (s) =>
          Effect.succeed(
            s.blocks.flatMap((block) =>
              block._tag === "Misconfigured"
                ? block.errors.map(({ location: { file, span, prop }, message }) => [
                    file,
                    span.start.line,
                    span.start.column,
                    prop,
                    message,
                  ])
                : [],
            ),
          ),
        files,
      )
    expect(
      await placed({
        "vpc/boilerplate.yml": "variables:\n  - name: a\n    order: x\n  - name: a\n",
      }),
    ).toEqual([
      [
        "/rb/vpc/boilerplate.yml",
        3,
        5,
        "path",
        'The YAML in vpc/boilerplate.yml isn\'t valid: the `order` of the field "a" must be a whole number, such as 2.',
      ],
      [
        "/rb/vpc/boilerplate.yml",
        4,
        5,
        "path",
        'The YAML in vpc/boilerplate.yml isn\'t valid: two fields are named "a": each field needs a name of its own.',
      ],
    ])
    expect(
      await placed({
        "vpc/boilerplate.yml": "variables:\n  - name: a\n    default: x\n    default: again\n",
      }),
    ).toEqual([
      [
        "/rb/vpc/boilerplate.yml",
        4,
        5,
        "path",
        "The YAML in vpc/boilerplate.yml isn't valid: a key appears twice in one map.",
      ],
    ])
    expect(await placed({ "vpc/boilerplate.yml": "loop: &l [*l]\n" })).toEqual([
      [
        "/rb/vpc/boilerplate.yml",
        1,
        11,
        "path",
        "The YAML in vpc/boilerplate.yml isn't valid: An alias names a node that holds it, so the data would hold itself.",
      ],
    ])
  })

  it("starts a text or enum field with the text of the number its `path` file's default is", async () => {
    const [errors, fields] = await withSession(
      '<Inputs id="config" path="vpc" />',
      (s) => Effect.all([Effect.succeed(errorsOf(s.blocks)), s.fields("config")]),
      {
        "vpc/boilerplate.yml": [
          "variables:",
          "  - name: Text",
          "    default: 1_0",
          "  - name: Pick",
          "    type: enum",
          "    options: [010, 020]",
          "    default: 010",
          "  - name: Count",
          "    type: int",
          "    default: 010",
        ].join("\n"),
      },
    )
    expect(errors).toEqual([])
    expect(fields).toEqual([
      ["Text", shown("10")],
      ["Pick", shown("8")],
      ["Count", shown(8)],
    ])
  })

  it("starts a text or enum field of the YAML inside it with the text of a number default", async () => {
    const [errors, fields] = await withSession(
      fenced('<Inputs id="config">', [
        "variables:",
        "  - name: Text",
        "    default: 5",
        "  - name: Pick",
        "    type: enum",
        "    options: [5, 6]",
        "    default: 5",
      ]),
      (s) => Effect.all([Effect.succeed(errorsOf(s.blocks)), s.fields("config")]),
    )
    expect(errors).toEqual([])
    expect(fields).toEqual([
      ["Text", shown("5")],
      ["Pick", shown("5")],
    ])
  })

  it("refuses a number YAML reads as one in `x-options` or a labelled value of its file", async () => {
    const errors = await openErrors('<Inputs id="config" path="vpc" />', {
      "vpc/boilerplate.yml": [
        "variables:",
        "  - { name: Some, type: list, x-options: [010] }",
        "  - { name: Far, type: list, x-options: [1e400] }",
        "  - { name: Pick, type: enum, options: [{ value: 5, label: x }] }",
      ].join("\n"),
    })
    const refused = (line: number, key: string, field: string) => [
      "badProp",
      line,
      `The YAML in vpc/boilerplate.yml isn't valid: each of the \`${key}\` of the field "${field}" must be text, or a map with a \`value\` and a \`label\`.`,
    ]
    expect(errors).toEqual([
      [
        "config",
        [
          refused(2, "x-options", "Some"),
          refused(3, "x-options", "Far"),
          refused(4, "options", "Pick"),
        ],
      ],
    ])
  })

  it("gives a list with `x-options` the text of a number in its default, in its file and its YAML", async () => {
    const lines = [
      "variables:",
      "  - name: Some",
      "    type: list",
      '    x-options: ["10", "20"]',
      "    default: [10]",
    ]
    for (const [runbook, files] of [
      ['<Inputs id="config" path="vpc" />', { "vpc/boilerplate.yml": lines.join("\n") }],
      [fenced('<Inputs id="config">', lines), {}],
    ] as const) {
      const fields = await withSession(runbook, (s) => s.fields("config"), files)
      expect(fields).toEqual([["Some", shown(["10"])]])
    }
  })

  const asksForZ = async (field: ReadonlyArray<string>, condition: string) => {
    const lines = [
      "variables:",
      "  - name: M",
      ...field,
      "  - name: Z",
      "    validations: [required]",
      `    x-show-when: { M: ${condition} }`,
    ]
    const asked: Array<boolean> = []
    for (const [runbook, files] of [
      ['<Inputs id="config" path="vpc" />', { "vpc/boilerplate.yml": lines.join("\n") }],
      [fenced('<Inputs id="config">', lines), {}],
    ] as const) {
      const errors = await withSession(runbook, (s) => s.errors("config"), files)
      asked.push("Z" in errors)
    }
    return asked
  }

  it.each([
    ["9223372036854775807", "9223372036854775807", true],
    ["9007199254740993", "9007199254740993", true],
    ["-9007199254740993", "-9007199254740993", true],
    ["9007199254740993", "9007199254740994", false],
    ["9007199254740993", "9007199254740991", false],
    ["5", '"05"', false],
  ])(
    "meets an `x-show-when` on a float or a list holding %s with %s: %p",
    async (written, condition, met) => {
      for (const field of [
        ["    type: float", `    default: ${written}`],
        ["    type: list", `    default: [${written}]`],
      ])
        expect(await asksForZ(field, condition)).toEqual([met, met])
    },
  )

  it("meets an `x-show-when` on an enum only with the option's own digits", async () => {
    const field = [
      "    type: enum",
      "    options: [9007199254740992, 9007199254740993]",
      "    default: 9007199254740993",
    ]
    expect(await asksForZ(field, "9007199254740993")).toEqual([true, true])
    expect(await asksForZ(field, "9007199254740992")).toEqual([false, false])
  })

  const noted = (runbook: string, files: Record<string, string>) =>
    withSession(
      runbook,
      (s) =>
        Effect.succeed(
          s.warnings.map(({ code, location: { span }, message }) => [
            code,
            span.start.line,
            message,
          ]),
        ),
      files,
    )

  const NUMBERS = [
    "variables:",
    "  - name: Account",
    "    default: 012345678901",
    "  - name: Version",
    "    type: enum",
    "    options: [1.10]",
    "    default: 1.10",
    "  - name: Some",
    "    type: list",
    '    x-options: ["1", "2"]',
    "    default: [1, 2.0]",
    "  - { name: Five, default: 5 }",
    '  - { name: Quoted, default: "010" }',
    "  - { name: Count, type: int, default: 010 }",
    "  - { name: Ratio, type: float, default: 1.10 }",
    "  - { name: Plain, type: list, default: [010] }",
    "  - { name: Secret, default: 1.10, sensitive: true }",
    `  - { name: Long, default: 1.${"0".repeat(70)} }`,
  ]

  const note = (
    before: string,
    line: number,
    name: string,
    written: string,
    number: string,
    quoted = `"${written}"`,
  ) => [
    "numberDefault",
    line,
    `${before} has a number to check: the default of the field "${name}" is written \`${written}\`, which YAML reads as the number ${number}. Write ${quoted} to keep it as written.`,
  ]

  it("warns of a number default whose text isn't as written, at its line in the file its `path` names", async () => {
    const warnings = await noted('<Inputs id="config" path="vpc" />', {
      "vpc/boilerplate.yml": NUMBERS.join("\n"),
    })
    const file = "The YAML in vpc/boilerplate.yml"
    expect(warnings).toEqual([
      note(file, 3, "Account", "012345678901", "12345678901"),
      note(file, 7, "Version", "1.10", "1.1"),
      note(file, 11, "Some", "2.0", "2"),
      note(file, 18, "Long", `1.${"0".repeat(58)}…`, "1", "it in quotes"),
    ])
  })

  it("warns of the same in the YAML inside it, where the number is YAML's", async () => {
    const warnings = await noted(fenced('<Inputs id="config">', NUMBERS), {})
    const inline = "The YAML in <Inputs>"
    expect(warnings).toEqual([
      note(inline, 5, "Account", "012345678901", "12345678901"),
      note(inline, 9, "Version", "1.10", "1.1"),
      note(inline, 13, "Some", "2.0", "2"),
      note(inline, 20, "Long", `1.${"0".repeat(58)}…`, "1", "it in quotes"),
    ])
  })

  it("warns of a number default a text element of a map or a tuple doesn't keep, at its line in the YAML inside it", async () => {
    const warnings = await noted(
      fenced('<Inputs id="config">', [
        "variables:",
        "  - name: Databases",
        "    type: map",
        "    x-schema: { count: int, id: string }",
        "    default:",
        "      prod:",
        "        count: 0x1F",
        "        id: 012345678901",
        "  - name: Endpoint",
        "    type: list",
        '    x-schema: { "0": int, "1": string }',
        "    default:",
        "      - 0x1F",
        "      - 0x1F",
      ]),
      {},
    )
    expect(warnings).toEqual([
      [
        "numberDefault",
        10,
        'The YAML in <Inputs> has a number to check: the default of "id" in "prod" of the field "Databases" is written `012345678901`, which YAML reads as the number 12345678901. Write "012345678901" to keep it as written.',
      ],
      [
        "numberDefault",
        16,
        'The YAML in <Inputs> has a number to check: the default of element 2 of the field "Endpoint" is written `0x1F`, which YAML reads as the number 31. Write "0x1F" to keep it as written.',
      ],
    ])
  })

  it("warns of an `x-schema` element whose type isn't known, at its line in the YAML inside it", async () => {
    const warnings = await noted(
      fenced('<Inputs id="config">', [
        "variables:",
        "  - name: Databases",
        "    type: map",
        "    x-schema:",
        "      size: int",
        "      on: boolean",
        "  - name: Pair",
        "    type: list",
        "    x-schema:",
        '      "0": string',
        '      "1": nope',
      ]),
      {},
    )
    const types = "`string`, `int`, `float`, `bool`, `list`, `map`, `enum`, `number`"
    expect(warnings).toEqual([
      [
        "unknownElementType",
        8,
        `The YAML in <Inputs> has a type to check: the element "on" in the \`x-schema\` of the field "Databases" has the type \`boolean\`, which Runbooks doesn't know, so its values aren't checked: write \`bool\`. The types are ${types}.`,
      ],
      [
        "unknownElementType",
        13,
        `The YAML in <Inputs> has a type to check: the element "1" in the \`x-schema\` of the field "Pair" has the type \`nope\`, which Runbooks doesn't know, so its values aren't checked. The types are ${types}.`,
      ],
    ])
  })

  it("warns of a large number that starts a text field as other text than written, and of nothing written as text", async () => {
    const hex = "0x1234567890abcdef"
    const grouped = "1_000_000_000_000_000_000"
    const read = "1311768467294899695"
    const warnings = await noted('<Inputs id="config" path="vpc" />', {
      "vpc/boilerplate.yml": [
        "variables:",
        `  - { name: Hex, default: ${hex} }`,
        `  - { name: Grouped, default: ${grouped} }`,
        `  - { name: Picked, type: list, x-options: ["${read}"], default: [${hex}] }`,
        `  - { name: Double, default: "${hex}" }`,
        `  - { name: Single, default: '${hex}' }`,
        String.raw`  - { name: Escaped, default: "0x1234567890abcde\x66" }`,
        "  - name: Literal",
        "    default: |",
        `      ${hex}`,
        "  - name: Folded",
        "    default: >",
        `      ${hex}`,
        "  - name: TwoLines",
        `    default: ${hex}`,
        "      and more",
        "  - { name: Date, default: 2001-12-14 }",
        `  - { name: Count, type: int, default: ${hex} }`,
        `  - { name: Plain, type: list, default: [${hex}] }`,
      ].join("\n"),
    })
    const file = "The YAML in vpc/boilerplate.yml"
    expect(warnings).toEqual([
      note(file, 2, "Hex", hex, read),
      note(file, 3, "Grouped", grouped, "1000000000000000000"),
      note(file, 4, "Picked", hex, read),
    ])
  })

  it("keeps the digits of a large whole number in the YAML inside it, and reads 010 there as 10", async () => {
    const exact = "9007199254740993"
    const hex = "0x1234567890abcdef"
    const read = "1311768467294899695"
    const runbook = fenced('<Inputs id="config">', [
      "variables:",
      `  - { name: Text, default: ${exact} }`,
      `  - { name: Hex, default: ${hex} }`,
      `  - { name: TooLarge, type: int, default: ${exact} }`,
      "  - { name: Large, type: int, default: 10000000000000000 }",
      `  - { name: Items, type: list, default: [${exact}, ${hex}] }`,
      `  - { name: Choice, type: enum, options: [${exact}], default: ${exact} }`,
      "  - { name: Ten, default: 010 }",
      `  - { name: Pairs, type: map, default: { ${exact}: ${exact} } }`,
      `  - { name: Picked, type: list, x-options: ["${exact}"], default: [${exact}] }`,
      `  - { name: Last, order: ${exact}, default: a }`,
    ])
    const [fields, errors] = await withSession(runbook, (s) =>
      Effect.all([s.fields("config"), s.errors("config")]),
    )
    expect(fields).toEqual([
      ["Text", shown(exact)],
      ["Hex", shown(read)],
      ["TooLarge", shown(exact)],
      ["Large", shown(10000000000000000)],
      ["Items", shown([Number(exact), Number(hex)])],
      ["Choice", shown(exact)],
      ["Ten", shown("10")],
      ["Pairs", shown({ [exact]: Number(exact) })],
      ["Picked", shown([exact])],
      ["Last", shown("a")],
    ])
    expect(errors).toEqual({ TooLarge: "This number is too large for Runbooks to keep exactly." })
    expect(await noted(runbook, {})).toEqual([
      note("The YAML in <Inputs>", 5, "Hex", hex, read),
      note("The YAML in <Inputs>", 10, "Ten", "010", "10"),
    ])
  })

  it("refuses a large whole number as a `name` or a `description` in the YAML inside it, as it refuses 7", async () => {
    const refusedAs = async (number: string) =>
      JSON.stringify(
        await openErrors(
          fenced('<Inputs id="config">', [
            "variables:",
            `  - { name: ${number} }`,
            `  - { name: Described, description: ${number} }`,
          ]),
        ),
      ).replaceAll(String(Number(number)), "N")
    const seven = await refusedAs("7")
    expect(seven).toContain("name")
    expect(seven).toContain("description")
    expect(await refusedAs("9007199254740993")).toBe(seven)
  })

  it("keeps the digits of a large whole number in the `x-show-when` and the `x-schema` inside it", async () => {
    const runbook = fenced('<Inputs id="config">', [
      "variables:",
      "  - { name: E, type: enum, options: [9007199254740993, b], default: 9007199254740993 }",
      "  - { name: AtE, default: a, x-show-when: { E: 9007199254740993 } }",
      "  - { name: Entry, type: map, x-schema: { 9007199254740993: int } }",
    ])
    expect(await openErrors(runbook)).toEqual([])
    const [fields, view] = await withSession(runbook, (s) =>
      Effect.all([
        s.fields("config"),
        s.client.GetBlock({ session: s.session, block: blockId("config") }),
      ]),
    )
    expect(fields).toContainEqual(["AtE", shown("a")])
    expect(asForm(view).fields?.at(-1)).toHaveProperty("schema", { "9007199254740993": "int" })
  })

  it("keeps the digits of a large whole number in an option's `value` and in `x-options`", () => {
    const { spec } = Result.getOrThrow(
      readBoilerplateFile(
        "boilerplate.yml",
        [
          "variables:",
          "  - { name: E, type: enum, options: [{ value: 9_007_199_254_740_993, label: Large }] }",
          "  - { name: L, type: list, x-options: [9_007_199_254_740_993] }",
        ].join("\n"),
      ),
    )
    for (const field of spec.fields) expect(JSON.stringify(field)).toContain('"9007199254740993"')
    expect(JSON.stringify(spec.fields)).not.toContain("9007199254740992")
  })

  it("starts a float field of the YAML inside it with any whole number, however large", async () => {
    const errors = await withSession(
      fenced('<Inputs id="config">', [
        "variables:",
        "  - { name: Exact, type: float, default: 10000000000000000 }",
        "  - { name: Rounded, type: float, default: 9007199254740993 }",
      ]),
      (s) => s.errors("config"),
    )
    expect(errors).toEqual({})
  })

  it("leaves a number whose text needs an exponent as the number, in its file", () => {
    for (const written of ["0.0000001", "1e21"]) {
      const { spec } = Result.getOrThrow(
        readBoilerplateFile(
          "boilerplate.yml",
          `variables:\n  - { name: Text, default: ${written} }\n`,
        ),
      )
      expect(spec.fields[0]).toHaveProperty("default", Number(written))
    }
  })

  it("reads a number in its `path` file's conditions, choices and schema as it reads the default they are compared with", async () => {
    const [errors, fields] = await withSession(
      '<Inputs id="config" path="vpc" />',
      (s) => Effect.all([Effect.succeed(errorsOf(s.blocks)), s.fields("config")]),
      {
        "vpc/boilerplate.yml": [
          "variables:",
          "  - name: Mode",
          "    type: enum",
          "    options: [010, 020]",
          "    default: 010",
          "  - name: Shown",
          "    default: yes it is",
          "    x-show-when: { Mode: 010 }",
          '  - name: "1_0"',
          "    default: 1_0",
          "  - name: ByName",
          "    default: yes it is",
          "    x-show-when: { 1_0: [1_0] }",
          "  - name: Some",
          "    type: list",
          '    x-options: ["8", 1_0, { value: 0b11, label: Three }]',
          "    default: [010, 1_0, 0b11]",
          "  - name: Picks",
          "    type: enum",
          "    options: [{ value: 1_0, label: Ten }]",
          "    default: 1_0",
          "  - name: Entry",
          "    type: map",
          "    x-schema: { 1_0: int }",
          "    default: { a: { 1_0: 010 } }",
          "  - name: Size",
          "    type: int",
          "    default: 10000000000000000",
          "  - name: AtSize",
          "    default: yes it is",
          "    x-show-when: { Size: 10000000000000000 }",
        ].join("\n"),
      },
    )
    expect(errors).toEqual([])
    expect(fields).toEqual([
      ["Mode", shown("8")],
      ["Shown", shown("yes it is")],
      ["1_0", shown("10")],
      ["ByName", shown("yes it is")],
      ["Some", shown(["8", "10", "3"])],
      ["Picks", shown("10")],
      ["Entry", shown({ a: { 10: 8 } })],
      ["Size", shown(10000000000000000)],
      ["AtSize", shown("yes it is")],
    ])
    const { spec } = Result.getOrThrow(
      readBoilerplateFile(
        "boilerplate.yml",
        "variables:\n  - { name: E, type: map, x-schema: { 1_0: int } }\n",
      ),
    )
    expect(spec.fields[0]).toHaveProperty("schema", { 10: "int" })
  })

  it("is misconfigured by each `{{ }}` with no quotes in the file its `path` names, at its place there", async () => {
    const errors = await openErrors('<Inputs id="config" path="vpc" />', {
      "vpc/boilerplate.yml":
        "variables:\n  - name: Region\n    default: {{ .N }}\n  - name: Zones\n    default: [{{ .M }}]\n",
    })
    const wrong = (line: number, written: string, copy: string, is: string) => [
      "badProp",
      line,
      `The YAML in vpc/boilerplate.yml isn't valid: ${written} \`{{ .${is} }}\` with no quotes, which YAML reads as a map: write it in quotes, as \`${copy}\`.`,
    ]
    expect(errors).toEqual([
      [
        "config",
        [
          wrong(3, 'The `default` of the field "Region" is', 'default: "{{ .N }}"', "N"),
          wrong(5, 'The `default` of the field "Zones" holds', '"{{ .M }}"', "M"),
        ],
      ],
    ])
  })

  it("warns of a setting that does nothing, in its YAML or the file its `path` names, at its line, and shows its form without it", async () => {
    const warned = (runbook: string, files: Record<string, string> = {}) =>
      withSession(
        runbook,
        (s) =>
          Effect.map(s.fields("config"), (fields) => ({
            warnings: s.warnings.map(({ code, location: { file, span, prop }, message }) => [
              code,
              file,
              span.start.line,
              span.start.column,
              prop,
              message,
            ]),
            blocks: s.blocks.map((block) => block._tag),
            fields,
          })),
        files,
      )
    const inline = [
      '<Inputs id="config">',
      "",
      "```yaml",
      "variables:",
      "  - name: Name",
      "    x-schema: { first: string }",
      "```",
      "",
      "</Inputs>",
    ].join("\n")
    expect(await warned(inline)).toEqual({
      warnings: [
        [
          "ignoredSetting",
          RUNBOOK,
          6,
          5,
          "yaml",
          'The YAML in <Inputs> has a setting that does nothing: `x-schema` is only for a list or map field, and "Name" has the type string: remove it.',
        ],
      ],
      blocks: ["Configured"],
      fields: [["Name", null]],
    })
    expect(
      await warned('<Inputs id="config" path="vpc" />', {
        "vpc/boilerplate.yml": "variables:\n  - name: a\n    x-schema-instance-label: Tag\n",
      }),
    ).toEqual({
      warnings: [
        [
          "ignoredSetting",
          "/rb/vpc/boilerplate.yml",
          3,
          5,
          "path",
          'The YAML in vpc/boilerplate.yml has a setting that does nothing: `x-schema-instance-label` is only for a map field, and "a" has the type string: remove it.',
        ],
      ],
      blocks: ["Configured"],
      fields: [["a", null]],
    })
  })

  it("warns of a setting the file holds that does nothing, beside a wrong prop", async () => {
    const warnings = await withSession(
      '<Inputs id="config" path="vpc" prefilledVariables={5} />',
      (s) => Effect.succeed(s.warnings.map(({ code, location }) => [code, location.file])),
      { "vpc/boilerplate.yml": "variables:\n  - name: a\n    x-schema-instance-label: Tag\n" },
    )
    expect(warnings).toEqual([["ignoredSetting", "/rb/vpc/boilerplate.yml"]])
  })

  it("lists a file's first ignored settings, and then one warning that counts the rest", async () => {
    const over = 50
    const yaml = [
      "variables:",
      ...Array.from({ length: MAX_WARNINGS + over }, (_, index) => [
        `  - name: v${index}`,
        "    x-schema: { a: string }",
      ]).flat(),
    ].join("\n")
    const warnings = await withSession(
      '<Inputs id="config" path="vpc" />',
      (s) =>
        Effect.succeed(
          s.warnings.map(({ code, location: { file, span }, message }) => [
            code,
            file,
            span.start.line,
            message,
          ]),
        ),
      { "vpc/boilerplate.yml": yaml },
    )
    expect(warnings.slice(0, MAX_WARNINGS).map(([, , line]) => line)).toEqual(
      Array.from({ length: MAX_WARNINGS }, (_, index) => 3 + 2 * index),
    )
    expect(warnings.slice(MAX_WARNINGS)).toEqual([
      [
        "ignoredSetting",
        "/rb/vpc/boilerplate.yml",
        3 + 2 * MAX_WARNINGS,
        `And ${over} more ignored settings from here on, not listed one by one.`,
      ],
    ])
  })

  it("starts each field `prefilledVariables` names with its value, from the YAML or a file", async () => {
    const prefilled = 'prefilledVariables={{ Region: "eu-west-1", Count: 5 }}'
    expect(
      await withSession(
        CONFIG.replace('<Inputs id="config">', `<Inputs id="config" ${prefilled}>`),
        (s) => s.fields("config"),
      ),
    ).toEqual([
      ["Region", shown("eu-west-1")],
      ["Count", shown(5)],
    ])
    expect(
      await withSession(
        `<Inputs id="config" path="vars.yml" ${prefilled} />`,
        (s) => s.fields("config"),
        { "vars.yml": "variables: [{ name: Region }, { name: Count, type: int }]" },
      ),
    ).toEqual([
      ["Region", shown("eu-west-1")],
      ["Count", shown(5)],
    ])
  })

  it("refuses a `prefilledVariables` name the form lacks", async () => {
    const prefilled = 'prefilledVariables={{ Regoin: "eu-west-1" }}'
    const said =
      'the `prefilledVariables` prop of <Inputs>: "Regoin" is no field of the form (did you mean "Region"?)'
    expect(
      await openErrors(CONFIG.replace('<Inputs id="config">', `<Inputs id="config" ${prefilled}>`)),
    ).toEqual([["config", [["badProp", 1, said]]]])
    expect(
      await openErrors(`<Inputs id="config" path="vars.yml" ${prefilled} />`, {
        "vars.yml": "variables: [{ name: Region }]",
      }),
    ).toEqual([["config", [["badProp", 1, said]]]])
  })

  it("opens at once with a long `prefilledVariables` name beside a long field's, suggesting none", async () => {
    const written = `<Inputs id="config" path="vars.yml" prefilledVariables={{ "${"a".repeat(250_000)}": "v" }} />`
    const vars = (field: string) => ({ "vars.yml": `variables: [{ name: ${field} }]` })
    const started = performance.now()
    const errors = await openErrors(written, vars("b".repeat(100)))
    const refused = await refusedAt(written, vars("b".repeat(250_000)))
    const took = performance.now() - started
    expect(refused).toEqual([
      [
        "nameTooLong",
        "/rb/vars.yml",
        1,
        `The YAML in vars.yml isn't valid: the name of the field "${"b".repeat(60)}…" is 250000 characters long, and can have at most 100.`,
      ],
    ])
    expect(errors).toEqual([
      [
        "config",
        [
          [
            "badProp",
            1,
            `the \`prefilledVariables\` prop of <Inputs>: "${"a".repeat(60)}…" is no field of the form`,
          ],
        ],
      ],
    ])
    expect(took).toBeLessThan(1_000)
  })

  it("refuses a runbook whose field's name has more than 100 characters, at its line, inline and in a file", async () => {
    const yaml = (name: string) => ["variables:", "  - name: Region", `  - name: ${name}`]
    const inline = (name: string) => fenced('<Inputs id="config">', yaml(name))
    const named = '<Inputs id="config" path="vars.yml" />'
    const vars = (name: string) => ({ "vars.yml": yaml(name).join("\n") })
    const [longest, over] = ["n".repeat(100), "n".repeat(101)]
    const problem = `the name of the field "${"n".repeat(60)}…" is 101 characters long, and can have at most 100`
    expect(await openErrors(inline(longest))).toEqual([])
    expect(await openErrors(named, vars(longest))).toEqual([])
    expect(await refusedAt(inline(over))).toEqual([
      [
        "nameTooLong",
        RUNBOOK,
        5,
        `The YAML in <Inputs> isn't valid: ${problem} (at variables.1.name).`,
      ],
    ])
    expect(await refusedAt(named, vars(over))).toEqual([
      ["nameTooLong", "/rb/vars.yml", 3, `The YAML in vars.yml isn't valid: ${problem}.`],
    ])
  })

  it("lists every long name of a refused runbook beside its other errors, and a file's once", async () => {
    const name = (letter: string) => letter.repeat(101)
    const cut = (letter: string) => `${letter.repeat(60)}…`
    const long = "is 101 characters long, and can have at most 100"
    const runbook = [
      `<Note id="${name("i")}" type="info" />`,
      fenced('<Inputs id="inline">', [
        "variables:",
        `  - name: ${name("a")}`,
        `  - name: ${name("b")}`,
      ]),
      '<Inputs id="one" path="vars.yml" />',
      '<Inputs id="two" path="vars.yml" />',
      '<Inputs id="wrong" path={5} />',
    ].join("\n\n")
    const inline = (letter: string, line: number, index: number) => [
      "nameTooLong",
      RUNBOOK,
      line,
      `The YAML in <Inputs> isn't valid: the name of the field "${cut(letter)}" ${long} (at variables.${index}.name).`,
    ]
    const inFile = [
      "nameTooLong",
      "/rb/vars.yml",
      2,
      `The YAML in vars.yml isn't valid: the name of the field "${cut("v")}" ${long}.`,
    ]
    expect(await refusedAt(runbook, { "vars.yml": `variables:\n  - name: ${name("v")}` })).toEqual([
      ["nameTooLong", RUNBOOK, 1, `the id "${cut("i")}" of <Note> ${long}.`],
      inline("a", 6, 0),
      inline("b", 7, 1),
      ["badProp", RUNBOOK, 15, "the `path` prop of <Inputs>: Expected string"],
      inFile,
    ])
  })

  it.each([
    ["two fields of one name", "variables:\n  - name: A\n  - name: A", "two fields are named"],
    ["a setting of a wrong type", "variables:\n  - name: A\n    type: 5", "the `type`"],
    ["YAML that doesn't parse", "variables: [", "isn't valid"],
  ])("shows %s in a named file at each block that names it", async (_, text, problem) => {
    const runbook = [
      '<Inputs id="one" path="vars.yml" />',
      '<Inputs id="two" path="vars.yml" />',
    ].join("\n\n")
    const errors = await openErrors(runbook, { "vars.yml": text })
    const listed = [["badProp", expect.any(Number), expect.stringContaining(problem)]]
    expect(errors).toEqual([
      ["one", listed],
      ["two", listed],
    ])
  })

  it("refuses a long name that a YAML alias gives, in a file and inline", async () => {
    const name = "n".repeat(101)
    const yaml = [`x-long: &long ${name}`, "variables:", "  - name: *long"]
    const problem = `the name of the field "${"n".repeat(60)}…" is 101 characters long, and can have at most 100`
    expect(
      await refusedAt('<Inputs id="config" path="vars.yml" />', { "vars.yml": yaml.join("\n") }),
    ).toEqual([["nameTooLong", "/rb/vars.yml", 3, `The YAML in vars.yml isn't valid: ${problem}.`]])
    expect(await refusedAt(fenced('<Inputs id="config">', yaml))).toEqual([
      [
        "nameTooLong",
        RUNBOOK,
        5,
        `The YAML in <Inputs> isn't valid: ${problem} (at variables.0.name).`,
      ],
    ])
  })

  it("refuses a long name that a YAML merge key gives a field, in a file", async () => {
    const yaml = [`x-base: &base { name: ${"n".repeat(101)} }`, "variables:", "  - <<: *base"]
    expect(
      await refusedAt('<Inputs id="config" path="vars.yml" />', { "vars.yml": yaml.join("\n") }),
    ).toEqual([
      [
        "nameTooLong",
        "/rb/vars.yml",
        1,
        `The YAML in vars.yml isn't valid: the name of the field "${"n".repeat(60)}…" is 101 characters long, and can have at most 100.`,
      ],
    ])
  })

  it("opens a form whose section or column has a name of more than 100 characters", async () => {
    const long = "n".repeat(101)
    const yaml = [
      "variables:",
      "  - name: Users",
      "    type: map",
      `    x-section: ${long}`,
      `    x-schema: { ${long}: string }`,
    ]
    expect(await openErrors(fenced('<Inputs id="config">', yaml))).toEqual([])
    expect(
      await openErrors('<Inputs id="config" path="vars.yml" />', { "vars.yml": yaml.join("\n") }),
    ).toEqual([])
  })

  it("refuses each malformed setting, at its own line, naming the field", async () => {
    const yaml = [
      "variables:",
      "  - name: Region",
      "    order: first",
      "    x-locked: yes",
      "  - name: Region",
    ]
    expect(await openErrors(fenced('<Inputs id="config">', yaml))).toEqual([
      [
        "config",
        [
          [
            "badChildren",
            5,
            'The YAML in <Inputs> isn\'t valid: the `order` of the field "Region" must be a whole number, such as 2 (at variables.0.order).',
          ],
          [
            "badChildren",
            6,
            'The YAML in <Inputs> isn\'t valid: `x-locked` on the field "Region" must be true or false (at variables.0.x-locked).',
          ],
          [
            "badChildren",
            7,
            'The YAML in <Inputs> isn\'t valid: two fields are named "Region": each field needs a name of its own (at variables.1.name).',
          ],
        ],
      ],
    ])
    expect(
      await openErrors('<Inputs id="config" path="vars.yml" />', { "vars.yml": yaml.join("\n") }),
    ).toEqual([
      [
        "config",
        [
          [
            "badProp",
            3,
            'The YAML in vars.yml isn\'t valid: the `order` of the field "Region" must be a whole number, such as 2.',
          ],
          [
            "badProp",
            4,
            'The YAML in vars.yml isn\'t valid: `x-locked` on the field "Region" must be true or false.',
          ],
          [
            "badProp",
            5,
            'The YAML in vars.yml isn\'t valid: two fields are named "Region": each field needs a name of its own.',
          ],
        ],
      ],
    ])
  })

  it("holds each block that reads it while it has a configuration error", async () => {
    const runbook = [
      fenced('<Inputs id="config">', ["variables:", "  - name: Region", "    x-hidden: 1"]),
      '<Echo id="deploy" inputsId="config" />',
    ].join("\n\n")
    await withSession(runbook, (s) =>
      Effect.gen(function* () {
        expect(yield* s.status("config")).toEqual({ _tag: "Misconfigured" })
        expect(yield* s.status("deploy")).toEqual({
          _tag: "Blocked",
          by: [{ _tag: "WaitingFor", block: blockId("config"), capability: "values" }],
        })
        expect(yield* s.client.RunBlock({ session: s.session, block: blockId("deploy") })).toEqual({
          _tag: "Refused",
          reason: {
            _tag: "Blocked",
            by: [{ _tag: "WaitingFor", block: blockId("config"), capability: "values" }],
          },
        })
      }),
    )
  })

  it("takes its YAML or a `path`: one of them, and only the YAML in a fence inside it", async () => {
    const neither =
      "<Inputs> has no YAML inside it: write the form's variables in a ```yaml code fence inside the block, or set `path`, a boilerplate.yml or the folder that holds one."
    expect(await openErrors('<Inputs id="config" />')).toEqual([
      ["config", [["badChildren", 1, neither]]],
    ])
    expect(await openErrors('<Inputs id="config">\nvariables:\n  - name: a\n</Inputs>')).toEqual([
      ["config", [["badChildren", 1, neither]]],
    ])
    expect(
      await openErrors(
        fenced('<Inputs id="config">', ["variables:", "  - name: a", "  b", "    - c"]),
      ),
    ).toEqual([
      [
        "config",
        [["badChildren", 5, "The YAML in <Inputs> isn't valid: the indentation doesn't line up."]],
      ],
    ])
    expect(
      await openErrors(
        CONFIG.replace('<Inputs id="config">', '<Inputs id="config" path="vars.yml">'),
        {
          "vars.yml": "variables: []",
        },
      ),
    ).toEqual([
      [
        "config",
        [
          [
            "badProp",
            1,
            "the `path` prop of <Inputs>: set `path` or write the variables in a ```yaml code fence inside the block, not both",
          ],
        ],
      ],
    ])
    const warnings = await withSession(
      '<Inputs id="config" yaml={{ variables: [] }} path="vars.yml" />',
      (s) => Effect.succeed(s.warnings.map((w) => w.message)),
      { "vars.yml": "variables: [{ name: a }]" },
    )
    expect(warnings).toEqual([
      "<Inputs> takes its YAML only in a ```yaml code fence inside it, so the `yaml` prop is ignored.",
    ])
  })

  it("gives its readers its starting values until its first Submit, then each change, live, and after Undo Submit and a new Submit the changed value", async () => {
    const runbook = [CONFIG, '<Echo id="deploy" inputsId="config" />'].join("\n\n")
    const runs = await withSession(runbook, (s) =>
      Effect.gen(function* () {
        yield* s.run("deploy")
        yield* s.set("config", { Region: "eu-west-1" })
        expect(yield* s.shown("deploy")).toBe("Region=us-east-1 Count=3")
        expect(yield* s.submit("deploy")).toEqual({
          _tag: "Refused",
          reason: { _tag: "Blocked", by: [{ _tag: "Unsubmitted", block: blockId("config") }] },
        })
        expect(yield* s.submit("config")).toEqual({ _tag: "Submitted" })
        expect(yield* s.shown("deploy")).toBe("Region=eu-west-1 Count=3")
        yield* s.set("config", { Region: "ap-south-1" })
        expect(yield* s.shown("deploy")).toBe("Region=ap-south-1 Count=3")
        yield* s.run("deploy")
        yield* s.client.ResetBlock({ session: s.session, block: blockId("config") })
        yield* s.set("config", { Region: "eu-north-1" })
        yield* s.submit("config")
        yield* s.run("deploy")
        return s.runs
      }),
    )
    expect(runs).toEqual([
      { Region: "us-east-1", Count: 3 },
      { Region: "ap-south-1", Count: 3 },
      { Region: "eu-north-1", Count: 3 },
    ])
  })

  it("gives back what was typed and not submitted, once its session closes and opens again", async () => {
    const sent = fenced('<Inputs id="sent">', ["variables:", "  - name: Region"])
    const resumed = await withSession([CONFIG, sent].join("\n\n"), (s) =>
      Effect.gen(function* () {
        const { client, session } = s
        yield* s.set("config", { Region: "eu-west-1", Count: 5 })
        yield* s.set("sent", { Region: "ap-south-1" })
        yield* s.submit("sent")
        yield* client.CloseSession({ session })
        yield* client.ResumeSession({ session })
        return yield* Effect.forEach(["config", "sent"], (id) =>
          Effect.all([s.status(id), s.fields(id)]),
        )
      }),
    )
    const typed = [
      ["Region", shown("eu-west-1")],
      ["Count", shown(5)],
    ]
    expect(resumed).toEqual([
      [{ _tag: "Idle" }, typed],
      [{ _tag: "Done", outcome: "success" }, [["Region", shown("ap-south-1")]]],
    ])
  })

  it("can't be submitted before the runbook is trusted, and gives a task its values once it is", async () => {
    const runbook = `${CONFIG}\n\n<Echo id="deploy" inputsId="config" />`
    const runs = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          const held: BlockStatus = { _tag: "Blocked", by: [{ _tag: "Untrusted" }] }
          expect(yield* s.status("config")).toEqual(held)
          expect(yield* s.submit("config")).toEqual({ _tag: "Refused", reason: held })
          yield* s.trusted
          expect(yield* s.submit("config")).toEqual({ _tag: "Submitted" })
          yield* s.run("deploy")
          return s.runs
        }),
      {},
      undefined,
      "untrusted",
    )
    expect(runs).toEqual([{ Region: "us-east-1", Count: 3 }])
  })

  it("holds a reader on a required field empty to start with until a Submit, then gives it only valid values", async () => {
    const runbook = [
      fenced('<Inputs id="config">', [
        "variables:",
        "  - name: Name",
        "    validations: [required, { type: regex, args: ['^[a-z]+$'] }]",
      ]),
      '<Echo id="deploy" inputsId="config" />',
    ].join("\n\n")
    await withSession(runbook, (s) =>
      Effect.gen(function* () {
        const held: BlockStatus = {
          _tag: "Blocked",
          by: [{ _tag: "WaitingFor", block: blockId("config"), capability: "values" }],
        }
        expect(yield* s.status("deploy")).toEqual(held)
        yield* s.set("config", { Name: "web" })
        expect(yield* s.status("deploy")).toEqual(held)
        expect(yield* s.submit("config")).toEqual({ _tag: "Submitted" })
        expect(yield* s.status("deploy")).toEqual({ _tag: "Idle" })
        expect(yield* s.shown("deploy")).toBe("Name=web")
        yield* s.set("config", { Name: "Not Valid" })
        expect(yield* s.shown("deploy")).toBe("Name=")
        expect(yield* s.status("deploy")).toEqual(held)
      }),
    )
  })

  it("inside a task, is the task's own form: no step, no Submit, its values live", async () => {
    const runbook = [
      '<Echo id="deploy">',
      "",
      fenced('<Inputs id="own">', ["variables:", "  - name: Region", "    default: us-east-1"]),
      "",
      "</Echo>",
      "",
      '<Echo id="later" inputsId="own" />',
    ].join("\n")
    await withSession(runbook, (s) =>
      Effect.gen(function* () {
        const own = s.blocks.find((block) => block.id === "own")
        expect(own).toMatchObject({ class: "form", step: false, nestedIn: 0 })
        yield* s.set("own", { Region: "eu-west-1" })
        expect(yield* s.shown("deploy")).toBe("Region=eu-west-1")
        expect(yield* s.shown("later")).toBe("Region=eu-west-1")
      }),
    )
  })

  it("registers the first of two forms with one id: the second is misconfigured, and readers get the first", async () => {
    const runbook = [
      CONFIG,
      fenced('<Inputs id="config">', ["variables:", "  - name: Other", "    default: x"]),
      '<Echo id="deploy" inputsId="config" />',
    ].join("\n\n")
    await withSession(runbook, (s) =>
      Effect.gen(function* () {
        expect(errorsOf(s.blocks)).toEqual([
          [
            "config",
            [
              [
                "duplicateId",
                12,
                '<Inputs> on line 1 already has the id "config". Each block needs its own id.',
              ],
            ],
          ],
        ])
        expect(yield* s.shown("deploy")).toBe("Region=us-east-1 Count=3")
      }),
    )
  })

  it("fills a default that uses other fields and an output, once the output's block runs, and is submitted before it", async () => {
    const runbook = [
      '<ListRegions id="list_regions" />',
      fenced('<Inputs id="config">', [
        "variables:",
        "  - name: ProjectName",
        "    default: acme",
        "  - name: BucketName",
        '    default: "{{ .ProjectName }}-state"',
        "  - name: AccountAlias",
        '    default: "{{ .ProjectName }}-{{ .outputs.list_regions.account }}"',
      ]),
      '<Echo id="deploy" inputsId="config" />',
    ].join("\n\n")
    const runs = await withSession(runbook, (s) =>
      Effect.gen(function* () {
        expect(yield* s.status("config")).toEqual({ _tag: "Idle" })
        expect(yield* s.submit("config")).toEqual({ _tag: "Submitted" })
        expect(yield* s.status("deploy")).toEqual({
          _tag: "Blocked",
          by: [{ _tag: "WaitingFor", block: blockId("config"), capability: "values" }],
        })
        yield* s.run("list_regions")
        expect(yield* s.shown("deploy")).toBe(
          "ProjectName=acme BucketName=acme-state AccountAlias=acme-1234",
        )
        yield* s.run("deploy")
        return s.runs
      }),
    )
    expect(runs).toEqual([
      { ProjectName: "acme", BucketName: "acme-state", AccountAlias: "acme-1234" },
    ])
  })

  it("takes a dropdown's options from a block's output: it waits for that block, then holds its value among them", async () => {
    const runbook = [
      '<ListRegions id="list_regions" />',
      fenced('<Inputs id="config">', [
        "variables:",
        "  - name: Region",
        "    type: enum",
        '    options: "{{ fromJson .outputs.list_regions.regions }}"',
        "    default: eastus",
      ]),
      '<Echo id="deploy" inputsId="config" />',
    ].join("\n\n")
    await withSession(runbook, (s) =>
      Effect.gen(function* () {
        const region = () =>
          Effect.map(
            s.client.GetBlock({ session: s.session, block: blockId("config") }),
            (view) => asForm(view).fields?.[0],
          )
        expect(yield* s.status("config")).toEqual({
          _tag: "Blocked",
          by: [{ _tag: "WaitingFor", block: blockId("list_regions"), capability: "run" }],
        })
        expect((yield* region())?.unresolved).toEqual([
          "Waits for list_regions to run: the options are its output regions.",
        ])
        yield* s.run("list_regions")
        const listed = yield* region()
        expect(listed).toMatchObject({
          options: ["eastus", "westus2"],
          optionLabels: { eastus: "East US", westus2: "westus2" },
        })
        expect(yield* s.status("config")).toEqual({ _tag: "Idle" })
        yield* s.set("config", { Region: "mars" })
        expect((yield* region())?.error).toBe("Expected one of: eastus, westus2.")
        expect(yield* s.status("config")).toEqual({ _tag: "NeedsInput", fields: ["Region"] })
      }),
    )
  })

  it("is submitted while a field its x-show-when hides waits for its options, and held once it shows", async () => {
    const runbook = [
      '<ListRegions id="list_regions" />',
      fenced('<Inputs id="config">', [
        "variables:",
        "  - name: Cloud",
        "    type: enum",
        "    options: [aws, azure]",
        "    default: aws",
        "  - name: Region",
        "    type: enum",
        '    options: "{{ fromJson .outputs.list_regions.regions }}"',
        "    x-show-when:",
        "      Cloud: [azure]",
      ]),
      '<Echo id="deploy" inputsId="config" />',
    ].join("\n\n")
    await withSession(runbook, (s) =>
      Effect.gen(function* () {
        expect(yield* s.status("config")).toEqual({ _tag: "Idle" })
        expect(yield* s.status("deploy")).toEqual({ _tag: "Idle" })
        yield* s.set("config", { Cloud: "azure" })
        expect(yield* s.status("config")).toEqual({
          _tag: "Blocked",
          by: [{ _tag: "WaitingFor", block: blockId("list_regions"), capability: "run" }],
        })
      }),
    )
  })
})

describe("Inputs length and regex rules", () => {
  const RULES = fenced('<Inputs id="config">', [
    "variables:",
    "  - name: Account",
    "    validations:",
    "      - length(3, 24)",
    '      - regex("^[a-z0-9]+$")',
    "  - name: Vault",
    "    validations:",
    "      - type: regex(`^[a-zA-Z][a-zA-Z0-9-]{1,22}[a-zA-Z0-9]$`)",
    "        message: Key Vault names are 3 to 24 letters, digits and dashes",
    "  - name: Code",
    "    validations:",
    "      - length(3, 3)",
    "      - length( 0 ,256 )",
    "  - name: Note",
    "    validations:",
    "      - length(0, 256)",
    "  - name: Tags",
    "    type: list",
    "    validations:",
    "      - length(1, 2)",
    '      - regex("^[a-z]+$")',
    "  - name: Owners",
    "    type: map",
    "    validations:",
    "      - length(1, 2)",
  ])

  const errorOf = (name: string, value: FieldValue) =>
    withSession(RULES, (s) =>
      Effect.gen(function* () {
        yield* s.set("config", { [name]: value })
        return (yield* s.errors("config"))[name]
      }),
    )

  it("shows the rule a value breaks on its field, in Boilerplate's words, and the rule's own message when it has one", async () => {
    expect(await errorOf("Account", "ab")).toBe("Must be 3 to 24 characters long")
    expect(await errorOf("Account", "a".repeat(25))).toBe("Must be 3 to 24 characters long")
    expect(await errorOf("Account", "My-Account")).toBe("Must match ^[a-z0-9]+$")
    expect(await errorOf("Account", "myaccount01")).toBeUndefined()
    expect(await errorOf("Vault", "-vault")).toBe(
      "Key Vault names are 3 to 24 letters, digits and dashes",
    )
    expect(await errorOf("Vault", "my-vault")).toBeUndefined()
    expect(await errorOf("Code", "ab")).toBe("Must be exactly 3 characters long")
    expect(await errorOf("Note", "a".repeat(257))).toBe("Must be at most 256 characters long")
    expect(await errorOf("Note", "a".repeat(256))).toBeUndefined()
  })

  it("holds the form until each value passes, and gives readers only the values that do", async () => {
    const runbook = [RULES, '<Echo id="deploy" inputsId="config" />'].join("\n\n")
    await withSession(runbook, (s) =>
      Effect.gen(function* () {
        yield* s.set("config", { Account: "ab" })
        expect((yield* s.status("config"))?._tag).toBe("NeedsInput")
        expect(yield* s.submit("config")).toMatchObject({ _tag: "Refused" })
        yield* s.set("config", { Account: "myaccount01" })
        expect(yield* s.submit("config")).toEqual({ _tag: "Submitted" })
        yield* s.set("config", { Account: "My-Account" })
        expect(yield* s.shown("deploy")).toContain("Account=")
        expect(yield* s.shown("deploy")).not.toContain("My-Account")
      }),
    )
  })

  it("counts a length in UTF-8 bytes, as Boilerplate does, a list's items and a map's entries; and checks a regex only against text", async () => {
    expect(await errorOf("Code", "abé")).toBe("Must be exactly 3 characters long")
    expect(await errorOf("Code", "abc")).toBeUndefined()
    expect(await errorOf("Code", "éa")).toBeUndefined()
    expect(await errorOf("Tags", ["a", "b", "c"])).toBe("Must have 1 to 2 items")
    expect(await errorOf("Tags", ["A", "B"])).toBeUndefined()
    expect(await errorOf("Owners", { a: "1", b: "2", c: "3" })).toBe("Must have 1 to 2 entries")
    expect(await errorOf("Owners", { a: "1" })).toBeUndefined()
  })

  it("reads a pattern as Go does: its flags and classes, and a quote or backslash as Boilerplate unquotes it", async () => {
    const yaml = (...rules: ReadonlyArray<string>) =>
      fenced('<Inputs id="config">', [
        "variables:",
        "  - name: X",
        "    validations:",
        ...rules.map((rule) => `      - ${rule}`),
      ])
    const check = (rule: string, value: string) =>
      withSession(yaml(rule), (s) =>
        Effect.gen(function* () {
          yield* s.set("config", { X: value })
          return (yield* s.errors("config"))["X"]
        }),
      )
    expect(await check('regex("(?i)^abc$")', "ABC")).toBeUndefined()
    expect(await check('regex("^[[:alpha:]_]+$")', "ab_C")).toBeUndefined()
    expect(await check('regex("^[[:alpha:]_]+$")', "ab1")).toBeDefined()
    expect(await check('regex("\\Aab\\z")', "ab")).toBeUndefined()
    expect(
      await check('regex("^\\d+ \\"q\\" \\\\\\\\ end$")', String.raw`12 "q" \ end`),
    ).toBeUndefined()
    expect(await check("'regex(`^\"raw\" \\d$`)'", '"raw" 7')).toBeUndefined()
    expect(await check('regex("^\\pL+$")', "héllo")).toBeUndefined()
  })

  it("refuses a rule it can't read, or a pattern Go can't compile, at its own line, saying what is wrong", async () => {
    const refused = (rule: string) =>
      openErrors(
        fenced('<Inputs id="config">', [
          "variables:",
          "  - name: Account",
          "    validations:",
          "      - required",
          `      - ${rule}`,
        ]),
      )
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["'length(1)'", "expected length(min, max)"],
      ["'length(1, 64'", "expected length(min, max)"],
      ["'length(a, 64)'", `min "a" isn't an integer`],
      ["'length(1, 2.5)'", `max "2.5" isn't an integer`],
      ["'length(5, 1)'", "min is more than max"],
      ["'regex(^[a-z]+$)'", "the pattern must be quoted"],
      ['\'regex("a"b")\'', 'the pattern has an unescaped "'],
      ["'regex(\"(?=a)\")'", "invalid or unsupported Perl syntax"],
      ["'regex(\"(\\\\w)\\\\1\")'", "invalid escape sequence"],
      ["'regex(\"[a-z\")'", "the pattern `[a-z`"],
      ["{ type: regex, regex: '(?<!a)b' }", "invalid named capture"],
      ["{ type: regex, regex: 'x{1001}' }", "invalid repeat count"],
      [`{ type: regex, regex: '${"x{1000}".repeat(9)}' }`, "it is too large"],
    ]
    for (const [rule, why] of cases) {
      expect(await refused(rule)).toEqual([
        ["config", [["badChildren", 7, expect.stringContaining(why)]]],
      ])
    }
  })

  it(`refuses a pattern of more than ${MAX_PATTERN_CHARS} characters, naming the limit`, async () => {
    const errors = await openErrors(
      fenced('<Inputs id="config">', [
        "variables:",
        "  - name: Account",
        "    validations:",
        `      - regex("${"a".repeat(MAX_PATTERN_CHARS + 1)}")`,
      ]),
    )
    expect(errors).toEqual([
      ["config", [["badChildren", 6, expect.stringContaining(`${MAX_PATTERN_CHARS}`)]]],
    ])
  })

  it("reads each rule of a boilerplate.yml's `path` file the same, and places a bad one at its line there", async () => {
    const file = [
      "variables:",
      "  - name: Account",
      "    validations:",
      "      - length(3, 24)",
      "      - length(9, 1)",
    ].join("\n")
    expect(
      await openErrors('<Inputs id="config" path="vars.yml" />', { "vars.yml": file }),
    ).toEqual([["config", [["badProp", 5, expect.stringContaining("min is more than max")]]]])
  })
})

describe("Inputs regex rules on a value built to backtrack", () => {
  // RE2 counts no steps, so 200 ms stands for work: a backtracking engine takes seconds on these values.
  const LIMIT_MILLIS = 200
  const HOSTILE: ReadonlyArray<{
    readonly pattern: string
    readonly value: string
    readonly matches: boolean
  }> = [
    { pattern: "^(a+)+$", value: `${"a".repeat(30)}!`, matches: false },
    { pattern: "(a|a)*$", value: `${"a".repeat(30)}!`, matches: true },
    { pattern: "(a|aa)+$", value: `${"a".repeat(5_000)}!`, matches: false },
    { pattern: String.raw`^(\w+\s?)*$`, value: `${"a".repeat(10_000)}!`, matches: false },
    { pattern: "(.*a){20}", value: `${"a".repeat(19)}${"b".repeat(400)}`, matches: false },
  ]

  const form = (pattern: string, withDefault?: string) =>
    fenced('<Inputs id="config">', [
      "variables:",
      "  - name: X",
      ...(withDefault === undefined ? [] : [`    default: "${withDefault}"`]),
      "    validations:",
      `      - regex(\`${pattern}\`)`,
    ])

  for (const { pattern, value, matches } of HOSTILE) {
    const error = matches ? undefined : `Must match ${pattern}`
    const which = `${pattern} against ${value.length} characters`

    it(`opens a form whose default is built to backtrack, in time: ${which}`, async () => {
      const start = performance.now()
      const errors = await withSession(form(pattern, value), (s) => s.errors("config"))
      expect(performance.now() - start).toBeLessThan(LIMIT_MILLIS)
      expect(errors["X"]).toBe(error)
    }, 60_000)

    it(`checks a typed value built to backtrack, in time: ${which}`, async () => {
      const { millis, found } = await withSession(form(pattern), (s) =>
        Effect.gen(function* () {
          const start = performance.now()
          yield* s.set("config", { X: value })
          const errors = yield* s.errors("config")
          return { millis: performance.now() - start, found: errors["X"] }
        }),
      )
      expect(millis).toBeLessThan(LIMIT_MILLIS)
      expect(found).toBe(error)
    }, 60_000)
  }
})

describe("Inputs regex rules compile within the document's budget", () => {
  const compiling = async <A>(run: (compiles: () => number) => Promise<A>): Promise<A> => {
    const compile = spyOn(RE2JS, "compile")
    try {
      return await run(() => compile.mock.calls.length)
    } finally {
      compile.mockRestore()
    }
  }

  const field = (name: string, pattern: string) => [
    `  - name: ${name}`,
    "    validations:",
    `      - regex(\`${pattern}\`)`,
  ]

  it("compiles each distinct pattern once as the document opens, whichever block reads it, and none as values are typed", async () => {
    const runbook = [
      fenced('<Inputs id="inline">', [
        "variables:",
        ...field("A", "^[a-z]+$"),
        ...field("B", "^[0-9]+$"),
        ...field("C", "^[a-z]+$"),
      ]),
      '<Inputs id="filed" path="vars.yml" />',
    ].join("\n\n")
    const file = ["variables:", ...field("D", "^[a-z]+$"), ...field("E", "^[A-Z]+$")].join("\n")
    await compiling((compiles) =>
      withSession(
        runbook,
        (s) =>
          Effect.gen(function* () {
            expect(compiles()).toBe(3)
            for (const value of ["a", "1", "b"]) {
              yield* s.set("inline", { A: value })
              yield* s.errors("inline")
            }
            expect(compiles()).toBe(3)
          }),
        { "vars.yml": file },
      ),
    )
  })

  it("charges a form written in the runbook before one in a file, whichever comes first in the document", async () => {
    const patterns = Array.from({ length: 9 }, (_, i) =>
      `${String.fromCharCode(97 + i)}{1000}`.repeat(8),
    )
    const runbook = [
      '<Inputs id="filed" path="vars.yml" />',
      fenced('<Inputs id="inline">', [
        "variables:",
        ...patterns.slice(0, 8).flatMap((pattern, i) => field(`I${i}`, pattern)),
      ]),
    ].join("\n\n")
    const file = ["variables:", ...field("F", patterns[8]!)].join("\n")
    const blocks = await withSession(runbook, (s) => Effect.succeed(s.blocks), { "vars.yml": file })
    const messagesOf = (id: string) =>
      blocks.flatMap((block) =>
        block._tag === "Misconfigured" && block.id === id ? block.errors.map((e) => e.message) : [],
      )
    expect(messagesOf("inline")).toEqual([])
    expect(messagesOf("filed")).toEqual([expect.stringContaining(`${MAX_DOCUMENT_PROGRAM}`)])
  })

  it("refuses a pattern that would take a document over its budget, naming the field and the budget, and compiles none after it", async () => {
    const patterns = Array.from({ length: 11 }, (_, i) =>
      `${String.fromCharCode(97 + i)}{1000}`.repeat(8),
    )
    const runbook = fenced('<Inputs id="config">', [
      "variables:",
      ...patterns.flatMap((pattern, i) => field(`F${i}`, pattern)),
    ])
    const { found, compiled } = await compiling((compiles) =>
      withSession(runbook, (s) =>
        Effect.succeed({
          found: s.blocks.flatMap((block) => (block._tag === "Misconfigured" ? block.errors : [])),
          compiled: compiles(),
        }),
      ),
    )
    expect(compiled).toBe(9)
    expect(found.map(({ code }) => code)).toEqual(["badChildren", "badChildren", "badChildren"])
    found.forEach(({ message }, i) => {
      expect(message).toContain(`the field "F${8 + i}"`)
      expect(message).toContain(`${MAX_DOCUMENT_PROGRAM}`)
    })
  })
})

describe("Inputs regex rules match each value once, and within a budget of work", () => {
  const matching = async <A>(run: (matched: () => number) => Promise<A>): Promise<A> => {
    const test = spyOn(RE2JS.prototype, "test")
    try {
      return await run(() => test.mock.calls.length)
    } finally {
      test.mockRestore()
    }
  }

  it("matches a default as the form opens, and a typed value as it is set, once each, and again for none however the form is read", async () => {
    const runbook = fenced('<Inputs id="config">', [
      "variables:",
      "  - name: X",
      "    default: abc",
      "    validations:",
      "      - regex(`^[a-z]+$`)",
    ])
    await matching((matched) =>
      withSession(runbook, (s) =>
        Effect.gen(function* () {
          yield* s.fields("config")
          expect(matched()).toBe(1)
          yield* s.set("config", { X: "abcd" })
          expect(matched()).toBe(2)
          yield* s.fields("config")
          yield* s.errors("config")
          yield* s.status("config")
          expect(matched()).toBe(2)
          yield* s.set("config", { X: "abc" })
          yield* s.set("config", { X: "abcd" })
          expect(matched()).toBe(4)
        }),
      ),
    )
  })

  it("refuses to match a value that is too long for the size of its pattern, saying so, where a match would take seconds", async () => {
    // 7,999 instructions, near the 8,192 a pattern may be, and RE2 takes about 6 s on the 100,000 characters below.
    const pattern = "[ab]{1,1000}".repeat(4) + "[bc]"
    const runbook = fenced('<Inputs id="config">', [
      "variables:",
      "  - name: Account",
      "    validations:",
      `      - regex(\`${pattern}\`)`,
    ])
    await withSession(runbook, (s) =>
      Effect.gen(function* () {
        const errorOf = (value: string) =>
          Effect.gen(function* () {
            const start = performance.now()
            yield* s.set("config", { Account: value })
            const error = (yield* s.errors("config"))["Account"]
            return { error, millis: performance.now() - start }
          })
        const short = yield* errorOf(`${"a".repeat(399)}b`)
        expect(short.error).toBeUndefined()
        const long = yield* errorOf("a".repeat(100_000))
        expect(long.error).toBe(`Account is too long to check against ${pattern}`)
        expect(long.millis).toBeLessThan(200)
      }),
    )
  }, 60_000)
})

describe("Inputs' suggestFrom and its fields' x-suggest, as the parser reads them", () => {
  const SIGNED_IN = '<SignIn id="signin" />\n\n<ElsewhereLogin id="elsewhere" />\n\n'
  const FORM_LINE = 5
  const form = (open: string, ...variables: ReadonlyArray<string>) =>
    `${SIGNED_IN}${fenced(open, ["variables:", ...variables])}`
  const found = (runbook: string, files: Record<string, string> = {}) =>
    withSession(
      runbook,
      (s) =>
        Effect.succeed({
          errors: s.blocks.flatMap((block) =>
            block._tag === "Misconfigured" && block.id === "form"
              ? block.errors.map((e: ConfigError) => ({
                  code: e.code,
                  line: e.location.span.start.line,
                  prop: e.location.prop,
                  message: e.message,
                  ...(e.suggestion === undefined ? {} : { suggestion: e.suggestion }),
                }))
              : [],
          ),
          warnings: s.warnings
            .filter((w: ConfigWarning) => w.location.block?.id === "form")
            .map((w: ConfigWarning) => ({
              code: w.code,
              line: w.location.span.start.line,
              prop: w.location.prop,
              message: w.message,
            })),
        }),
      files,
    )
  const subject = (field: string, list: string) =>
    `the field "${field}" suggests from "${list}" in its \`x-suggest\``
  const atSuggestFrom = (message: string, suggestion?: string) => ({
    code: "badProp" as const,
    line: FORM_LINE,
    prop: "suggestFrom",
    message,
    ...(suggestion === undefined ? {} : { suggestion }),
  })

  it("lists a suggestFrom that names no block beside a wrong prop, and says nothing of the fields it did not check", async () => {
    const { errors, warnings } = await found(
      form(
        '<Inputs id="form" suggestFrom={["gone"]} prefilledVariables={5}>',
        "  - name: Rak",
        "    x-suggest: { from: cloud/rak }",
      ),
    )
    expect(errors.map((error) => [error.code, error.prop])).toEqual([
      ["missingReference", "suggestFrom"],
      ["badProp", "prefilledVariables"],
    ])
    expect(warnings).toEqual([])
  })

  it("takes each list the bound sign-in offers: a parent under a level or a choice list, `prefill: current` with its name where the sign-in has one, and who signed in", async () => {
    expect(
      await found(
        form(
          '<Inputs id="form" suggestFrom={["signin", "elsewhere"]}>',
          "  - name: Org",
          "    x-suggest: { from: cloud/org, prefill: current }",
          "  - name: OrgName",
          "    x-suggest: { from: cloud/org, value: name, prefill: current }",
          "  - name: Team",
          '    x-suggest: { from: cloud/team, parent: "{{ .Org }}", prefill: current }',
          "  - name: Typed",
          "  - name: OtherTeam",
          '    x-suggest: { from: cloud/team, parent: "{{ .Typed }}" }',
          "  - name: Rack",
          '    x-suggest: { from: cloud/rack, parent: "{{ .outputs.signin.account }}" }',
          "  - name: Who",
          "    x-suggest: { from: cloud/principal, prefill: current }",
          "  - name: Spot",
          "    type: list",
          "    x-suggest: { from: elsewhere/spot }",
        ),
      ),
    ).toEqual({ errors: [], warnings: [] })
  })

  it("refuses at suggestFrom a list the sign-in doesn't offer, with the nearest, a parent where the list takes none or that reads a sensitive value, and `prefill: current` where the sign-in has no current item or no name of it", async () => {
    const { errors, warnings } = await found(
      form(
        '<Inputs id="form" suggestFrom={["signin", "elsewhere"]}>',
        "  - name: Secret",
        "    sensitive: true",
        "  - name: Copy",
        '    default: "{{ .Secret }}"',
        "  - name: Rak",
        "    x-suggest: { from: cloud/rak }",
        "  - name: Nobody",
        "    x-suggest: { from: elsewhere/principal }",
        "  - name: BuiltIn",
        "    x-suggest: { from: elsewhere/constructor }",
        "  - name: Org",
        '    x-suggest: { from: cloud/org, parent: "{{ .Rak }}" }',
        "  - name: Site",
        '    x-suggest: { from: cloud/site, parent: "{{ .Rak }}" }',
        "  - name: Token",
        '    x-suggest: { from: cloud/rack, parent: "{{ .outputs.signin.token }}" }',
        "  - name: Copied",
        '    x-suggest: { from: cloud/rack, parent: "{{ .Copy }}" }',
        "  - name: Here",
        "    x-suggest: { from: cloud/site, prefill: current }",
        "  - name: TeamName",
        "    x-suggest: { from: cloud/team, value: name, prefill: current }",
      ),
    )
    expect(warnings).toEqual([])
    expect(errors).toEqual([
      atSuggestFrom(
        `${subject("Rak", "cloud/rak")}, but the cloud sign-in block offers no such list. It offers: "cloud/org", "cloud/team", "cloud/site", "cloud/rack", "cloud/principal".`,
        "cloud/rack",
      ),
      atSuggestFrom(
        `${subject("Nobody", "elsewhere/principal")}, but the elsewhere sign-in block offers no such list. It offers: "elsewhere/spot".`,
      ),
      atSuggestFrom(
        `${subject("BuiltIn", "elsewhere/constructor")}, but the elsewhere sign-in block offers no such list. It offers: "elsewhere/spot".`,
      ),
      atSuggestFrom(
        `${subject("Org", "cloud/org")}, with a \`parent\`, but "cloud/org" is a top-level list, which takes none. Remove \`parent\`.`,
      ),
      atSuggestFrom(
        `${subject("Site", "cloud/site")}, with a \`parent\`, but "cloud/site" is read under the sign-in's current team, so it takes none. Remove \`parent\`.`,
      ),
      atSuggestFrom(
        `${subject("Token", "cloud/rack")}, with a \`parent\` that reads \`{{ .outputs.signin.token }}\`, which is sensitive: a sensitive value can't pick what a list suggests.`,
      ),
      atSuggestFrom(
        `${subject("Copied", "cloud/rack")}, with a \`parent\` that reads \`{{ .Copy }}\`, which is sensitive: a sensitive value can't pick what a list suggests.`,
      ),
      atSuggestFrom(
        `${subject("Here", "cloud/site")}, with \`prefill: current\`, but the sign-in has no current item of "cloud/site" to start the field with. Remove \`prefill\`.`,
      ),
      atSuggestFrom(
        `${subject("TeamName", "cloud/team")}, with \`prefill: current\` and \`value: name\`, but the sign-in has the current id of "cloud/team" and no name. Write \`value: id\`.`,
      ),
    ])
  })

  it("warns that a field has no suggestions, and what to write, whose parent reads an item's name, an item of another list or a list, or that suggests who signed in and doesn't start with it", async () => {
    const nothing = (field: string, list: string, above: string, is: string, write: string) => ({
      code: "ignoredSetting" as const,
      line: FORM_LINE,
      prop: "suggestFrom",
      message: `${subject(field, list)}, with a \`parent\` that reads "${above}", which ${is}, so the field has no suggestions. A \`parent\` is the id of an item of "cloud/org". ${write}.`,
    })
    expect(
      await found(
        form(
          '<Inputs id="form" suggestFrom="signin">',
          "  - name: OrgName",
          "    x-suggest: { from: cloud/org, value: name }",
          "  - name: Elsewhere",
          "    x-suggest: { from: elsewhere/org }",
          "  - name: Orgs",
          "    type: list",
          "  - name: ByName",
          '    x-suggest: { from: cloud/team, parent: "{{ .OrgName }}" }',
          "  - name: ByOther",
          '    x-suggest: { from: cloud/team, parent: "{{ .Elsewhere }}" }',
          "  - name: ByList",
          '    x-suggest: { from: cloud/team, parent: "{{ .Orgs }}" }',
          "  - name: Who",
          "    x-suggest: { from: cloud/principal }",
        ),
      ),
    ).toEqual({
      errors: [],
      warnings: [
        {
          code: "ignoredSetting",
          line: FORM_LINE,
          prop: "suggestFrom",
          message: `${subject("Elsewhere", "elsewhere/org")}, but \`suggestFrom\` names no elsewhere sign-in block, so the field has no suggestions.`,
        },
        nothing(
          "ByName",
          "cloud/team",
          "OrgName",
          "takes an item's name",
          "Write `value: id` in that field's `x-suggest`",
        ),
        nothing(
          "ByOther",
          "cloud/team",
          "Elsewhere",
          'suggests from "elsewhere/org"',
          'Name a field that suggests from "cloud/org"',
        ),
        nothing(
          "ByList",
          "cloud/team",
          "Orgs",
          "is a list",
          "Name a string field or an output that holds one",
        ),
        {
          code: "ignoredSetting",
          line: FORM_LINE,
          prop: "suggestFrom",
          message: `${subject("Who", "cloud/principal")}, which is who signed in and has no list, so the field has no suggestions. Write \`prefill: current\` to start a string field with it.`,
        },
      ],
    })
  })

  it("refuses a parent that reads a field neither the form nor a form it reads has, with the nearest, bound or not, and takes one of a form it reads", async () => {
    const above = fenced('<Inputs id="above">', ["variables:", "  - name: Region"])
    const reading = async (more: string, parent: string) =>
      (
        await found(
          `${above}\n\n${form(
            `<Inputs id="form" ${more}>`,
            "  - name: Org",
            "  - name: Team",
            `    x-suggest: { from: cloud/team, parent: "{{ ${parent} }}" }`,
          )}`,
        )
      ).errors.map(({ message, suggestion }) => [message, suggestion])
    const refused = `${subject("Team", "cloud/team")}, with a \`parent\` that reads "Orgg", but no field of this form, or of the forms it reads, has that name.`
    for (const more of ['suggestFrom="signin"', ""])
      expect(await reading(more, ".Orgg")).toEqual([[refused, "Org"]])
    expect(await reading('suggestFrom="signin" inputsId="above"', ".inputs.Region")).toEqual([])
    expect(await reading('suggestFrom="signin"', ".inputs.Region")).toHaveLength(1)
  })

  const formAbove = (id: string, ...variables: ReadonlyArray<string>) =>
    `${fenced(`<Inputs id="${id}">`, ["variables:", ...variables])}\n\n`
  const CHILD = ["  - name: Child", '    x-suggest: { from: cloud/team, parent: "{{ .Org }}" }']
  const UNREAD = "  - nmae: Org"
  const BY_NAME = ["  - name: Org", "    x-suggest: { from: cloud/org, value: name }"]
  const aboutParent = async (more: string, forms: string, ...own: ReadonlyArray<string>) => {
    const { errors, warnings } = await found(
      `${forms}${form(`<Inputs id="form" suggestFrom="signin" ${more}>`, ...own, ...CHILD)}`,
    )
    return [...errors, ...warnings]
      .map(({ message }) => message)
      .filter((message) => message.includes("with a `parent`"))
  }

  it.each([
    ["the form itself has a field it couldn't read", "", "", [UNREAD]],
    ["a form it reads has one", 'inputsId="a"', formAbove("a", UNREAD), []],
    ["a form it reads can't be read", 'inputsId="a"', formAbove("a", "  - ["), []],
    ["a form file it reads can't be read", 'inputsId="a"', '<Inputs id="a" path="gone" />\n\n', []],
    ["`inputsId` names no block", 'inputsId="gone"', "", []],
    ["`inputsId` names no form", 'inputsId="signin"', "", []],
    ["`inputsId` isn't ids", "inputsId={4}", "", []],
  ] as const)("says no field a parent reads is missing when %s", async (_, more, forms, own) => {
    expect(await aboutParent(more, forms, ...own)).toEqual([])
  })

  it("reads a parent's field from the form itself, then from the last form inputsId names, and no further than one it couldn't read", async () => {
    const forms =
      formAbove("a", ...BY_NAME) + formAbove("b", "  - name: Org") + formAbove("c", UNREAD)
    const warned = async (ids: string, ...own: ReadonlyArray<string>) =>
      (await aboutParent(`inputsId={${ids}}`, forms, ...own)).length
    expect(await warned('["b", "a"]')).toBe(1)
    expect(await warned('["a", "b"]')).toBe(0)
    expect(await warned('["a", "b", "a"]')).toBe(0)
    expect(await warned('["b", "a"]', "  - name: Org")).toBe(0)
    expect(await warned('["a", "c"]')).toBe(0)
    expect(await warned('["c", "a"]')).toBe(1)
    expect(await warned('["c"]', ...BY_NAME)).toBe(1)
  })

  it("waits for no block and no form a parent reads, in its YAML and in a file, waits for one a default reads too, and refuses a parent that reads a block the runbook doesn't have", async () => {
    const variables = (from: string, more = "") =>
      [
        "variables:",
        "  - name: Team",
        `    x-suggest: { from: cloud/team, parent: "{{ .outputs.${from}.account }}" }`,
        "  - name: Rack",
        '    x-suggest: { from: cloud/rack, parent: "{{ .inputs.Team }}" }',
        ...(more === "" ? [] : ["  - name: Region", more]),
      ].join("\n")
    const open = '<ListRegions id="regions" />\n\n<Fill id="fill" inputsId="form" />\n\n'
    const LATER = '    options: "{{ fromJson .outputs.regions.account }}"'
    for (const inFile of [false, true])
      for (const [from, more] of [
        ["regions", ""],
        ["regions", `    type: enum\n${LATER}`],
        ["missing", ""],
      ] as const) {
        const yaml = variables(from, more)
        const page = inFile
          ? `${SIGNED_IN}${open}<Inputs id="form" path="vpc" suggestFrom="signin" />`
          : `${SIGNED_IN}${open}${fenced('<Inputs id="form" suggestFrom="signin">', yaml.split("\n"))}`
        const read = await withSession(
          page,
          (s) =>
            Effect.gen(function* () {
              const block = s.blocks.find(({ id }) => id === "form")
              return block?._tag === "Misconfigured"
                ? block.errors.map((e: ConfigError) => e.code)
                : (yield* s.status("form"))?._tag
            }),
          { "vpc/boilerplate.yml": yaml },
        )
        expect(read, `${inFile} ${from} ${more}`).toEqual(
          from === "missing" ? ["missingReference"] : more === "" ? "Idle" : "Blocked",
        )
      }
  })

  it("passes over a `parent` in the file `path` names, though the folder's boilerplate.yml is another", async () => {
    const status = await withSession(
      `${SIGNED_IN}<ListRegions id="regions" />\n\n<Inputs id="form" path="vpc/boilerplate.yaml" suggestFrom="signin" />`,
      (s) => s.status("form"),
      {
        "vpc/boilerplate.yml": "variables:\n  - name: Name",
        "vpc/boilerplate.yaml": [
          "variables:",
          "  - name: Team",
          '    x-suggest: { from: cloud/team, parent: "{{ .outputs.regions.account }}" }',
        ].join("\n"),
      },
    )
    expect(status).toEqual({ _tag: "Idle" })
  })

  it("refuses at suggestFrom an id no block has, with the nearest, a block that isn't a sign-in block, a sign-in block that offers nothing, and two blocks of one provider", async () => {
    const one = async (open: string, before = "") =>
      (await found(`${before}${form(open, "  - name: Org", "    x-suggest: { from: cloud/org }")}`))
        .errors
    const missing = `\`suggestFrom\` on <Inputs id="form">`
    expect(await one('<Inputs id="form" suggestFrom="signn">')).toEqual([
      {
        code: "missingReference",
        line: FORM_LINE,
        prop: "suggestFrom",
        message: `${missing} names "signn", and no block has that id.`,
        suggestion: "signin",
      },
    ])
    const after = (more: string) => more.split("\n").length - 1
    const PLAIN =
      '<CloudLogin id="plain" />\n\n<Note id="note" type="info" />\n\n<SignInToo id="too" />\n\n'
    const KINDS = "A form can suggest from: <SignIn>, <SignInToo>, <ElsewhereLogin>."
    expect(await one('<Inputs id="form" suggestFrom={["note", "plain"]}>', PLAIN)).toEqual([
      {
        ...atSuggestFrom(
          `${missing} names <Note id="note">, which is not a sign-in block. ${KINDS}`,
        ),
        line: FORM_LINE + after(PLAIN),
      },
      {
        ...atSuggestFrom(
          `${missing} names <CloudLogin id="plain">, which offers nothing for a form to suggest. ${KINDS}`,
        ),
        line: FORM_LINE + after(PLAIN),
      },
    ])
    expect(await one('<Inputs id="form" suggestFrom={["signin", "too"]}>', PLAIN)).toEqual([
      {
        ...atSuggestFrom(
          `${missing} names <SignIn id="signin"> and <SignInToo id="too">, which both sign in to cloud. Name one block for each provider.`,
        ),
        line: FORM_LINE + after(PLAIN),
      },
    ])
  })

  it("warns of no field whose provider a named sign-in block has, though it offers nothing, and still warns for an id no block has", async () => {
    const bound = async (suggestFrom: string) =>
      found(
        `<CloudLogin id="plain" />\n\n${fenced(`<Inputs id="form" suggestFrom="${suggestFrom}">`, [
          "variables:",
          "  - name: Org",
          "    x-suggest: { from: cloud/org }",
        ])}`,
      )
    const named = await bound("plain")
    expect(named.errors.map(({ code, message }) => [code, message])).toEqual([
      ["badProp", expect.stringContaining("which offers nothing for a form to suggest")],
    ])
    expect(named.warnings).toEqual([])
    const missing = await bound("plian")
    expect(missing.errors.map(({ code }) => code)).toEqual(["missingReference"])
    expect(missing.warnings.map(({ message }) => message)).toEqual([
      `${subject("Org", "cloud/org")}, but \`suggestFrom\` names no cloud sign-in block, so the field has no suggestions.`,
    ])
  })

  it("says once to name once a block suggestFrom names again and again", async () => {
    for (const times of [2, 3])
      expect(
        await found(
          form(
            `<Inputs id="form" suggestFrom={${JSON.stringify(Array.from({ length: times }, () => "signin"))}}>`,
            "  - name: Org",
            "    x-suggest: { from: cloud/org }",
          ),
        ),
      ).toEqual({
        errors: [
          atSuggestFrom(
            '`suggestFrom` on <Inputs id="form"> names "signin" more than once. Name each block once.',
          ),
        ],
        warnings: [],
      })
  })

  it("names the first ten blocks named more than once, and counts the others, in suggestFrom and in envFrom", async () => {
    const ids = Array.from({ length: 400 }, (_, i) => `b${i}`)
    const twice = JSON.stringify([...ids, ...ids])
    for (const prop of ["suggestFrom", "envFrom"]) {
      const { errors } = await found(`<Fill id="form" ${prop}={${twice}} />`)
      expect(errors.map(({ message }) => message).join("\n")).toContain(
        `names ${ids
          .slice(0, 10)
          .map((id) => `"${id}"`)
          .join(", ")} and 390 others more than once`,
      )
    }
  })

  it("quotes marked and cut what a binding message takes from the runbook", async () => {
    const hostile = `a\u001b\u202E\u200B\n\t${"x".repeat(10_000)}`
    const long = "b".repeat(10_000)
    const longestId = "b".repeat(100)
    const suggesting = (from: string, more = "") =>
      `    x-suggest: { from: ${JSON.stringify(from)}${more} }`
    const cases: ReadonlyArray<readonly [string, string]> = [
      [
        "names no a<U+001B>",
        form(
          '<Inputs id="form" suggestFrom="signin">',
          "  - name: A",
          suggesting(`${hostile}/org`),
        ),
      ],
      [
        "offers no such list",
        form(
          '<Inputs id="form" suggestFrom="signin">',
          "  - name: A",
          suggesting(`cloud/${hostile}`),
        ),
      ],
      [
        "which is sensitive",
        form(
          '<Inputs id="form" suggestFrom="signin">',
          "  - name: Secret",
          "    sensitive: true",
          "  - name: Copy",
          '    default: "{{ .Secret }}"',
          "  - name: A",
          suggesting(
            "cloud/rack",
            `, parent: ${JSON.stringify(`{{\n\t${" ".repeat(10_000)}.Copy }}`)}`,
          ),
        ),
      ],
      [
        "no block has that id",
        form(`<Inputs id="form" suggestFrom="${long}">`, "  - name: A", suggesting("cloud/org")),
      ],
      [
        "more than once",
        form(
          `<Inputs id="form" suggestFrom={["${long}", "${long}"]}>`,
          "  - name: A",
          suggesting("cloud/org"),
        ),
      ],
      [
        "is not a sign-in block",
        `<Note id="${longestId}" type="info" />\n\n${form(`<Inputs id="form" suggestFrom="${longestId}">`, "  - name: A", suggesting("cloud/org"))}`,
      ],
    ]
    for (const [says, runbook] of cases) {
      const { errors, warnings } = await found(runbook)
      const texts = [...errors, ...warnings].flatMap((problem) =>
        Object.values(problem).filter((value) => typeof value === "string"),
      )
      expect(texts.join(" "), says).toContain(says)
      expect(
        texts.filter(
          (text) => text.length > 2_000 || /[\n\r\t]/.test(text) || INVISIBLE_CHARACTER.test(text),
        ),
        says,
      ).toEqual([])
    }
  })

  it("makes no task wait for the sign-in suggestFrom names, and gives its run none of its variables", async () => {
    await withSession(`${SIGNED_IN}<Fill id="fill" suggestFrom="signin" />`, (s) =>
      Effect.gen(function* () {
        expect((yield* s.status("signin"))?._tag).not.toBe("Done")
        expect((yield* s.run("fill"))?._tag).toBe("Done")
        expect(s.envs).toHaveLength(1)
        expect(s.envs[0]?.filter((name) => name.startsWith("CLOUD_"))).toEqual([])
      }),
    )
  })

  it("gives a run none of the variables of a finished sign-in that only suggestFrom names, and all of them when envFrom names it", async () => {
    for (const [props, names] of [
      ['suggestFrom="signin"', []],
      ['suggestFrom="signin" envFrom="signin"', ["CLOUD_TOKEN"]],
    ] as const) {
      const signedIn = Deferred.makeUnsafe<void>()
      await withSession(
        `<SignIn id="signin" />\n\n<Fill id="fill" ${props} />`,
        (s) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(signedIn, undefined)
            const signIn = { session: s.session, block: blockId("signin") }
            yield* s.client.WaitForBlock({ ...signIn, timeoutMillis: 10_000 })
            yield* s.client.ActOnCredential({ ...signIn, action: { _tag: "Confirm" } })
            yield* s.client.WaitForBlock({ ...signIn, timeoutMillis: 10_000 })
            expect((yield* s.status("signin"))?._tag).toBe("Done")
            expect((yield* s.run("fill"))?._tag).toBe("Done")
            expect(s.envs).toHaveLength(1)
            expect(s.envs[0]?.filter((name) => name.startsWith("CLOUD_"))).toEqual([...names])
          }),
        {},
        testCredentialProviders({ cloud: cloudFoundOnce(signedIn) }, []),
      )
    }
  })

  it("warns, as a setting that does nothing, of a field whose provider suggestFrom doesn't bind, at suggestFrom or at the block with none, and of a suggestFrom no field reads", async () => {
    const unbound = (written: string) =>
      `${subject("Spot", "elsewhere/spot")}, but ${written}, so the field has no suggestions.`
    expect(
      await found(
        form(
          '<Inputs id="form" suggestFrom="signin">',
          "  - name: Org",
          "    x-suggest: { from: cloud/org }",
          "  - name: Spot",
          "    x-suggest: { from: elsewhere/spot }",
        ),
      ),
    ).toEqual({
      errors: [],
      warnings: [
        {
          code: "ignoredSetting",
          line: FORM_LINE,
          prop: "suggestFrom",
          message: unbound("`suggestFrom` names no elsewhere sign-in block"),
        },
      ],
    })
    expect(
      await found(
        form('<Inputs id="form">', "  - name: Spot", "    x-suggest: { from: elsewhere/spot }"),
      ),
    ).toEqual({
      errors: [],
      warnings: [
        {
          code: "ignoredSetting",
          line: FORM_LINE,
          prop: undefined,
          message: unbound("the block has no `suggestFrom`"),
        },
      ],
    })
    expect(await found(form('<Inputs id="form" suggestFrom="signin">', "  - name: Plain"))).toEqual(
      {
        errors: [],
        warnings: [
          {
            code: "ignoredSetting",
            line: FORM_LINE,
            prop: "suggestFrom",
            message:
              '`suggestFrom` on <Inputs id="form"> does nothing: none of the block\'s fields has an `x-suggest`. Remove it, or add an `x-suggest` to a field.',
          },
        ],
      },
    )
  })

  it("gives a field's own problem in its YAML at its line, in a fence and in a file, and then checks no binding of a form it couldn't read", async () => {
    const fenceErrors = await found(
      form(
        '<Inputs id="form" suggestFrom="signin">',
        "  - name: Org",
        "    type: int",
        "    x-suggest: { from: cloud/nowhere }",
      ),
    )
    expect(fenceErrors.warnings).toEqual([])
    expect(fenceErrors.errors.map(({ code, line, prop }) => [code, line, prop])).toEqual([
      ["badChildren", FORM_LINE + 5, "yaml"],
    ])
    expect(fenceErrors.errors[0]?.message).toContain(
      '`x-suggest` is only for a string or list field, and "Org" has the type int',
    )
    const fileErrors = await withSession(
      `${SIGNED_IN}<Inputs id="form" path="vpc" suggestFrom="signin" />`,
      (s) =>
        Effect.succeed(
          s.blocks.flatMap((block) =>
            block._tag === "Misconfigured"
              ? block.errors.map((e: ConfigError) => [
                  e.code,
                  e.location.file,
                  e.location.span.start.line,
                  e.location.prop,
                ])
              : [],
          ),
        ),
      {
        "vpc/boilerplate.yml":
          "variables:\n  - name: Org\n    x-suggest:\n      from: cloud/org\n      prefil: current\n",
      },
    )
    expect(fileErrors).toEqual([["badProp", "/rb/vpc/boilerplate.yml", 5, "path"]])
  })

  it("shows a bound field where its suggestions come from, the sign-in block by its id, and a field whose provider isn't bound nothing", async () => {
    const views = await withSession(
      form(
        '<Inputs id="form" suggestFrom="signin">',
        "  - name: Org",
        "    x-suggest: { from: cloud/org, value: name, prefill: current }",
        "  - name: Racks",
        "    type: list",
        '    x-suggest: { from: cloud/rack, parent: "{{ .Org }}" }',
        "  - name: Spot",
        "    x-suggest: { from: elsewhere/spot }",
        "  - name: Plain",
      ),
      (s) =>
        Effect.map(s.client.GetBlock({ session: s.session, block: blockId("form") }), (view) =>
          (asForm(view).fields ?? []).map((field) => [
            field.name,
            "suggest" in field ? field.suggest : undefined,
          ]),
        ),
    )
    expect(views).toEqual([
      ["Org", { block: blockId("signin"), list: "org", value: "name", prefill: "current" }],
      ["Racks", { block: blockId("signin"), list: "rack", value: "id" }],
      ["Spot", undefined],
      ["Plain", undefined],
    ])
  })
})
