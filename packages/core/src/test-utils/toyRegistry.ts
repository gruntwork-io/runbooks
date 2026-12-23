import { Array as Arr, Effect, Option, Schema, Stream } from "effect"
import {
  type Alias,
  BlockId,
  defineChooser,
  defineCredential,
  defineDisplay,
  defineForm,
  defineTask,
  type FieldPicker,
  type LevelLook,
  type MethodLook,
  RunbookPath,
  type ViewInput,
} from "@runbooks/blocks-core/contract"
import { EnvPrefix, givenOf } from "@runbooks/blocks-core/given"
import {
  ElementTypes,
  type Field,
  FieldValue,
  type FormSpec,
  LengthRule,
  ListItems,
  Options,
  PatternText,
  PlainRule,
  regexRule,
  Suggest,
  type Validation,
} from "@runbooks/blocks-core/form"
import type { Registry } from "@runbooks/blocks-core/registry"
import { viewTemplateVariables } from "@runbooks/blocks-core/template"
import { fill, viewFillSources } from "../document/fill.ts"
import { scriptSources } from "../domain/exec/scriptTask.ts"
import { LIMITS } from "../engine/protocol.ts"
import { BoilerplateRenderer } from "../services/BoilerplateRenderer.ts"
import { FileSystem } from "../services/FileSystem.ts"

const note = defineDisplay({
  name: "Note",
  since: "0.1.0",
  class: "display",
  props: Schema.Struct({
    type: Schema.optionalKey(Schema.Literals(["note", "info", "warning", "danger"])),
    title: Schema.optionalKey(Schema.String),
    description: Schema.optionalKey(Schema.String),
    confirmationText: Schema.optionalKey(Schema.NonEmptyString),
    allowPermanentHide: Schema.optionalKey(Schema.Boolean),
  }),
  children: { kind: "markdown" },
  references: {},
  runbookFiles: () => [],
  provides: [],
  effects: [],
  markdown: ["title", "description"],
})

const part = defineDisplay({
  name: "Part",
  since: "0.1.0",
  class: "display",
  props: Schema.Struct({ title: Schema.String }),
  children: { kind: "markdown" },
  references: {},
  runbookFiles: () => [],
  provides: [],
  effects: [],
  page: { noun: "part" },
})

const when = defineDisplay({
  name: "When",
  since: "0.1.0",
  class: "display",
  props: Schema.Struct({
    of: BlockId,
    key: Schema.String,
    is: Schema.NonEmptyArray(Schema.String),
    not: Schema.optionalKey(Schema.Boolean),
    whenUnknown: Schema.optionalKey(Schema.Literals(["show", "hide"])),
  }),
  children: { kind: "markdown" },
  references: {},
  runbookFiles: () => [],
  provides: [],
  effects: [],
  showWhen: (p) => ({
    _tag: "Output",
    block: p.of,
    key: p.key,
    values: p.is,
    negate: p.not ?? false,
    whenUnknown: p.whenUnknown ?? "show",
  }),
})

const RenderedFile = Schema.Union([
  Schema.TaggedStruct("Rendered", { file: Schema.String, text: Schema.String }),
  Schema.TaggedStruct("Failed", { file: Schema.String, message: Schema.String }),
])

const renderedFile = (file: string, template: string, input: ViewInput) =>
  Effect.gen(function* () {
    const renderer = yield* BoilerplateRenderer
    const name = fill(file, viewFillSources(input)).value
    return yield* renderer
      .renderPreview(template, viewTemplateVariables(input), {
        timeLimitMillis: LIMITS.previewTimeLimitMillis,
        maxChars: LIMITS.maxViewDataChars,
      })
      .pipe(
        Effect.map(({ text }): typeof RenderedFile.Type => ({
          _tag: "Rendered",
          file: name,
          text,
        })),
        Effect.catch((error) =>
          Effect.succeed<typeof RenderedFile.Type>({
            _tag: "Failed",
            file: name,
            message: error.message,
          }),
        ),
      )
  })

const snippet = defineDisplay({
  name: "Snippet",
  since: "0.1.0",
  class: "display",
  props: Schema.Struct({ file: Schema.optionalKey(Schema.String), text: Schema.String }),
  children: { kind: "fence", prop: "text" },
  asWritten: ["text"],
  references: {},
  runbookFiles: () => [],
  provides: [],
  effects: [],
  viewData: {
    schema: RenderedFile,
    does: "fill in a template from the runbook and show the result",
    templates: (p) => [p.file ?? "snippet.txt", p.text],
    read: (p, input) => renderedFile(p.file ?? "snippet.txt", p.text, input),
  },
})

