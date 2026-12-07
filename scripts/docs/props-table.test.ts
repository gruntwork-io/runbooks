import { describe, expect, it } from "bun:test"
import { Effect, Option, Result, Schema, Stream } from "effect"
import {
  defineChooser,
  defineCredential,
  defineDisplay,
  defineForm,
  defineTask,
} from "@runbooks/blocks-core/contract"
import * as registry from "@runbooks/blocks"
import { FieldValue } from "@runbooks/blocks-core/form"
import { SharedProps } from "@runbooks/core/document/document"
import { toyFormSpec } from "@runbooks/core/test-utils/toyRegistry"
import { parsedTable } from "./mdx-table.ts"
import {
  folderOf,
  type PropRow,
  propRows,
  propsTable,
  TABLE_END,
  TABLE_START,
  tableRegion,
  writtenType,
} from "./props-table.ts"

/** A task that runs a process, as Command is: it takes `env` and `envFrom`, and the *AuthId names. */
const deploy = defineTask({
  name: "Deploy",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({
    script: Schema.String.annotate({ description: "The script it runs." }),
    timeoutMs: Schema.optionalKey(
      Schema.Int.check(Schema.isGreaterThan(0)).annotate({
        description: "How long it may run, in milliseconds.",
        default: 60000,
      }),
    ),
    doneMessage: Schema.optionalKey(
      Schema.String.annotate({ description: "What it says once done | in place of Done." }),
    ),
  }),
  children: { kind: "markdown" },
  references: {},
  runbookFiles: () => [],
  provides: ["run", "env"],
  effects: ["process"],
  outputs: () => ({}),
  run: () => Stream.empty,
  instruction: () => [],
  shown: { props: ["doneMessage"] },
})

/** A sign-in block, as AwsAuth is: a title of its own it must have, and a note. */
const signIn = defineCredential({
  name: "SignIn",
  since: "0.1.0",
  class: "credential",
  props: Schema.Struct({
    title: Schema.String.annotate({ description: "Its heading, which it must have." }),
    region: Schema.optionalKey(
      Schema.String.annotate({ description: "The region it signs in to.", default: "us-east-1" }),
    ),
    tab: Schema.optionalKey(
      Schema.Literals(["keys", "sso"]).annotate({ description: "The tab it opens on." }),
    ),
    note: Schema.optionalKey(Schema.String.annotate({ description: "A note." })),
  }),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["env"],
  effects: ["network"],
  scope: "cloud",
  provider: "cloud",
  envNames: ["CLOUD_TOKEN"],
  outputs: () => ({}),
  request: () => ({
    detect: [],
    pins: {},
    requirements: [],
    settings: {},
    methods: Option.none(),
    defaultMethod: Option.none(),
    methodDefaults: {},
  }),
  instruction: () => [],
})

const SRC = "The page it shows."
const OUTPUTS = "The outputs the page sets."

/** A page without outputs: a display block. */
const pageShown = defineDisplay({
  name: "Page",
  since: "0.1.0",
  class: "display",
  props: Schema.Struct({
    src: Schema.String.annotate({ description: SRC }),
    outputs: Schema.optionalKey(
      Schema.Unknown.check(
        Schema.makeFilter((written) => (Array.isArray(written) ? undefined : "a list")),
      ).annotate({ description: OUTPUTS }),
    ),
  }),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: [],
  effects: [],
})

/** A page whose page sets its outputs: a form. */
const pageAsked = defineForm({
  name: "Page",
  since: "0.1.0",
  class: "form",
  props: Schema.Struct({
    src: Schema.String.annotate({ description: SRC }),
    outputs: Schema.Array(Schema.String).annotate({ description: OUTPUTS }),
  }),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["values"],
  effects: [],
  outputs: () => ({}),
  fields: () => Effect.succeed(toyFormSpec([])),
})

/** A chooser, as Iframe is: a page without outputs, a form whose page sets them. */
const page = defineChooser({
  name: "Page",
  since: "0.1.0",
  variants: [pageShown, pageAsked],
  choose: (written) => (Array.isArray(written["outputs"]) ? pageAsked : pageShown),
})

const REGISTRY = {
  Deploy: deploy,
  SignIn: signIn,
  Page: page,
  Ship: { name: "Ship", since: "0.1.0", of: "Deploy", locked: { script: "ship.sh" } },
}

