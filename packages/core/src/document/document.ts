/**
 * A runbook, parsed once in the core into data. Nothing in it is ever
 * evaluated: the renderer walks `tree`, and the engine reads `blocks` and
 * `edges`. Every client gets the same document.
 */
import { Array as Arr, Result, Schema, SchemaGetter, SchemaTransformation } from "effect"
import {
  BlockClass,
  BlockId,
  Capability,
  RunbookPath,
  type RunbookTexts,
  RunEnding,
  ShowCondition,
} from "@runbooks/blocks-core/contract"
import { templateText } from "@runbooks/blocks-core/form"
import { byPlace, ConfigError, ConfigWarning, Span } from "./configError.ts"
import type { FileFact } from "./files.ts"
import { parseValueTemplate } from "./valueTemplate.ts"

// ---------------------------------------------------------------------------
// Content hash
// ---------------------------------------------------------------------------

/** `sha256:` and 64 lowercase hex digits. */
export const ContentHash = Schema.String.check(Schema.isPattern(/^sha256:[0-9a-f]{64}$/)).pipe(
  Schema.brand("ContentHash"),
)
export type ContentHash = typeof ContentHash.Type

/**
 * What trust and resume are keyed by. A change to the runbook or to any file
 * a block names (its script, its template folder) changes `combined`.
 */
export const DocumentHash = Schema.Struct({
  runbook: ContentHash,
  /** Each file or folder in a block's `runbookFiles`. A folder hashes its sorted tree. */
  files: Schema.Record(RunbookPath, ContentHash),
  /** Over `runbook` and `files`, in path order. */
  combined: ContentHash,
})
export type DocumentHash = typeof DocumentHash.Type

// ---------------------------------------------------------------------------
// Environment variable names
// ---------------------------------------------------------------------------

/**
 * Whether Runbooks sets `name` for every run: `RUNBOOK_OUTPUT`, `RUNBOOK_ENV`
 * and the rest of the `RUNBOOK_` names, `GENERATED_FILES` and `REPO_FILES`.
 * Nothing else a run's environment is built from may set one.
 */
export const isReservedEnvName = (name: string): boolean =>
  name.startsWith("RUNBOOK_") || name === "GENERATED_FILES" || name === "REPO_FILES"

/** What POSIX allows a shell to export. */
const EXPORTABLE = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Why a run's environment cannot take `name`, if it cannot. */
export const envNameProblem = (name: string): "notExportable" | "reserved" | undefined =>
  !EXPORTABLE.test(name) ? "notExportable" : isReservedEnvName(name) ? "reserved" : undefined

const ENV_NAME_PROBLEMS = {
  notExportable:
    "not a variable name. Use letters, digits and underscores, and don't start with a digit",
  reserved: "a variable Runbooks sets for every script. Pick another name",
} as const

/** An `env` value: text, or a number or boolean, which is its text as a template prints it. */
const EnvValue = Schema.Union([Schema.String, Schema.Number, Schema.Boolean]).pipe(
  Schema.decodeTo(Schema.String, {
    decode: SchemaGetter.transform(templateText),
    encode: SchemaGetter.transform((text) => text),
  }),
)

/**
 * A block's `env`: variables by name, each value a template the engine fills
 * in when a run starts (`./valueTemplate.ts`). Each name is checked here, on
 * the whole record, because a record's key schema drops a key it refuses
 * rather than failing, which would leave the variable silently unset.
 */
const EnvProp = Schema.Record(Schema.String, EnvValue).check(
  Schema.makeFilter((env: { readonly [name: string]: string }) =>
    Object.entries(env).flatMap(([name, value]) => {
      const problem = envNameProblem(name)
      if (problem !== undefined) return [{ path: [name], issue: ENV_NAME_PROBLEMS[problem] }]
      const template = parseValueTemplate(value)
      return Result.isFailure(template) ? [{ path: [name], issue: template.failure.message }] : []
    }),
  ),
)

// ---------------------------------------------------------------------------
// Shared props
// ---------------------------------------------------------------------------

/**
 * The props the host owns for every block of a class, decoded by the parser
 * so no block repeats them. Which apply depends on the class and on the
 * block's effects; one that does not apply is an `unknownProp` warning.
 */
/**
 * One block's id, or a list of them, decoded to the list. The docs give
 * `inputsId` and `dependsOn` as `string | string[]`, and runbooks write both
 * (`inputsId="config"` and `inputsId={["config", "region"]}`).
 */
