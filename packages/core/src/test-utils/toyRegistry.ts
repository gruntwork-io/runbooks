/**
 * A registry of toy blocks, one per kind of thing the parser, the graph and
 * the engine must handle. No real block has their tags: only a block's folder may name
 * it (`runbooks/block-name-outside-its-folder`), and the core's tests test
 * the core, not a block.
 */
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
  type Validation,
} from "@runbooks/blocks-core/form"
import type { Registry } from "@runbooks/blocks-core/registry"
import { viewTemplateVariables } from "@runbooks/blocks-core/template"
import { fill, viewFillSources } from "../document/fill.ts"
import { scriptSources } from "../domain/exec/scriptTask.ts"
import { LIMITS } from "../engine/protocol.ts"
import { BoilerplateRenderer } from "../services/BoilerplateRenderer.ts"
import { FileSystem } from "../services/FileSystem.ts"

/**
 * Display, markdown children, its own `title` and `description`, which are
 * shared props too, and a `confirmationText` of its own, not empty, as
 * Admonition's.
 */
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

/**
 * Display, a page of the runbook (`page`), as Chapter is: markdown
 * children, which are the page, and a `title` of its own, required.
 */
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

/**
 * Display, markdown children, shown only while block `of`'s output `key`
 * is one of `is` (with `not`, none of them), as ShowWhen's (`showWhen`).
 */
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

/**
 * A file rendered for a block's view, as TemplateInline's view data is:
 * its name, filled, and the renderer's text, or its failure.
 */
const RenderedFile = Schema.Union([
  Schema.TaggedStruct("Rendered", { file: Schema.String, text: Schema.String }),
  Schema.TaggedStruct("Failed", { file: Schema.String, message: Schema.String }),
])

/**
 * Just enough of TemplateInline's read for the engine's tests: `template`
 * rendered with what the read gets, within the renderer's preview bounds,
 * under `file` filled.
 */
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

/**
 * Display whose `text` is the last code fence in it (`fence` children),
 * which its view data renders, as TemplateInline's is, under the name
 * `file`, and whose view gets `text` as written (`asWritten`), as
 * TemplateInline's gets its template.
 */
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
    does: "render the file its template shows",
    templates: (p) => [p.file ?? "snippet.txt", p.text],
    read: (p, input) => renderedFile(p.file ?? "snippet.txt", p.text, input),
  },
})

/**
 * Task whose `template` is the last code fence in it, as TemplateInline's
 * Generate is: what the fence reads, it waits for. Its instruction says
 * whether its view, with the file its view data renders, is drawn above
 * it (`InstructionView`).
 */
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
    does: "render the file its template shows",
    templates: (p) => [p.file, p.template],
    read: (p, input) => renderedFile(p.file, p.template, input),
  },
})

/**
 * Display whose view data is `value` as a number, a test's handle on what
 * the engine keeps of a read: `"never"` reads forever, `"die"` dies,
 * `"throw"` throws as it is asked, before it makes an effect, and any
 * other text that is no number gives NaN, which its schema can't encode as
 * JSON. `size` gives a text too, of `fill`, `x` unless given, that many
 * times over.
 */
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

/**
 * Task with the process effect: takes `dependsOn`, `envFrom` and `env`, and
 * gives environment to blocks that name it in `envFrom`. Outputs what
 * `outputs` lists. Takes markdown children, as Command does, so a form can
 * nest in it. Shows `doneMessage`, markdown, as Command its `successMessage`,
 * and a reload may change it and keep the run (`cosmetic`).
 */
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

/**
 * Task that runs a script, as Command does (`scripts`): `command` or `path`,
 * starting in the repository `repository` names, with `envFrom` and `env`.
 * Outputs what `outputs` lists. A resumed session marks its outputs when it
 * read a block that declares `outsideState`.
 */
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

/**
 * A rule as a toy form's YAML writes it: a regex's pattern is its text,
 * compiled with no flags, and the decode refuses one that doesn't compile.
 * Each plain kind is a member of its own, so a decode picks the member by
 * `kind` and reports only that member's problems.
 */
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

/** What every toy field has, whatever its type: a `Field`'s, its flags defaulting to off. */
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

/**
 * A field as a toy form's YAML writes it: a `Field`, by its type, whose
 * flags default to off. Each type is a member of its own, so a decode
 * picks the member by `type` and reports only that member's problems.
 */
export const ToyField = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("string"),
    ...toyFields,
    multiline: Schema.optionalKey(Schema.Literal(true)),
    markdown: Schema.optionalKey(Schema.Literal(true)),
  }).check(
    // Markdown is a member of `Field` of its own, which a decode of a union would report the problems of
    // with every string field's, so the one struct checks what that member's type says.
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

/** A `Field` for a toy field, its flags defaulting to off. The decode of a markdown one checked that it is multiline and no secret. */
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
  const { markdown, ...text } = filled
  return markdown === true ? { ...text, sensitive: false, multiline: true, markdown } : text
}