/** The rows `tag`'s table has, or the test fails with its problems. */
const rowsOf = (from: Parameters<typeof propRows>[0], tag: string): ReadonlyArray<PropRow> => {
  const rows = propRows(from, tag)
  if (Result.isFailure(rows)) throw new Error(JSON.stringify(rows.failure))
  return rows.success
}

const row = (rows: ReadonlyArray<PropRow>, name: string) => rows.find((r) => r.name === name)

describe("propRows", () => {
  it("lists a task's id and required props first, then its own props, the shared props it takes and the deprecated names it reads", () => {
    const rows = rowsOf(REGISTRY, "Deploy")
    expect(rows.map((r) => r.name)).toEqual([
      "id",
      "script",
      "timeoutMs",
      "doneMessage",
      "title",
      "description",
      "autoCollapse",
      "inputsId",
      "dependsOn",
      "envFrom",
      "env",
      "showWhenBlock",
      "awsAuthId",
      "googleAuthId",
      "azureAuthId",
      "githubAuthId",
      "gitAuthId",
    ])
    expect(row(rows, "id")).toMatchObject({ type: "string", required: true, shown: false })
    expect(row(rows, "script")).toEqual({
      name: "script",
      type: "string",
      required: true,
      default: undefined,
      description: "The script it runs.",
      shown: false,
    })
    expect(row(rows, "timeoutMs")).toMatchObject({
      type: "number",
      required: false,
      default: "60000",
      description: "How long it may run, in milliseconds.",
    })
    expect(row(rows, "doneMessage")).toMatchObject({ shown: true })
    expect(row(rows, "env")).toMatchObject({
      type: "{ [key: string]: string | number | boolean }",
      required: false,
      shown: false,
    })
    expect(row(rows, "envFrom")).toMatchObject({ type: "string | string[]" })
    expect(row(rows, "title")).toMatchObject({ shown: true })
    expect(row(rows, "autoCollapse")).toMatchObject({ type: "boolean", default: "false" })
    expect(row(rows, "githubAuthId")).toMatchObject({
      type: "string",
      required: false,
      description: expect.stringContaining("`envFrom`"),
    })
  })

  it("lists a sign-in block's own title as required and shown, and no prop of a task's", () => {
    const rows = rowsOf(REGISTRY, "SignIn")
    expect(rows.map((r) => r.name)).toEqual([
      "id",
      "title",
      "region",
      "tab",
      "note",
      "description",
      "autoCollapse",
      "inputsId",
    ])
    expect(row(rows, "title")).toMatchObject({
      required: true,
      shown: true,
      description: "Its heading, which it must have.",
    })
    expect(row(rows, "region")).toMatchObject({ default: '"us-east-1"', shown: false })
    expect(row(rows, "tab")).toMatchObject({ type: '"keys" | "sso"', required: false })
    expect(row(rows, "note")).toMatchObject({ shown: false })
  })

  it("merges a chooser's variants: a type from the variant that takes a value, required and shown only where every variant has it so", () => {
    const rows = rowsOf(REGISTRY, "Page")
    expect(rows.map((r) => r.name)).toEqual([
      "src",
      "id",
      "outputs",
      "title",
      "inputsId",
      "description",
      "autoCollapse",
    ])
    expect(row(rows, "id")).toMatchObject({ required: false })
    expect(row(rows, "src")).toMatchObject({ required: true, shown: false })
    expect(row(rows, "outputs")).toMatchObject({
      type: "string[]",
      required: false,
      description: OUTPUTS,
    })
  })

  it("reads Required from what an author writes: a key a decode fills when it is missing is not required", () => {
    const filled = defineDisplay({
      name: "Filled",
      since: "0.1.0",
      class: "display",
      props: Schema.Struct({
        mode: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("fast"))).annotate({
          description: "How it goes.",
        }),
      }),
      children: { kind: "none" },
      references: {},
      runbookFiles: () => [],
      provides: [],
      effects: [],
    })
    expect(row(rowsOf({ Filled: filled }, "Filled"), "mode")).toMatchObject({
      type: "string",
      required: false,
    })
  })

  it("refuses an alias and an unknown tag: an alias's props are its block's", () => {
    for (const tag of ["Ship", "Nope"])
      expect(propRows(REGISTRY, tag)).toEqual(Result.fail([{ kind: "unknownTag", tag }]))
  })

  it("names each prop with no description, a description of two lines or with MDX outside its code, a schema that takes any value, and variants that disagree, all at once", () => {
    const bare = defineDisplay({
      name: "Bare",
      since: "0.1.0",
      class: "display",
      props: Schema.Struct({
        plain: Schema.String,
        lines: Schema.optionalKey(Schema.String.annotate({ description: "One.\nTwo." })),
        anything: Schema.optionalKey(Schema.Unknown.annotate({ description: "Any value." })),
      }),
      children: { kind: "none" },
      references: {},
      runbookFiles: () => [],
      provides: [],
      effects: [],
    })
    const splitShown = { ...pageShown, name: "Split" }
    const split = defineChooser({
      name: "Split",
      since: "0.1.0",
      variants: [
        splitShown,
        {
          ...pageAsked,
          name: "Split",
          props: Schema.Struct({
            src: Schema.String.annotate({ description: "Another page." }),
            outputs: Schema.Array(Schema.String).annotate({ description: OUTPUTS }),
          }),
        },
      ],
      choose: () => splitShown,
    })
    const marked = defineDisplay({
      name: "Marked",
      since: "0.1.0",
      class: "display",
      children: { kind: "none" },
      references: {},
      runbookFiles: () => [],
      provides: [],
      effects: [],
      props: Schema.Struct({
        braces: Schema.String.annotate({ description: "Reads {like this}." }),
        tag: Schema.String.annotate({ description: "Is <b>bold</b>." }),
        coded: Schema.String.annotate({
          description: "Reads `{{ .inputs.x }}`, as ``a `<b>` tag`` does.",
        }),
      }),
    })
    expect(propRows({ Marked: marked }, "Marked")).toEqual(
      Result.fail([
        { kind: "mdxInDescription", tag: "Marked", prop: "braces" },
        { kind: "mdxInDescription", tag: "Marked", prop: "tag" },
      ]),
    )
    expect(propRows({ Bare: bare }, "Bare")).toEqual(
      Result.fail([
        { kind: "multilineDescription", tag: "Bare", prop: "lines" },
        { kind: "noDescription", tag: "Bare", prop: "plain" },
        { kind: "anyValue", tag: "Bare", prop: "anything" },
      ]),
    )
    expect(propRows({ Split: split }, "Split")).toEqual(
      Result.fail([{ kind: "variantsDisagree", tag: "Split", prop: "src", on: "description" }]),
    )
  })
})

