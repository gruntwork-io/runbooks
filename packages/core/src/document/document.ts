import { Array as Arr, Result, Schema, SchemaGetter, SchemaTransformation } from "effect"
import {
  BlockClass,
  BlockId,
  Capability,
  type RunbookFiles,
  RunbookPath,
  type RunbookTexts,
  RunEnding,
  roleKey,
  ShowCondition,
} from "@runbooks/blocks-core/contract"
import { templateText } from "@runbooks/blocks-core/form"
import type { AnyBlock } from "@runbooks/blocks-core/registry"
import type { PatternScope } from "../domain/boilerplate/goRegex.ts"
import { ConfigError, ConfigWarning, Span } from "./configError.ts"
import { ContentHash } from "./contentHash.ts"
import { envNameProblem } from "./envName.ts"
import type { FileFact, RunbookFolderRead } from "./files.ts"
import { TreeNode } from "./tree.ts"
import { ENV_POLICY, type EvaluateMode, holdsAction, parseTemplate } from "./valueTemplate.ts"

export const DocumentHash = Schema.Struct({
  runbook: ContentHash,
  files: Schema.Record(RunbookPath, ContentHash),
  /** Over `runbook` and `files`. */
  combined: ContentHash,
})
export type DocumentHash = typeof DocumentHash.Type

const ENV_NAME_PROBLEMS = {
  notExportable:
    "not a variable name. Use letters, digits and underscores, and don't start with a digit",
  reserved: "a variable Runbooks sets for every script. Pick another name",
} as const

const EnvValue = Schema.Union([Schema.String, Schema.Number, Schema.Boolean]).pipe(
  Schema.decodeTo(Schema.String, {
    decode: SchemaGetter.transform(templateText),
    encode: SchemaGetter.transform((text) => text),
  }),
)

const EnvProp = Schema.Record(Schema.String, EnvValue).check(
  Schema.makeFilter((env: { readonly [name: string]: string }) =>
    Object.entries(env).flatMap(([name, value]) => {
      const problem = envNameProblem(name)
      if (problem !== undefined) return [{ path: [name], issue: ENV_NAME_PROBLEMS[problem] }]
      const template = parseTemplate(value, ENV_POLICY)
      return Result.isFailure(template) ? [{ path: [name], issue: template.failure.message }] : []
    }),
  ),
)

const OneOrMoreIds = Schema.Union([BlockId, Schema.Array(BlockId)]).pipe(
  Schema.decodeTo(Schema.toType(Schema.Array(BlockId)), {
    decode: SchemaGetter.transform((ids) => (typeof ids === "string" ? [ids] : ids)),
    encode: SchemaGetter.transform((ids) => ids),
  }),
)

const TargetName = Schema.String.check(
  Schema.makeFilter((name) =>
    holdsAction(name)
      ? "a name is written as it is, not as a `{{ }}`: Runbooks checks it when the runbook opens"
      : roleKey(name) === ""
        ? 'a name has letters or digits, such as "landing zone"'
        : undefined,
  ),
)

const TargetNames = Schema.Union([TargetName, Schema.Array(TargetName)]).annotate({
  message: 'the names the script needs are a list of text, such as ["landing zone"]',
})

const EnvFromTargets = Schema.StructWithRest(Schema.Struct({ id: BlockId }), [
  Schema.Record(Schema.String, TargetNames),
]).check(
  Schema.makeFilter((written: { readonly [key: string]: unknown }) => {
    const [, more] = Object.keys(written).filter((key) => key !== "id")
    return more === undefined
      ? undefined
      : { path: [more], issue: "an entry takes `id` and one list of names" }
  }),
)

export const EnvFromEntry = Schema.Struct({
  id: BlockId,
  needs: Schema.optionalKey(
    Schema.Struct({ list: Schema.String, names: Schema.Array(Schema.String) }),
  ),
})
export type EnvFromEntry = typeof EnvFromEntry.Type

const EnvFrom = Schema.Union([BlockId, Schema.Array(Schema.Union([BlockId, EnvFromTargets]))])
  .annotate({
    message:
      'it names a block, "login", or lists blocks, ["pick", "login"], or a sign-in with the names a script needs from its list, [{ id: "login", <list>: ["<name>"] }]',
  })
  .pipe(
    Schema.decodeTo(Schema.toType(Schema.Array(EnvFromEntry)), {
      decode: SchemaGetter.transform((written) =>
        (typeof written === "string" ? [written] : written).map((entry): EnvFromEntry => {
          if (typeof entry === "string") return { id: entry }
          const [list, names] = Object.entries(entry).find(([key]) => key !== "id") ?? []
          return list === undefined || names === undefined
            ? { id: entry.id }
            : { id: entry.id, needs: { list, names: typeof names === "string" ? [names] : names } }
        }),
      ),
      encode: SchemaGetter.transform((entries) =>
        entries.map(({ id, needs }) =>
          needs === undefined ? id : { id, [needs.list]: needs.names },
        ),
      ),
    }),
  )