const render = defineTask({
  name: "Render",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ file: Schema.String, template: Schema.String }),
  children: { kind: "fence", prop: "template" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["files"],
  outputs: () => ({}),
  run: () => Stream.empty,
  instruction: (p, _reads, view) => [
    { kind: "text", markdown: view?.viewDrawn === true ? "Save the file above." : "Save this:" },
    { kind: "code", language: "text", code: p.template },
  ],
  viewData: {
    schema: RenderedFile,
    does: "fill in a template from the runbook and show the result",
    templates: (p) => [p.file, p.template],
    read: (p, input) => renderedFile(p.file, p.template, input),
  },
})

const gauge = defineDisplay({
  name: "Gauge",
  since: "0.1.0",
  class: "display",
  props: Schema.Struct({
    value: Schema.String,
    size: Schema.optionalKey(Schema.Int),
    fill: Schema.optionalKey(Schema.String),
  }),
  children: { kind: "none" },
  asWritten: [],
  references: {},
  runbookFiles: () => [],
  provides: [],
  effects: [],
  viewData: {
    schema: Schema.Struct({ value: Schema.Number, text: Schema.String }),
    does: "read its gauge",
    read: (p) => {
      if (p.value === "throw") throw new Error("The gauge broke as it was asked.")
      return p.value === "never"
        ? Effect.never
        : p.value === "die"
          ? Effect.die(new Error("The gauge broke."))
          : Effect.succeed({
              value: Number(p.value),
              text: (p.fill ?? "x").repeat(p.size ?? 0),
            })
    },
  },
})

const RunProps = Schema.Struct({
  command: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(RunbookPath),
  shell: Schema.optionalKey(Schema.String),
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  outputs: Schema.optionalKey(Schema.Array(Schema.String)),
  doneMessage: Schema.optionalKey(Schema.String),
})

const run = defineTask({
  name: "Run",
  since: "0.1.0",
  class: "task",
  props: RunProps,
  children: { kind: "markdown" },
  references: {},
  runbookFiles: (p) => (p.path === undefined ? [] : [p.path]),
  provides: ["run", "env"],
  effects: ["process"],
  outputs: (p) => Object.fromEntries((p.outputs ?? []).map((key) => [key, { sensitive: false }])),
  run: () => Stream.empty,
  instruction: (p) => [{ kind: "code", language: p.shell ?? "bash", code: p.command ?? "" }],
  shown: { props: ["doneMessage"], markdown: ["doneMessage"] },
  cosmetic: ["doneMessage"],
})

const script = defineTask({
  name: "Script",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({
    command: Schema.optionalKey(Schema.String),
    path: Schema.optionalKey(RunbookPath),
    outputs: Schema.optionalKey(Schema.Array(Schema.String)),
    repository: Schema.optionalKey(BlockId),
  }),
  children: { kind: "none" },
  references: { repository: "repository" },
  runbookFiles: () => [],
  scripts: (p) => scriptSources(p),
  provides: ["run", "env"],
  effects: ["process"],
  outputs: (p) => Object.fromEntries((p.outputs ?? []).map((key) => [key, { sensitive: false }])),
  run: () => Stream.empty,
  instruction: (p) => [{ kind: "code", language: "bash", code: p.command ?? "" }],
})

const ToyRule = Schema.Union([
  ...PlainRule.fields.kind.literals.map((kind) =>
    Schema.Struct({ kind: Schema.Literal(kind), message: PlainRule.fields.message }),
  ),
  LengthRule,
  Schema.Struct({
    kind: Schema.Literal("regex"),
    pattern: PatternText,
    message: Schema.optionalKey(Schema.String),
  }),
])

const toyFields = {
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  default: Schema.optionalKey(FieldValue),
  required: Schema.optionalKey(Schema.Boolean),
  validations: Schema.optionalKey(Schema.Array(ToyRule)),
  sensitive: Schema.optionalKey(Schema.Boolean),
  section: Schema.optionalKey(Schema.String),
  locked: Schema.optionalKey(Schema.Boolean),
  hidden: Schema.optionalKey(Schema.Boolean),
  setBy: Schema.optionalKey(Schema.Literals(["view", "person"])),
  showWhen: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
}