describe("writtenType", () => {
  const typeOf = (schema: Schema.Top) => writtenType(schema.ast).join(" | ")

  it("says what an author writes, from the encoded side", () => {
    expect(typeOf(Schema.Union([Schema.String, Schema.Array(Schema.String)]))).toBe(
      "string | string[]",
    )
    expect(typeOf(Schema.Array(Schema.Literals(["a", "b"])))).toBe('("a" | "b")[]')
    expect(typeOf(Schema.NonEmptyArray(Schema.String))).toBe("[string, ...string[]]")
    expect(
      typeOf(
        Schema.Struct({ a: Schema.Boolean, "b-c": Schema.optionalKey(Schema.Literal(false)) }),
      ),
    ).toBe('{ a: boolean, "b-c"?: false }')
    expect(typeOf(Schema.Record(Schema.String, Schema.Number))).toBe("{ [key: string]: number }")
    expect(typeOf(Schema.NumberFromString)).toBe("string")
    expect(typeOf(Schema.Unknown)).toBe("unknown")
  })

  it("reads a form's values, a declared type that decodes to a union, as the union, its mention of itself as unknown", () => {
    expect(typeOf(Schema.Record(Schema.String, FieldValue))).toBe(
      "{ [key: string]: string | number | boolean | unknown[] | { [key: string]: unknown } }",
    )
  })

  it("reads a record that decodes to a struct, to refuse other keys, as the struct, each field as written", () => {
    expect(typeOf(SharedProps.fields.showWhenBlock)).toBe(
      '{ id: string, status: "success" | "warn" | "fail" | ("success" | "warn" | "fail")[] }',
    )
  })
})