const OneOrMoreIds = Schema.Union([BlockId, Schema.Array(BlockId)]).pipe(
  Schema.decodeTo(Schema.toType(Schema.Array(BlockId)), {
    decode: SchemaGetter.transform((ids) => (typeof ids === "string" ? [ids] : ids)),
    encode: SchemaGetter.transform((ids) => ids),
  }),
)

/** One of `showWhenBlock`'s `status`es. */
const Ending = RunEnding.annotate({
  message: 'its `status` is "success", "warn" or "fail", or a list of them',
})

/** `showWhenBlock`'s `status`: one ending or a list of them, decoded to the list. */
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

/** The keys `showWhenBlock` takes: an author who writes another meant something it ignores. */
const SHOW_WHEN_BLOCK_KEYS: ReadonlySet<string> = new Set(["id", "status"])

/**
 * `showWhenBlock={{ id: "check-plan", status: "fail" }}`, as today's, with
 * no other key.
 */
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
  /**
   * Text the block shows in its header, filled (the block contract's
   * Filling). Each reference in it is checked as any reference is, but
   * nothing waits for it, and it shows as written until it has a value.
   */
  title: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The block's heading, which also names the block to an agent. It can read inputs and outputs, as `{{ .inputs.name }}`.",
    }),
  ),
  /**
   * As `title`, under it. A display block draws itself, with no header, so
   * it takes a description only as a prop of its own, as Admonition does.
   */
  description: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "Text under the block's heading. It can read inputs and outputs, as `title` can.",
    }),
  ),
  /** Fold the block to its header once it is done. */
  autoCollapse: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Whether the block folds down to its heading once it's done. Click it to show the block in full again.",
      default: false,
    }),
  ),
  /** Any block: the forms whose values its props, its title and its description read (capability `values`). */
  inputsId: Schema.optionalKey(
    OneOrMoreIds.annotate({
      description:
        "ID of a form block, or an array of IDs, whose values the block's props read, as `{{ .inputs.name }}`. Later IDs override earlier ones.",
    }),
  ),
  /** Task: blocks that must be done first (capability `run`). */
  dependsOn: Schema.optionalKey(
    OneOrMoreIds.annotate({
      description:
        "ID of a block, or an array of IDs, that must be done before this block can run. A block that ended with a warning counts.",
    }),
  ),
  /** Task with the `process` effect: environment sources, in order, later winning (capability `env`). */
  envFrom: Schema.optionalKey(
    OneOrMoreIds.annotate({
      description:
        "ID of a block, or an array of IDs, whose variables a run gets: what a script wrote to `$RUNBOOK_ENV`, or a sign-in block's credentials. Later IDs override earlier ones, and each may appear once. The block can't run until each one is done.",
    }),
  ),
  /** Task with the `process` effect: variables set last, before the reserved `RUNBOOK_*` ones. Each value's `{{ }}` is filled in when a run starts. */
  env: Schema.optionalKey(
    EnvProp.annotate({
      description:
        'Variables a run gets, by name, such as `env={{ REGION: "{{ .inputs.Region }}", DEBUG: true }}`. A value is a string, a number or a boolean, and can read inputs and outputs. Variables `envFrom` gives are overridden.',
    }),
  ),
  /**
   * Task: show only while the block `id` names last ran to one of `status`'s
   * endings (`BlockNode.showWhen`). The block it names is checked as a
   * reference (capability `run`), but nothing waits for it.
   */
  showWhenBlock: Schema.optionalKey(
    ShowWhenBlock.annotate({
      description:
        'Show this block only while the block `id` names last ran to `status`, one result or a list of them, such as `showWhenBlock={{ id: "check-plan", status: "fail" }}`. Nothing waits for it. While hidden, the block isn\'t a step of the runbook\'s progress, and no one can run it.',
    }),
  ),
})
export type SharedProps = typeof SharedProps.Type

// ---------------------------------------------------------------------------
// The reference graph
// ---------------------------------------------------------------------------

/** How one block came to depend on another. */
export const EdgeSource = Schema.Union([
  Schema.TaggedStruct("Prop", { prop: Schema.String, capability: Capability }),
  /**
   * `{{ .outputs.<id>.<key> }}` in a prop or a template file: the
   * extractor's `OutputReference`.
   * `guarded`: behind a `hasKey` guard for the key, so the target must have
   * run but the key may be absent. A key is required if any edge to it is not.
   */
  Schema.TaggedStruct("Output", { key: Schema.String, guarded: Schema.Boolean }),
])
export type EdgeSource = typeof EdgeSource.Type