const Ending = RunEnding.annotate({
  message: 'its `status` is "success", "warn" or "fail", or a list of them',
})

const Endings = Schema.Union([Ending, Schema.Array(Ending)])
  .annotate({ message: 'its `status` is "success", "warn" or "fail", or a list of them' })
  .pipe(
    Schema.decodeTo(Schema.toType(Schema.Array(RunEnding)), {
      decode: SchemaGetter.transform((status) => (typeof status === "string" ? [status] : status)),
      encode: SchemaGetter.transform((status) => status),
    }),
    Schema.refine(Arr.isReadonlyArrayNonEmpty, {
      message: 'its `status` lists one result or more, such as status: ["warn", "fail"]',
    }),
  )

const SHOW_WHEN_BLOCK_KEYS: ReadonlySet<string> = new Set(["id", "status"])

const ShowWhenBlock = Schema.Record(Schema.String, Schema.Unknown)
  .annotate({
    message:
      'it names a block and the results of its run that show this one, such as showWhenBlock={{ id: "check-plan", status: "fail" }}',
  })
  .check(
    Schema.makeFilter((written) =>
      Object.keys(written)
        .filter((key) => !SHOW_WHEN_BLOCK_KEYS.has(key))
        .map((key) => ({ path: [key], issue: "it takes only `id` and `status`" })),
    ),
  )
  .pipe(
    Schema.decodeTo(
      Schema.Struct({
        id: BlockId.pipe(
          Schema.annotateKey({
            messageMissingKey: "it needs the `id` of the block whose result shows this one",
          }),
        ),
        status: Endings.pipe(
          Schema.annotateKey({
            messageMissingKey:
              'it needs a `status`: "success", "warn" or "fail", or a list of them',
          }),
        ),
      }),
      SchemaTransformation.passthroughSupertype(),
    ),
  )

export const SharedProps = Schema.Struct({
  title: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The block's heading, which also names the block to an agent. It can read inputs and outputs, as `{{ .inputs.name }}`.",
    }),
  ),
  description: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "Text under the block's heading. It can read inputs and outputs, as `title` can.",
    }),
  ),
  autoCollapse: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Whether the block folds down to its heading once it's done. Its **Show** button shows the block in full again.",
      default: false,
    }),
  ),
  inputsId: Schema.optionalKey(
    OneOrMoreIds.annotate({
      description:
        "ID of a form block, or an array of IDs, whose values the block's props read, as `{{ .inputs.name }}`. Later IDs override earlier ones.",
    }),
  ),
  dependsOn: Schema.optionalKey(
    OneOrMoreIds.annotate({
      description:
        "ID of a block, or an array of IDs, that must be done before this block can run. A block that ended with a warning counts.",
    }),
  ),
  suggestFrom: Schema.optionalKey(
    OneOrMoreIds.annotate({
      description:
        "ID of a sign-in block, or an array of IDs with one block per provider, that the form's `x-suggest` fields name by provider. The form never waits for it. What reads the form waits for each shown field that has `prefill: current`, or reads such a field, until the sign-in is done or a value is typed. A login with no such item leaves the field empty, and what reads the form runs: add `validations: [required]` to stop that.",
    }),
  ),
  envFrom: Schema.optionalKey(
    EnvFrom.annotate({
      description:
        "ID of a block, or an array of IDs, whose variables a run gets: what a script wrote to `$RUNBOOK_ENV`, or a sign-in block's credentials. Later IDs override earlier ones, and each may appear once. The block can't run until each one is done. In the array, `{ id, <list>: [\"<name>\"] }` also names what the script needs from a list the sign-in block has, as that block's page shows: the block can't run until the sign-in reaches each.",
    }),
  ),
  env: Schema.optionalKey(
    EnvProp.annotate({
      description:
        'Variables a run gets, by name, such as `env={{ REGION: "{{ .inputs.Region }}", DEBUG: true }}`. A value is a string, a number or a boolean. A string can hold `{{ .inputs.<name> }}`, `{{ .outputs.<block>.<key> }}`, and `{{ if }}`, `{{ else if }}`, `{{ else }}` and `{{ end }}` whose condition is a value, or `eq` or `ne` of two values: no pipe or other function. The block waits for each value a condition reads and each value in the text a condition picks, and for none in the text left out. Variables `envFrom` gives are overridden.',
    }),
  ),
  exclusive: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Whether the block runs alone: while it runs, no other block that runs commands can start, and it can't start while one is running.",
      default: false,
    }),
  ),
  showWhenBlock: Schema.optionalKey(
    ShowWhenBlock.annotate({
      description:
        'Show this block only while the block `id` names last ran to `status`, one result or a list of them, such as `showWhenBlock={{ id: "check-plan", status: "fail" }}`. Nothing waits for it. While hidden, the block isn\'t a step of the runbook\'s progress, and no one can run it.',
    }),
  ),
})
export type SharedProps = typeof SharedProps.Type