export const ToyField = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("string"),
    ...toyFields,
    multiline: Schema.optionalKey(Schema.Literal(true)),
    markdown: Schema.optionalKey(Schema.Literal(true)),
    suggest: Schema.optionalKey(Suggest),
  }).check(
    // A decode of a union would report markdown's problems with every string field's, so one struct checks them.
    Schema.makeFilter(
      (text: {
        readonly multiline?: true
        readonly markdown?: true
        readonly sensitive?: boolean
      }) =>
        text.markdown === undefined
          ? undefined
          : text.multiline !== true
            ? "its markdown needs multiline, as a one-line box has no preview"
            : text.sensitive === true
              ? "its markdown can't be sensitive, as a preview draws the value in clear"
              : undefined,
    ),
  ),
  Schema.Struct({ type: Schema.Literal("int"), ...toyFields }),
  Schema.Struct({ type: Schema.Literal("float"), ...toyFields }),
  Schema.Struct({ type: Schema.Literal("bool"), ...toyFields }),
  Schema.Struct({ type: Schema.Literal("enum"), ...toyFields, options: Options }),
  Schema.Struct({
    type: Schema.Literal("list"),
    ...toyFields,
    items: Schema.optionalKey(ListItems),
    suggest: Schema.optionalKey(Suggest),
  }),
  Schema.Struct({
    type: Schema.Literal("map"),
    ...toyFields,
    schema: Schema.optionalKey(ElementTypes),
    schemaInstanceLabel: Schema.optionalKey(Schema.String),
  }),
])
export type ToyField = typeof ToyField.Type

const ruleOf = (rule: typeof ToyRule.Type): Validation =>
  rule.kind === "regex" ? Option.getOrThrow(regexRule(rule.pattern, rule.message)) : rule

const toField = (field: ToyField): Field => {
  const filled = {
    description: "",
    required: false,
    sensitive: false,
    locked: false,
    hidden: false,
    ...field,
    validations: (field.validations ?? []).map(ruleOf),
  }
  if (filled.type !== "string") return filled
  const { markdown, suggest, ...text } = filled
  return markdown === true
    ? { ...text, sensitive: false, multiline: true, markdown }
    : { ...text, ...(suggest === undefined ? {} : { suggest }) }
}

export const toyFormSpec = (fields: ReadonlyArray<ToyField>): FormSpec => ({
  fields: fields.map(toField),
  sections: [],
})

const form = defineForm({
  name: "Form",
  since: "0.1.0",
  class: "form",
  props: Schema.Struct({ variables: Schema.Array(ToyField) }),
  children: { kind: "yaml", prop: "variables" },
  references: {},
  runbookFiles: () => [],
  ignoredSettings: () => [],
  provides: ["values"],
  effects: [],
  outputs: (p) => Object.fromEntries(p.variables.map((v) => [v.name, { field: v.name }])),
  fields: (p) => Effect.succeed(toyFormSpec(p.variables)),
})