/**
 * One reference between two blocks, each named by its index in
 * `RunbookDocument.blocks`, as the tree's `block` nodes are. A display
 * block makes only those its `inputsId` names. A `{{ }}` reference in text
 * a block only shows (a display block's props, any block's `title` and
 * `description`) makes none: it is checked as any reference is, but
 * nothing waits for it.
 */
export const Edge = Schema.Struct({
  /** The block that reads. */
  from: Schema.Int,
  /** The block it reads from. */
  to: Schema.Int,
  source: EdgeSource,
  /** Where the reference is written. */
  file: Schema.String,
  span: Span,
})
export type Edge = typeof Edge.Type

// ---------------------------------------------------------------------------
// Nodes
// ---------------------------------------------------------------------------

/** One block as written, with its props decoded. */
export const BlockNode = Schema.Struct({
  /** Index in `RunbookDocument.blocks`; the tree's `block` nodes point here. */
  index: Schema.Int,
  /** The tag as written. An alias's tag differs from `block`. */
  tag: Schema.String,
  /** The registry block the tag resolves to. */
  block: Schema.String,
  class: BlockClass,
  /** Absent only for a display block written without one. */
  id: Schema.optionalKey(BlockId),
  /** The id as the author wrote it, for messages. */
  idAsWritten: Schema.optionalKey(Schema.String),
  /**
   * Decoded with the block's own schema, alias locks applied. Typed through
   * the registry. Undefined when they don't decode, which `errors` says.
   */
  props: Schema.Unknown,
  shared: SharedProps,
  /**
   * The inputs its run is given that its templates read
   * (`{{ .inputs.<path> }}`), each once, in the order written: a field's
   * name, or a map field's name and key (`tags.env`). They come from its own
   * props and `env`, not from a script (`ScriptSource`), and not from a
   * `title`, a `description` or a prop its block only shows (`ShownProps`),
   * which are shown, not given to the run.
   */
  inputs: Schema.Array(Schema.String),
  /**
   * For a form that is a task's own (a form block in the task's markdown
   * children): the task's index. Its values are the task's, so it is no
   * progress step and has no Submit: the task's run is what uses them.
   */
  nestedIn: Schema.optionalKey(Schema.Int),
  /**
   * When it, and every block written inside it, shows: a display block's
   * `showWhen` of its props, or a task's `showWhenBlock`. Absent: always.
   * The block it names is checked as any reference is, and makes no edge.
   */
  showWhen: Schema.optionalKey(ShowCondition),
  span: Span,
  /**
   * Each file and folder in the runbook's folder the block names, in the
   * order the parser read them: its `runbookFiles`, then its
   * `runbookFilesFrom`. None when its props don't decode. The document's
   * hash covers each.
   */
  files: Schema.Array(RunbookPath),
  /**
   * The configuration errors in this block, in file order, each with a code
   * from `BlockErrorCode`. A block with any is `Misconfigured` and never runs.
   */
  errors: Schema.Array(ConfigError),
})
export type BlockNode = typeof BlockNode.Type

/**
 * A markdown node: mdast, as JSON. A registered block appears in the tree as
 * `{ type: "block", index, children }`; its children are its markdown
 * children, for a block that takes them.
 */