export const EdgeSource = Schema.Union([
  Schema.TaggedStruct("Prop", { prop: Schema.String, capability: Capability }),
  Schema.TaggedStruct("Output", { key: Schema.String, guarded: Schema.Boolean }),
])
export type EdgeSource = typeof EdgeSource.Type

export const Edge = Schema.Struct({
  from: Schema.Int,
  to: Schema.Int,
  source: EdgeSource,
  file: Schema.String,
  span: Span,
  filledIn: Schema.optionalKey(Schema.Literal(true)),
})
export type Edge = typeof Edge.Type

export type BoundBlock<C extends BlockClass = BlockClass> = C extends BlockClass
  ? { readonly class: C; readonly block: Extract<AnyBlock, { readonly class: C }> }
  : never

export interface WrittenInput {
  readonly path: string
  /** Read in a text Runbooks fills in, so which arm it is in decides whether it holds the block. */
  readonly filledIn?: true
  readonly prop?: string
  readonly span: Span
  readonly inFile?: string
}

export interface FilledTemplate {
  readonly text: string
  readonly mode: EvaluateMode
}

export interface NodeName {
  readonly id: BlockId
  readonly idAsWritten: string
}

export interface NodePlace {
  readonly index: number
  readonly tag: string
  readonly shared: SharedProps
  readonly inputs: ReadonlyArray<WrittenInput>
  readonly templates: ReadonlyArray<FilledTemplate>
  readonly nestedIn?: number
  readonly showWhen?: ShowCondition
  readonly span: Span
  readonly files: ReadonlyArray<RunbookPath>
}

type NameOf<C extends BlockClass> = C extends "display" ? Partial<NodeName> : NodeName

export type ConfiguredNode<C extends BlockClass = BlockClass> = C extends BlockClass
  ? NodePlace &
      NameOf<C> &
      BoundBlock<C> & {
        readonly _tag: "Configured"
        readonly props: unknown
      }
  : never

export type MisconfiguredNode<C extends BlockClass = BlockClass> = NodePlace &
  Partial<NodeName> &
  BoundBlock<C> & {
    readonly _tag: "Misconfigured"
    readonly errors: Arr.NonEmptyReadonlyArray<ConfigError>
    readonly readable?: ReadableProps
  }

export interface ReadableProps {
  readonly props: unknown
  /** The wrong props left out of `props`. Empty when the block's faults are elsewhere. */
  readonly without: ReadonlySet<string>
}

export type BlockNode = ConfiguredNode | MisconfiguredNode

/** What a block's values are read from: each form its `inputsId` names, once, in that order, then the block itself. `undefined` for an id no block has. */
export const valueSources = <A>(
  { shared }: { readonly shared: SharedProps },
  self: A,
  byId: (id: BlockId) => A | undefined,
): ReadonlyArray<A | undefined> => [...Array.from(new Set(shared.inputsId), byId), self]

export const withError = (node: BlockNode, error: ConfigError): MisconfiguredNode => {
  if (node._tag === "Misconfigured") return { ...node, errors: [...node.errors, error] }
  const { _tag, props: _props, ...fields } = node
  return { ...fields, _tag: "Misconfigured", errors: [error] }
}

export const FrontMatter = Schema.Struct({
  runbooks: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
})
export type FrontMatter = typeof FrontMatter.Type

export interface RunbookDocument {
  readonly file: string
  readonly frontMatter: FrontMatter
  readonly tree: TreeNode
  readonly blocks: ReadonlyArray<BlockNode>
  readonly edges: ReadonlyArray<Edge>
  readonly hash: DocumentHash
  readonly warnings: ReadonlyArray<ConfigWarning>
}

export type ParseResult =
  | {
      readonly _tag: "Parsed"
      readonly document: RunbookDocument
      readonly texts: ReadonlyMap<number, RunbookTexts>
      readonly fileBytes: ReadonlyMap<number, RunbookFiles>
      readonly scriptBlocks: ReadonlySet<number>
      readonly source: string
      readonly files: ReadonlyMap<RunbookPath, FileFact>
      readonly runbookFolder: RunbookFolderRead | undefined
      readonly patterns: PatternScope
    }
  | {
      readonly _tag: "Invalid"
      readonly errors: readonly [ConfigError, ...ReadonlyArray<ConfigError>]
      readonly warnings: ReadonlyArray<ConfigWarning>
    }