export const toyFormSpec = (fields: ReadonlyArray<ToyField>): FormSpec => ({
  fields: fields.map(toField),
  sections: [],
})

/** Form whose fields come from fenced YAML children. Each field is also an output of its name. */
const form = defineForm({
  name: "Form",
  since: "0.1.0",
  class: "form",
  props: Schema.Struct({ variables: Schema.Array(ToyField) }),
  children: { kind: "yaml", prop: "variables" },
  references: {},
  runbookFiles: () => [],
  provides: ["values"],
  effects: [],
  outputs: (p) => Object.fromEntries(p.variables.map((v) => [v.name, { field: v.name }])),
  fields: (p) => Effect.succeed(toyFormSpec(p.variables)),
})

/**
 * Form like DirPicker: fields from fenced YAML children, and outputs from its
 * `outputs` prop, each naming the field it carries. `outputs={{ PATH: "path" }}`
 * publishes the field `path` as `PATH`. Shows `label`, markdown and never
 * empty, which a reload may change and keep its Submit (`cosmetic`), and
 * `levels`.
 */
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
  provides: ["values"],
  effects: [],
  outputs: (p) =>
    Object.fromEntries(Object.entries(p.outputs).map(([output, field]) => [output, { field }])),
  fields: (p) => Effect.succeed(toyFormSpec(p.variables)),
  shown: { props: ["label", "levels"], markdown: ["label"] },
  cosmetic: ["label"],
})

/**
 * Form like an Iframe with `outputs`: one required text field per output,
 * named by it, which a client sets on the page's behalf.
 */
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

/**
 * What a Picker's view picks from: the folders in the one its field's path
 * names, in its root, by name as the file system gives them; or that the
 * folder could not be read; or that its root is a repository not made yet.
 * Each says the path it read, as the read got it.
 */
const PickerData = Schema.Union([
  Schema.TaggedStruct("Listed", { path: Schema.String, folders: Schema.Array(Schema.String) }),
  Schema.TaggedStruct("Unreadable", { path: Schema.String }),
  Schema.TaggedStruct("NoRepository", {}),
])

/**
 * Form like DirPicker: one `path` field, published as `PATH`, which its
 * view picks from the folders its view data lists: in the folder the path
 * names in `root`, a folder in the runbook's folder, or in the repository
 * `from` names. `secret` makes the field sensitive.
 */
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
    does: "list the folders under its root folder",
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

/**
 * Task that names a credential by a reference prop of its own, and makes a
 * repository, whose folder and outputs stand for something outside the
 * session, as GitClone's do (`outsideState`).
 */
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
  /** Pins its provider. */
  provider: Schema.optionalKey(Schema.Literals(["github", "gitlab"])),
  /** Detects from the environment, as GitAuth does from GITHUB_TOKEN. */
  detect: Schema.optionalKey(Schema.Boolean),
  /** Asks its host in the sign-in form (`levelLooks`), with its words for finding nothing. */
  form: Schema.optionalKey(Schema.Boolean),
  /** With `form`, gives its host level a label alone, with no field for a typed host. */
  plainLook: Schema.optionalKey(Schema.Boolean),
  /** Pins its host. */
  host: Schema.optionalKey(Schema.String),
})

/** GitLogin's look of its host level, as GitAuth's of a GitLab host. */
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