const publisher = defineForm({
  name: "Publisher",
  since: "0.1.0",
  class: "form",
  props: Schema.Struct({
    variables: Schema.Array(ToyField),
    outputs: Schema.Record(Schema.String, Schema.String),
    label: Schema.optionalKey(Schema.NonEmptyString),
    levels: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  children: { kind: "yaml", prop: "variables" },
  references: {},
  runbookFiles: () => [],
  ignoredSettings: () => [],
  provides: ["values"],
  effects: [],
  outputs: (p) =>
    Object.fromEntries(Object.entries(p.outputs).map(([output, field]) => [output, { field }])),
  fields: (p) => Effect.succeed(toyFormSpec(p.variables)),
  shown: { props: ["label", "levels"], markdown: ["label"] },
  cosmetic: ["label"],
})

const embed = defineForm({
  name: "Embed",
  since: "0.1.0",
  class: "form",
  props: Schema.Struct({ outputs: Schema.Array(Schema.String) }),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["values"],
  effects: [],
  outputs: (p) => Object.fromEntries(p.outputs.map((name) => [name, { field: name }])),
  fields: (p) =>
    Effect.succeed(
      toyFormSpec(p.outputs.map((name) => ({ name, type: "string", required: true }))),
    ),
})

const PickerData = Schema.Union([
  Schema.TaggedStruct("Listed", { path: Schema.String, folders: Schema.Array(Schema.String) }),
  Schema.TaggedStruct("Unreadable", { path: Schema.String }),
  Schema.TaggedStruct("NoRepository", {}),
])

const picker = defineForm({
  name: "Picker",
  since: "0.1.0",
  class: "form",
  props: Schema.Struct({
    root: Schema.optionalKey(Schema.String),
    from: Schema.optionalKey(BlockId),
    secret: Schema.optionalKey(Schema.Boolean),
  }),
  children: { kind: "none" },
  references: { from: "repository" },
  runbookFiles: () => [],
  provides: ["values"],
  effects: [],
  outputs: () => ({ PATH: { field: "path" } }),
  fields: (p) =>
    Effect.succeed(toyFormSpec([{ name: "path", type: "string", sensitive: p.secret ?? false }])),
  viewData: {
    schema: PickerData,
    does: "list folders in the runbook's folder, or in a repository it uses",
    read: (p, input) =>
      Effect.gen(function* () {
        const base =
          p.from === undefined
            ? Option.some([input.roots.runbook, ...(p.root ?? ".").split("/")])
            : Option.map(input.repository, (ref) => [ref.path])
        if (Option.isNone(base)) return { _tag: "NoRepository" } as const
        const value = input.values.get("path")
        const path = typeof value === "string" ? value : ""
        const at = [...base.value, ...path.split("/")]
          .filter((name) => name !== "" && name !== ".")
          .join("/")
        const fs = yield* FileSystem
        const listed = yield* Effect.result(fs.readdirWithTypes(at))
        return listed._tag === "Failure"
          ? ({ _tag: "Unreadable", path } as const)
          : ({
              _tag: "Listed",
              path,
              folders: listed.success
                .filter((entry) => entry.isDirectory)
                .map((entry) => entry.name)
                .sort(),
            } as const)
      }),
  },
})

const clone = defineTask({
  name: "Clone",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({
    url: Schema.String,
    gitAuthId: Schema.optionalKey(BlockId),
  }),
  children: { kind: "none" },
  references: { gitAuthId: "git-credential" },
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["network"],
  outputs: () => ({ path: { sensitive: false } }),
  paths: (p) => ({
    target: {
      root: "working",
      path:
        p.url
          .replace(/\.git$/, "")
          .split("/")
          .at(-1) ?? "repo",
    },
  }),
  repository: "target",
  outsideState: true,
  run: () => Stream.empty,
  instruction: (p) => [{ kind: "code", language: "bash", code: `git clone ${p.url}` }],
})

const GitLoginProps = Schema.Struct({
  provider: Schema.optionalKey(Schema.Literals(["github", "gitlab"])),
  detect: Schema.optionalKey(Schema.Boolean),
  form: Schema.optionalKey(Schema.Boolean),
  plainLook: Schema.optionalKey(Schema.Boolean),
  host: Schema.optionalKey(Schema.String),
})

const GIT_LEVEL_LOOKS: { readonly [level: string]: LevelLook } = {
  host: {
    label: "Git host",
    typed: {
      label: "Instance URL",
      placeholder: "https://git.example.com",
      help: "Leave blank for the host chosen above.",
    },
  },
}

const gitLogin = defineCredential({
  name: "GitLogin",
  since: "0.1.0",
  class: "credential",
  props: GitLoginProps,
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["env"],
  effects: ["network"],
  scope: "git",
  provider: "git",
  taskProp: { name: "gitAuthId", older: "githubAuthId" },
  envNames: ["GITHUB_TOKEN", "GITLAB_TOKEN"],
  outputs: () => ({ user: { sensitive: false } }),
  request: (p) => ({
    detect: p.detect === true ? [{ kind: "env" as const, prefix: Option.none() }] : [],
    pins: givenOf({ provider: p.provider, host: p.host }),
    requirements: [],
    settings: {},
    methods: Option.none(),
    defaultMethod: Option.none(),
    methodDefaults: {},
    ...(p.form === true
      ? {
          levelLooks: p.plainLook === true ? { host: { label: "Git host" } } : GIT_LEVEL_LOOKS,
          nothingFoundHint: "Sign in below, or set GIT_TOKEN.",
        }
      : {}),
  }),
  instruction: () => [],
  gitCredential: (values) => {
    const github = values.get("GITHUB_TOKEN")
    if (github !== undefined)
      return Option.some({ provider: "github", host: "github.com", token: github })
    const gitlab = values.get("GITLAB_TOKEN")
    return gitlab === undefined
      ? Option.none()
      : Option.some({ provider: "gitlab", host: "gitlab.com", token: gitlab })
  },
})

const CloudSource = Schema.Union([Schema.Literal("env"), Schema.Struct({ block: BlockId })])

export const TOY_PICKER: FieldPicker = {
  choices: [
    { value: "us-east-1", label: "US East (N. Virginia)" },
    { value: "eu-west-1", label: "Europe (Ireland)" },
  ],
  search: "Search regions...",
  noMatch: "No region found.",
  none: "No default region",
}

const CLOUD_LOOKS: { readonly [method: string]: MethodLook } = {
  keys: {
    icon: "key-round",
    description: "Signs in with **access keys**.",
    submit: "Use keys",
    help: [{ question: "Where are my keys?", answer: "In the [console](https://example.com)." }],
    fields: {
      accessKey: { placeholder: "AKIAEXAMPLE", help: "It starts with `AKIA`." },
      // Each of `token`, `region` and `lane` has only one of secret, picker or choices, so each rule is checked alone.
      secretKey: { placeholder: "wJalrEXAMPLEKEY", picker: TOY_PICKER, browse: { kind: "file" } },
      token: { browse: { kind: "file" } },
      region: { placeholder: "Select region...", picker: TOY_PICKER, browse: { kind: "file" } },
      zone: { picker: TOY_PICKER, browse: { kind: "file" } },
      lane: { browse: { kind: "file" } },
      keyFile: { placeholder: "/path/to/key.json", browse: { kind: "file" } },
    },
  },
}

const lookSaying = (text: string): { readonly [method: string]: MethodLook } => ({
  keys: {
    description: text,
    help: [{ question: "Where are my keys?", answer: text }],
    fields: { accessKey: { help: text } },
  },
})

const lookWithPickerOf = (size: number): { readonly [method: string]: MethodLook } => {
  const regions: FieldPicker = {
    ...TOY_PICKER,
    choices: Array.from({ length: size }, (_, i) => ({
      value: `region-${i}`,
      label: `Region ${i}`,
    })),
  }
  return Object.fromEntries(
    Object.entries(CLOUD_LOOKS).map(([method, look]) => [
      method,
      {
        ...look,
        fields: Object.fromEntries(
          Object.entries(look.fields ?? {}).map(([field, given]) => [
            field,
            given.picker === undefined ? given : { ...given, picker: regions },
          ]),
        ),
      },
    ]),
  )
}

const cloudLogin = defineCredential({
  name: "CloudLogin",
  since: "0.1.0",
  class: "credential",
  props: Schema.Struct({
    account: Schema.optionalKey(Schema.String),
    role: Schema.optionalKey(Schema.String),
    detect: Schema.optionalKey(Schema.Boolean),
    prefix: Schema.optionalKey(EnvPrefix),
    keysFrom: Schema.optionalKey(BlockId),
    sources: Schema.optionalKey(Schema.Array(CloudSource)),
    named: Schema.optionalKey(Schema.Array(Schema.String)),
    scopes: Schema.optionalKey(Schema.Array(Schema.String)),
    region: Schema.optionalKey(Schema.NonEmptyString),
    method: Schema.optionalKey(Schema.String),
    methods: Schema.optionalKey(Schema.Array(Schema.String)),
    defaults: Schema.optionalKey(
      Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String)),
    ),
    levelFields: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    note: Schema.optionalKey(Schema.String),
    looks: Schema.optionalKey(Schema.Boolean),
    offersChange: Schema.optionalKey(Schema.Boolean),
    changeFixedFor: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
    pickerSize: Schema.optionalKey(Schema.Number),
    lookText: Schema.optionalKey(Schema.String),
  }),
  children: { kind: "none" },
  references: {
    keysFrom: "run",
    sources: {
      capability: "run",
      ids: (sources) => sources.flatMap((source) => (source === "env" ? [] : [source.block])),
    },
  },
  runbookFiles: () => [],
  provides: ["env"],
  effects: ["network", "browser"],
  scope: "aws",
  provider: "cloud",
  taskProp: { name: "awsAuthId" },
  envNames: ["CLOUD_TOKEN", "CLOUD_ACCOUNT"],
  outputs: () => ({ account: { sensitive: false }, token: { sensitive: true } }),
  request: (p) => ({
    detect:
      p.detect === false
        ? []
        : [
            ...(p.sources?.map((source) =>
              source === "env"
                ? { kind: "env" as const, prefix: Option.none() }
                : { kind: "outputs" as const, from: source.block },
            ) ?? [{ kind: "env" as const, prefix: Option.fromUndefinedOr(p.prefix) }]),
            ...(p.keysFrom === undefined ? [] : [{ kind: "outputs" as const, from: p.keysFrom }]),
            ...(p.named ?? []).map((name) => ({ kind: "named" as const, name })),
          ],
    pins: givenOf({ account: p.account, role: p.role }),
    requirements: p.scopes === undefined ? [] : [{ kind: "scopes", scopes: p.scopes }],
    settings: givenOf({ defaultRegion: p.region }),
    methods:
      p.methods !== undefined && Arr.isReadonlyArrayNonEmpty(p.methods)
        ? Option.some(p.methods)
        : Option.none(),
    defaultMethod: Option.fromUndefinedOr(p.method),
    methodDefaults: p.defaults ?? {},
    ...(p.levelFields === undefined ? {} : { levelFields: p.levelFields }),
    ...(p.lookText !== undefined
      ? { methodLooks: lookSaying(p.lookText) }
      : p.pickerSize === undefined
        ? p.looks === true
          ? { methodLooks: CLOUD_LOOKS }
          : {}
        : { methodLooks: lookWithPickerOf(p.pickerSize) }),
    ...(p.offersChange === true ? { offersChange: true } : {}),
    ...(p.changeFixedFor === undefined ? {} : { changeFixedFor: p.changeFixedFor }),
  }),
  instruction: (p) =>
    p.region === undefined ? [] : [{ kind: "text", markdown: `Signs in to ${p.region}.` }],
  cosmetic: ["note"],
})