export interface TreeNode {
  readonly type: string
  readonly children?: ReadonlyArray<TreeNode>
  readonly [field: string]: unknown
}
export const TreeNode: Schema.Codec<TreeNode> = Schema.StructWithRest(
  Schema.Struct({
    type: Schema.String,
    children: Schema.optionalKey(
      Schema.Array(Schema.suspend((): Schema.Codec<TreeNode> => TreeNode)),
    ),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
)

const Text = Schema.optionalKey(Schema.NullOr(Schema.String))
const Flag = Schema.optionalKey(Schema.NullOr(Schema.Boolean))

/**
 * The parts of a tree the window's walk draws (`markdown.tsx` in
 * app-renderer), and what it reads of each: its allowlist, shared with the
 * core so that both read author markdown alike. They are mdast nodes, and
 * the parser's elements and blocks; a part's children are the tree's own.
 * A field's description (`markdownTree`) is built of these only.
 */
export const MarkdownPart = Schema.Union([
  Schema.Struct({
    type: Schema.Literals([
      "root",
      "paragraph",
      "blockquote",
      "emphasis",
      "strong",
      "delete",
      "thematicBreak",
      "break",
      "tableRow",
      "tableCell",
    ]),
  }),
  Schema.Struct({ type: Schema.Literal("heading"), depth: Schema.Literals([1, 2, 3, 4, 5, 6]) }),
  Schema.Struct({
    type: Schema.Literal("list"),
    ordered: Flag,
    start: Schema.optionalKey(Schema.NullOr(Schema.Int)),
    spread: Flag,
  }),
  Schema.Struct({ type: Schema.Literal("listItem"), checked: Flag, spread: Flag }),
  Schema.Struct({ type: Schema.Literals(["text", "inlineCode", "html"]), value: Schema.String }),
  Schema.Struct({ type: Schema.Literal("code"), value: Schema.String, lang: Text }),
  Schema.Struct({ type: Schema.Literal("link"), url: Schema.String, title: Text }),
  Schema.Struct({ type: Schema.Literal("image"), url: Schema.String, alt: Text }),
  Schema.Struct({ type: Schema.Literal("linkReference"), identifier: Schema.String }),
  Schema.Struct({ type: Schema.Literal("imageReference"), identifier: Schema.String, alt: Text }),
  Schema.Struct({
    type: Schema.Literal("definition"),
    identifier: Schema.String,
    url: Schema.String,
    title: Text,
  }),
  Schema.Struct({
    type: Schema.Literals(["footnoteReference", "footnoteDefinition"]),
    identifier: Schema.String,
    label: Text,
  }),
  Schema.Struct({
    type: Schema.Literal("table"),
    align: Schema.optionalKey(
      Schema.NullOr(Schema.Array(Schema.NullOr(Schema.Literals(["left", "right", "center"])))),
    ),
  }),
  Schema.Struct({
    type: Schema.Literals(["mdxJsxFlowElement", "mdxJsxTextElement"]),
    name: Schema.String,
    props: Schema.Record(Schema.String, Schema.Unknown),
  }),
  Schema.Struct({ type: Schema.Literal("block"), index: Schema.Int }),
])
export type MarkdownPart = typeof MarkdownPart.Type

/** The `runbooks:` front matter and anything else the author put there. */
export const FrontMatter = Schema.Struct({
  /** A version range the app must satisfy: ">= 0.31". */
  runbooks: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
})
export type FrontMatter = typeof FrontMatter.Type

// ---------------------------------------------------------------------------
// The document
// ---------------------------------------------------------------------------

export const RunbookDocument = Schema.Struct({
  /** The runbook file. */
  file: Schema.String,
  frontMatter: FrontMatter,
  /** The mdast root, blocks replaced by `block` nodes. */
  tree: TreeNode,
  /** Every block, in document order. */
  blocks: Schema.Array(BlockNode),
  edges: Schema.Array(Edge),
  hash: DocumentHash,
  warnings: Schema.Array(ConfigWarning),
})
export type RunbookDocument = typeof RunbookDocument.Type

/**
 * What parsing returns. A runbook with an error whose code is in
 * `RunbookErrorCode` is `Invalid`, and nothing opens; `errors` then holds
 * every error found, block errors included. Otherwise it is `Parsed`, and
 * each block's errors are on its node.
 */
export type ParseResult =
  | {
      readonly _tag: "Parsed"
      readonly document: RunbookDocument
      /**
       * The text of the files each block names, by the block's index, as the
       * document hashed them. A block's `fields` gets its own, so nothing
       * reads a file again.
       */
      readonly texts: ReadonlyMap<number, RunbookTexts>
      /** The runbook's text, as parsed. */
      readonly source: string
      /**
       * What was at each path a block names, as parsing was given it. The
       * same source parsed with other facts is the runbook with other files.
       */
      readonly files: ReadonlyMap<RunbookPath, FileFact>
    }
  | {
      readonly _tag: "Invalid"
      readonly errors: readonly [ConfigError, ...ReadonlyArray<ConfigError>]
      readonly warnings: ReadonlyArray<ConfigWarning>
    }

/** Every configuration error a parse found, in file order: the runbook's, or each block's. */
export function configErrors(result: ParseResult): ReadonlyArray<ConfigError> {
  if (result._tag === "Invalid") return result.errors
  const { document } = result
  return document.blocks.flatMap((node) => node.errors).sort(byPlace(document.file))
}