/**
 * Credential: gives environment, and a git credential to blocks that name it
 * in `gitAuthId`: GITHUB_TOKEN's for github.com, else GITLAB_TOKEN's for
 * gitlab.com. Its login stands for an account outside the session, as
 * GitAuth's does (`outsideState`).
 */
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
  outsideState: true,
  envNames: ["GITHUB_TOKEN", "GITLAB_TOKEN"],
  outputs: () => ({ user: { sensitive: false } }),
  request: (p) => ({
    detect: p.detect === true ? [{ kind: "env" as const, prefix: Option.none() }] : [],
    pins: {
      ...(p.provider === undefined ? {} : { provider: p.provider }),
      ...(p.host === undefined ? {} : { host: p.host }),
    },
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

/** A detection source as AwsAuth's `detectCredentials` lists one: the environment, or a block's outputs. */
const CloudSource = Schema.Union([Schema.Literal("env"), Schema.Struct({ block: BlockId })])

/** Two regions to pick from, as a block's look lists them. */
export const TOY_PICKER: FieldPicker = {
  choices: [
    { value: "us-east-1", label: "US East (N. Virginia)" },
    { value: "eu-west-1", label: "Europe (Ireland)" },
  ],
  search: "Search regions...",
  noMatch: "No region found.",
  none: "No default region",
}

/** CloudLogin's look of its `keys` method, which names a field the method lacks, and none of `sso`. */
const CLOUD_LOOKS: { readonly [method: string]: MethodLook } = {
  keys: {
    icon: "key-round",
    description: "Signs in with **access keys**.",
    submit: "Use keys",
    help: [{ question: "Where are my keys?", answer: "In the [console](https://example.com)." }],
    fields: {
      accessKey: { placeholder: "AKIAEXAMPLE", help: "It starts with `AKIA`." },
      // A secret field, a field with a picker and one with choices take no Browse…, whatever the look says.
      // Each of `token`, `region` and `lane` has only the one of the three, so each rule is checked by itself.
      secretKey: { placeholder: "wJalrEXAMPLEKEY", picker: TOY_PICKER, browse: { kind: "file" } },
      token: { browse: { kind: "file" } },
      region: { placeholder: "Select region...", picker: TOY_PICKER, browse: { kind: "file" } },
      zone: { picker: TOY_PICKER, browse: { kind: "file" } },
      lane: { browse: { kind: "file" } },
      keyFile: { placeholder: "/path/to/key.json", browse: { kind: "file" } },
    },
  },
}

/** The look of CloudLogin's `keys` method that says `text` in each place its markdown goes. */
const lookSaying = (text: string): { readonly [method: string]: MethodLook } => ({
  keys: {
    description: text,
    help: [{ question: "Where are my keys?", answer: text }],
    fields: { accessKey: { help: text } },
  },
})

/** CLOUD_LOOKS, its pickers each listing `size` regions. */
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

/**
 * Credential with every part of a request: detection from the environment
 * (off with `detect={false}`) and from an earlier block's outputs, `account`
 * and `role` pins, required scopes, a region setting, a default method and
 * per-method field defaults. Its provider is named "cloud". `keysFrom` names
 * a block directly, a source after the environment. `sources` lists the
 * sources in place of the environment, naming its blocks inside its
 * entries, as AwsAuth's `detectCredentials` does. `named` lists sources
 * the provider names itself, after those. `methods` lists the sign-in
 * methods it offers, as written: an empty list offers every one. Shows
 * `note`, which a reload may change and keep its login (`cosmetic`). Its
 * scope is AwsAuth's, "aws", so `awsAuthId` may name it.
 */
const cloudLogin = defineCredential({
  name: "CloudLogin",
  since: "0.1.0",
  class: "credential",
  props: Schema.Struct({
    account: Schema.optionalKey(Schema.String),
    role: Schema.optionalKey(Schema.String),
    detect: Schema.optionalKey(Schema.Boolean),
    prefix: Schema.optionalKey(Schema.String),
    keysFrom: Schema.optionalKey(BlockId),
    sources: Schema.optionalKey(Schema.Array(CloudSource)),
    named: Schema.optionalKey(Schema.Array(Schema.String)),
    scopes: Schema.optionalKey(Schema.Array(Schema.String)),
    /** Never empty, as AwsAuth's region. */
    region: Schema.optionalKey(Schema.NonEmptyString),
    method: Schema.optionalKey(Schema.String),
    methods: Schema.optionalKey(Schema.Array(Schema.String)),
    defaults: Schema.optionalKey(
      Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String)),
    ),
    /** By level name, the sign-in field that takes the id of a target at the level. */
    levelFields: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    note: Schema.optionalKey(Schema.String),
    /** Draws its methods with `CLOUD_LOOKS`. */
    looks: Schema.optionalKey(Schema.Boolean),
    /** Asks its view for a button to change a Ready block's first level it does not pin. */
    offersChange: Schema.optionalKey(Schema.Boolean),
    /** By level name, the identity kinds whose target at the level the block fixes. */
    changeFixedFor: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
    /** Draws its methods with `CLOUD_LOOKS`, each picker listing this many regions. */
    pickerSize: Schema.optionalKey(Schema.Number),
    /** Draws its `keys` method with this text as each markdown of its look. */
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
    pins: {
      ...(p.account === undefined ? {} : { account: p.account }),
      ...(p.role === undefined ? {} : { role: p.role }),
    },
    requirements: p.scopes === undefined ? [] : [{ kind: "scopes", scopes: p.scopes }],
    settings: p.region === undefined ? {} : { defaultRegion: p.region },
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

/**
 * Ask's props: a question, the answers it asks for, as Iframe's `outputs`,
 * and whether its view is sent its forms' values (`viewValues`), as an
 * Iframe's local page is.
 */
const AskProps = Schema.Struct({
  question: Schema.String,
  answers: Schema.optionalKey(Schema.NonEmptyArray(Schema.String)),
  shares: Schema.optionalKey(Schema.Boolean),
})

/** Ask without answers: a display block that shows its question. */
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

/**
 * Ask with answers: a form with a required field for each, which only its
 * view sets, as Iframe's page sets its outputs.
 */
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

/**
 * A chooser (`Chooser`), as Iframe is: a display block without `answers`,
 * a form with a non-empty array of them. It picks by shape only.
 */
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