describe("propsTable", () => {
  it("is a table of six columns, a row a prop, between the markers, each cell's pipes kept", () => {
    const rows = rowsOf(REGISTRY, "Deploy")
    const markdown = propsTable(rows)
    expect(markdown.startsWith(`${TABLE_START}\n`)).toBe(true)
    expect(markdown.endsWith(`\n${TABLE_END}`)).toBe(true)
    const table = parsedTable(markdown)
    expect(table.first).toBe("mdxFlowExpression")
    expect(table.last).toBe("mdxFlowExpression")
    expect(table.rows[0]).toEqual(["Prop", "Type", "Required", "Default", "Shown", "Description"])
    expect(table.rows.slice(1).map((cells) => cells[0])).toEqual(rows.map((r) => r.name))
    expect(table.rows.find((cells) => cells[0] === "envFrom")).toEqual([
      "envFrom",
      "string | string[]",
      "No",
      "",
      "No",
      row(rows, "envFrom")!.description.replaceAll("`", ""),
    ])
    expect(table.rows.find((cells) => cells[0] === "timeoutMs")?.slice(1, 5)).toEqual([
      "number",
      "No",
      "60000",
      "No",
    ])
    expect(table.rows.find((cells) => cells[0] === "doneMessage")?.slice(4)).toEqual([
      "Yes",
      "What it says once done | in place of Done.",
    ])
  })
})

describe("parsedTable", () => {
  /** A table of one row whose Type cell is `type`, as a schema or a constant might give it. */
  const withType = (type: string) =>
    [
      TABLE_START,
      "| Prop | Type | Required | Default | Shown | Description |",
      "| --- | --- | --- | --- | --- | --- |",
      `| region | ${type} | No |  | No | Where it runs. |`,
      TABLE_END,
    ].join("\n")

  it("finds a tag in a cell outside code, which the description refusal doesn't guard, and none inside code", () => {
    expect(parsedTable(withType("<b>string</b>")).mdx).toEqual(["mdxJsxTextElement"])
    expect(parsedTable(withType("`<b>string</b>`")).mdx).toEqual([])
  })
})

describe("tableRegion", () => {
  const table = `${TABLE_START}\n\n| a |\n\n${TABLE_END}`

  it("finds the table between the markers, and the page around it", () => {
    expect(tableRegion(`# Deploy\n\n## Props\n\n${table}\n\n## Testing\n`)).toEqual({
      kind: "found",
      before: "# Deploy\n\n## Props\n\n",
      table,
      after: "\n\n## Testing\n",
    })
  })

  it("finds none on a page without markers, and refuses markers out of order, missing one or twice", () => {
    expect(tableRegion("# Deploy\n")).toEqual({ kind: "none" })
    for (const written of [
      `${TABLE_END}\n${TABLE_START}`,
      `${TABLE_START}\n`,
      `${TABLE_END}\n`,
      `${table}\n${table}`,
    ])
      expect(tableRegion(written)).toEqual({ kind: "malformed" })
  })
})

describe("folderOf", () => {
  it("is the block's name in kebab case, as blocks/ names its folders", () => {
    expect(["Command", "AwsAuth", "GitPullRequest", "TemplateInline"].map(folderOf)).toEqual([
      "command",
      "aws-auth",
      "git-pull-request",
      "template-inline",
    ])
  })
})