const gitHubLogin: Alias<typeof GitLoginProps> = {
  name: "GitHubLogin",
  since: "0.1.0",
  of: "GitLogin",
  locked: { provider: "github" },
}

const bash: Alias<typeof RunProps> = {
  name: "Bash",
  since: "0.2.0",
  of: "Run",
  locked: { shell: "bash" },
}

const AskProps = Schema.Struct({
  question: Schema.String,
  answers: Schema.optionalKey(Schema.NonEmptyArray(Schema.String)),
  shares: Schema.optionalKey(Schema.Boolean),
})

const askShown = defineDisplay({
  name: "Ask",
  since: "0.3.0",
  class: "display",
  props: Schema.Struct({ question: Schema.String, shares: Schema.optionalKey(Schema.Boolean) }),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: [],
  effects: [],
  viewValues: (p) => p.shares === true,
})

const askAsked = defineForm({
  name: "Ask",
  since: "0.3.0",
  class: "form",
  props: AskProps,
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["values"],
  effects: [],
  outputs: (p) =>
    Object.fromEntries((p.answers ?? []).map((answer) => [answer, { field: answer }])),
  fields: (p) =>
    Effect.succeed(
      toyFormSpec(
        (p.answers ?? []).map((answer) => ({
          name: answer,
          type: "string",
          required: true,
          setBy: "view",
        })),
      ),
    ),
  shown: { props: ["question"] },
  viewValues: (p) => p.shares === true,
})

const ask = defineChooser({
  name: "Ask",
  since: "0.3.0",
  variants: [askShown, askAsked],
  choose: (written) =>
    Array.isArray(written["answers"]) && written["answers"].length > 0 ? askAsked : askShown,
})

export const TOY_REGISTRY = {
  Note: note,
  Part: part,
  When: when,
  Run: run,
  Script: script,
  Form: form,
  Publisher: publisher,
  Embed: embed,
  Picker: picker,
  Clone: clone,
  GitLogin: gitLogin,
  GitHubLogin: gitHubLogin,
  CloudLogin: cloudLogin,
  Bash: bash,
  Ask: ask,
  Snippet: snippet,
  Render: render,
  Gauge: gauge,
} satisfies Registry