describe("the registry's tables", () => {
  it("lists Command's (a task's) id, its script props, its messages it only shows, the shared props a process takes, then the *AuthId names", () => {
    const rows = rowsOf(registry, "Command")
    expect(rows.map((r) => r.name)).toEqual([
      "id",
      "command",
      "path",
      "outputs",
      "timeoutMs",
      "exclusive",
      "repository",
      "azureTenants",
      "successMessage",
      "failMessage",
      "runningMessage",
      "title",
      "description",
      "autoCollapse",
      "inputsId",
      "dependsOn",
      "envFrom",
      "env",
      "showWhenBlock",
      "awsAuthId",
      "googleAuthId",
      "azureAuthId",
      "githubAuthId",
      "gitAuthId",
    ])
    expect(row(rows, "id")).toMatchObject({ required: true })
    expect(row(rows, "command")).toMatchObject({ type: "string", required: false, shown: false })
    expect(row(rows, "timeoutMs")).toMatchObject({ type: "number", default: "3600000" })
    expect(row(rows, "exclusive")).toMatchObject({ type: "boolean", default: "false" })
    expect(row(rows, "outputs")).toMatchObject({ type: "string[]" })
    expect(row(rows, "azureTenants")).toMatchObject({ type: "string | string[]", required: false })
    for (const message of ["successMessage", "failMessage", "runningMessage"])
      expect(row(rows, message)).toMatchObject({ type: "string", shown: true })
    expect(row(rows, "title")).toMatchObject({ required: false, shown: true })
  })

  it("lists AwsAuth's (a credential's) required title it only shows, its sign-in props with their defaults, and no prop of a process", () => {
    const rows = rowsOf(registry, "AwsAuth")
    expect(rows.map((r) => r.name)).toEqual([
      "id",
      "title",
      "ssoStartUrl",
      "ssoRegion",
      "ssoAccountId",
      "ssoRoleName",
      "defaultRegion",
      "defaultTab",
      "methods",
      "detectCredentials",
      "description",
      "autoCollapse",
      "inputsId",
    ])
    expect(row(rows, "title")).toMatchObject({ required: true, shown: true })
    expect(row(rows, "methods")).toMatchObject({
      type: "string[]",
      default: undefined,
      description:
        'The sign-in methods the block offers, in the order its tabs show them: "credentials" (Static Credentials), "sso" (AWS SSO) or "profile" (Local Profile). Without it, every one.',
    })
    expect(row(rows, "ssoRegion")).toMatchObject({ default: '"us-east-1"' })
    expect(row(rows, "defaultRegion")).toMatchObject({ default: '"us-east-1"' })
    expect(row(rows, "defaultTab")).toMatchObject({
      type: "string",
      default: '"credentials"',
      description:
        'The tab the block opens on: "credentials" (Static Credentials), "sso" (AWS SSO) or "profile" (Local Profile). With `methods`, one it lists; without this prop, the first it lists.',
    })
    expect(row(rows, "detectCredentials")).toMatchObject({
      type: 'false | ("env" | { env: { prefix?: string } } | { block: string })[]',
      default: '["env"]',
    })
  })

  it("lists GoogleAuth's methods after defaultTab, naming each, and says the adc and gcloud sources need gcloud Config", () => {
    const rows = rowsOf(registry, "GoogleAuth")
    const names = rows.map((r) => r.name)
    expect(names.indexOf("methods")).toBe(names.indexOf("defaultTab") + 1)
    expect(row(rows, "methods")).toMatchObject({
      type: "string[]",
      default: undefined,
      description:
        'The sign-in methods the block offers, in the order its tabs show them: "service_account" (Service Account Key), "oauth" (Google Sign-In) or "gcloud" (gcloud Config). Without it, every one.',
    })
    expect(row(rows, "detectCredentials")?.description).toContain(
      '`"adc"` and `"gcloud"` need `methods` to offer gcloud Config, and a block whose `methods` leaves it out looks in `["env"]` by default.',
    )
  })

  it("lists AzureAuth's methods after defaultTab, naming each, and says the cli source needs Azure CLI", () => {
    const rows = rowsOf(registry, "AzureAuth")
    const names = rows.map((r) => r.name)
    expect(names.indexOf("methods")).toBe(names.indexOf("defaultTab") + 1)
    expect(row(rows, "methods")).toMatchObject({
      type: "string[]",
      default: undefined,
      description:
        'The sign-in methods the block offers, in the order its tabs show them: "cli" (Azure CLI), "device_code" (Device Code) or "service_principal" (Service Principal). Without it, every one.',
    })
    expect(row(rows, "detectCredentials")?.description).toContain(
      '`"cli"` needs `methods` to offer Azure CLI, and a block whose `methods` leaves it out looks in `["env"]` by default.',
    )
  })

  it("lists GitAuth's methods after defaultTab, as the other sign-in blocks do, naming each, and says a block that may sign in to GitLab lists pat", () => {
    const rows = rowsOf(registry, "GitAuth")
    const names = rows.map((r) => r.name)
    expect(names.indexOf("methods")).toBe(names.indexOf("defaultTab") + 1)
    expect(row(rows, "methods")).toMatchObject({
      type: "string[]",
      default: undefined,
      description:
        'The sign-in methods the block offers, in the order its tabs show them: "oauth" (Sign in with GitHub) or "pat" (Personal Access Token). Without it, every one its provider has. A block that may sign in to GitLab lists "pat": GitLab has no other.',
    })
  })

  it("gives GitAuth's defaultTab no one default: the tab it opens on hangs on the provider and the host", () => {
    const tab = row(rowsOf(registry, "GitAuth"), "defaultTab")
    expect(tab).toMatchObject({ default: undefined })
    expect(tab?.description).toContain("and Personal Access Token otherwise")
  })
})
