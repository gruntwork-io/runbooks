import type { Array as Arr, Option, Redacted, Result, SchemaAST } from "effect"
import { Effect, Schema, SchemaGetter, Stream } from "effect"
import type { FieldValue, FormSpec, IconName, PathKind } from "./form.ts"
import type { EnvPrefix, GivenText } from "./given.ts"

export const BlockClass = Schema.Literals(["display", "form", "task", "credential"])
export type BlockClass = typeof BlockClass.Type

type OfClass<B, C extends BlockClass> = B extends { readonly class: infer K }
  ? C extends K
    ? B & { readonly class: C }
    : never
  : never

const isOfClass = <B extends { readonly class: BlockClass }, C extends BlockClass>(
  block: B | undefined,
  only: C,
): block is OfClass<B, C> => block?.class === only

export const ifClass = <B extends { readonly class: BlockClass }, C extends B["class"]>(
  block: B | undefined,
  only: C,
): OfClass<B, C> | undefined => (isOfClass(block, only) ? block : undefined)

export const Capability = Schema.Literals(["values", "run", "env", "git-credential", "repository"])
export type Capability = typeof Capability.Type

export const MachineEffect = Schema.Literals([
  "process",
  "files",
  "repository",
  "network",
  "push",
  "browser",
])
export type MachineEffect = typeof MachineEffect.Type

export const ChoiceEffect = MachineEffect.pick(["files", "push"])
export type ChoiceEffect = typeof ChoiceEffect.Type

export const TaskLabels = Schema.Struct({
  run: Schema.String,
  running: Schema.String,
  again: Schema.optionalKey(Schema.String),
  done: Schema.optionalKey(Schema.String),
  size: Schema.optionalKey(Schema.Literal("default")),
  reset: Schema.optionalKey(Schema.String),
})
export type TaskLabels = typeof TaskLabels.Type

export const Notice = Schema.Struct({
  heading: Schema.String,
  message: Schema.String,
})
export type Notice = typeof Notice.Type

export const TaskMessages = Schema.Struct({
  running: Schema.optionalKey(Schema.String),
  success: Schema.optionalKey(Schema.String),
  warning: Schema.optionalKey(Schema.String),
  failure: Schema.optionalKey(Schema.String),
})
export type TaskMessages = typeof TaskMessages.Type

export const TaskFold = Schema.Literals(["form", "outputs", "log"])
export type TaskFold = typeof TaskFold.Type

export type TaskMessagesOf<P> = {
  readonly [K in keyof TaskMessages]?: StringPropOf<P>
}

/** A Go template's field name can't hold a hyphen, so `.outputs.a_b` names the block `a-b`. */
const sameIdAs = SchemaGetter.transform((written: string) => written.replaceAll("-", "_"))

export const ID_WORD = /^[A-Za-z0-9_-]+$/

export const isIdWord = Schema.isPattern(ID_WORD, {
  message: "an id is letters, digits, `-` and `_`, such as deploy-vpc",
})

export const BlockId = Schema.String.check(isIdWord).pipe(
  Schema.decode({ decode: sameIdAs, encode: sameIdAs }),
  Schema.brand("BlockId"),
)
export type BlockId = typeof BlockId.Type

/** The source `TaskInput.envSources` gives a name from the block's own `env`. It holds a space, which no id does. */
export const BLOCK_ENV = "the block's own env" as const

export const requiredTitle = (hint: string) =>
  Schema.String.check(
    Schema.makeFilter((title: string) =>
      title.trim() === "" ? `it holds no text: ${hint}` : undefined,
    ),
  ).annotate({
    description:
      "The block's heading, which it must have: one without it, or with a blank one, is a configuration error. It can read inputs and outputs, as `{{ .inputs.name }}`.",
  })

export const RunbookPath = Schema.NonEmptyString.pipe(Schema.brand("RunbookPath"))
export type RunbookPath = typeof RunbookPath.Type

export type RunbookTexts = ReadonlyMap<string, string>

export const PermissionBits = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 0o777 }),
).pipe(Schema.brand("PermissionBits"))
export type PermissionBits = typeof PermissionBits.Type

export interface RunbookFile {
  readonly bytes: Uint8Array
  readonly mode: PermissionBits
}

export type RunbookFiles = ReadonlyMap<string, RunbookFile>

export type NameSource =
  | { readonly _tag: "Input"; readonly name: string }
  | { readonly _tag: "Output"; readonly block: BlockId; readonly key: string }

export interface NameRead {
  readonly written: string
  readonly source: NameSource
  /** The value, as written, the lookup stands for when it isn't named there, as an item of a list. */
  readonly from?: string
}

export interface NameText {
  readonly text: string
  /** The label of the form's field that holds the text. */
  readonly field?: string
  readonly kind?: "branch"
  /** The runbook file or folder that holds the text; absent when the text is a prop itself. */
  readonly where?: string
  /** The text, as written, that picks at run time the folder that holds the name, or the folder that renders it: present when the task writes the name only if that text picks it. */
  readonly through?: string
  readonly reads: ReadonlyArray<NameRead>
}

export interface WrittenName<P> extends NameText {
  /** Absent when no prop fills the field that holds the text. */
  readonly prop?: StringPropOf<P>
}

export type ReferenceValue = BlockId | ReadonlyArray<BlockId>

export type OutputNames = readonly [string, ...ReadonlyArray<string>]

export interface NestedReference<V, P = any> {
  readonly capability: Exclude<Capability, ResolvedCapability>
  readonly ids: (value: V) => ReadonlyArray<BlockId>
  readonly needsOneOf?: (props: P) => ReadonlyArray<OutputNames>
}

type ReferenceValueProps<P> = {
  readonly [K in keyof P & string]-?: string extends K
    ? never
    : NonNullable<P[K]> extends ReferenceValue
      ? K
      : never
}[keyof P & string]

type CapabilityFor<V extends ReferenceValue> = V extends BlockId
  ? Capability
  : Exclude<Capability, ResolvedCapability>

type OptionalReferences<P> = {
  readonly [K in keyof P & string]?:
    | (NonNullable<P[K]> extends ReferenceValue ? CapabilityFor<NonNullable<P[K]>> : never)
    | NestedReference<NonNullable<P[K]>, P>
}

export type References<P> = {
  readonly [K in ReferenceValueProps<P>]:
    | CapabilityFor<NonNullable<P[K]> & ReferenceValue>
    | NestedReference<NonNullable<P[K]>, P>
} & OptionalReferences<P>

export type ScriptSource<P> =
  | { readonly _tag: "Prop"; readonly prop: StringPropOf<P> }
  | { readonly _tag: "File"; readonly path: RunbookPath }

/** What `sources` gives for props that name no script: the run then only marks the block done, so a second one is refused until a reset. */
export const ONLY_MARKS_DONE = "onlyMarksDone"

export interface TaskScripts<P> {
  readonly sources: (p: P) => Arr.NonEmptyReadonlyArray<ScriptSource<P>> | typeof ONLY_MARKS_DONE
  readonly language?: (p: P, text: string) => string
}

export interface TaskRepository<P, N extends string, K extends string> {
  readonly path: N
  /** The output that holds its folder. */
  readonly output?: K
  readonly listed?: (p: P) => boolean
}

export const RunEnding = Schema.Literals(["success", "warn", "fail"])
export type RunEnding = typeof RunEnding.Type

export const ShowCondition = Schema.Union([
  Schema.TaggedStruct("Result", { block: BlockId, endings: Schema.NonEmptyArray(RunEnding) }),
  Schema.TaggedStruct("Output", {
    block: BlockId,
    key: Schema.String,
    values: Schema.NonEmptyArray(Schema.String),
    negate: Schema.Boolean,
    whenUnknown: Schema.Literals(["show", "hide"]),
  }),
])
export type ShowCondition = typeof ShowCondition.Type

export interface OutputDecl {
  readonly sensitive: boolean
}

export type OutputDecls<K extends string> = { readonly [Key in K]: OutputDecl }

export interface CredentialOutputDecl extends OutputDecl {
  readonly renews?: true
}

export type CredentialOutputDecls = { readonly [output: string]: CredentialOutputDecl }

export interface FormOutputDecl {
  readonly field: string
}

export type FormOutputDecls = { readonly [output: string]: FormOutputDecl }

export type ChildrenSpec<P> =
  | { readonly kind: "none" }
  | { readonly kind: "markdown"; readonly ownForm?: false }
  | { readonly kind: "yaml"; readonly prop: keyof P & string }
  | { readonly kind: "fence"; readonly prop: StringPropOf<P> }

export type InstructionStep =
  | { readonly kind: "text"; readonly markdown: string }
  | { readonly kind: "code"; readonly language: string; readonly code: string }
  | { readonly kind: "link"; readonly label: string; readonly url: string }
export type Instruction = ReadonlyArray<InstructionStep>

export const inlineCode = (written: string): string => {
  const text = written.replace(/\r\n|\r|\n/g, " ")
  const longest = Math.max(0, ...Array.from(text.matchAll(/`+/g), (run) => run[0].length))
  const fence = "`".repeat(longest + 1)
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : ""
  return `${fence}${pad}${text}${pad}${fence}`
}

interface BlockBase<P> {
  readonly name: string
  readonly since: string
  readonly props: Schema.Codec<P, unknown>
  readonly writtenChecks?: readonly [SchemaAST.Check<P>, ...Array<SchemaAST.Check<P>>]
  readonly children: ChildrenSpec<P>
  readonly references: References<P>
  readonly runbookFiles?: (p: P) => ReadonlyArray<RunbookPath>
  /** The engine asks it again with the texts read so far, until it names no new file or the rounds run out (FURTHER_ROUNDS in readFiles.ts). */
  readonly runbookFilesFrom?: (p: P, texts: RunbookTexts) => ReadonlyArray<RunbookPath>
  readonly ignoredSettings?: (
    p: P,
    texts: RunbookTexts,
    written: WrittenAt,
  ) => ReadonlyArray<IgnoredSetting>
  readonly runbookFileNoun?: string
  readonly outputsProp?: (p: P) => (keyof P & string) | undefined
}

const Place = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

export class PropError extends Schema.TaggedError<PropError>()("PropError", {
  prop: Schema.String,
  message: Schema.String,
  at: Schema.optionalKey(Schema.Struct({ file: Schema.String, line: Place, column: Place })),
}) {}

export type WrittenAt = (path: ReadonlyArray<PropertyKey>) => string | undefined

export type IgnoredSettingCode = "numberDefault" | "unknownElementType"

export type IgnoredSetting =
  | {
      readonly _tag: "InChildren"
      readonly path: ReadonlyArray<PropertyKey>
      readonly message: string
      readonly code?: IgnoredSettingCode
    }
  | {
      readonly _tag: "InFile"
      readonly prop: string
      readonly at: NonNullable<PropError["at"]>
      readonly message: string
      readonly code?: IgnoredSettingCode
    }

export type PropErrors = Arr.NonEmptyReadonlyArray<PropError>

export class TaskBlocked extends Schema.TaggedError<TaskBlocked>()("TaskBlocked", {
  by: Schema.Array(BlockId),
}) {}

export const CredentialErrorKind = Schema.Literals([
  "notConfigured",
  "unsupportedProtocolVersion",
  "invalidParams",
  "notSignedIn",
  "expired",
  "pinMismatch",
  "requirementNotMet",
  "accessDenied",
  "interactionRequired",
  "cancelled",
  "timedOut",
  "network",
  "tlsError",
  "toolMissing",
  "internal",
  "providerFailed",
  "unknown",
])
export type CredentialErrorKind = typeof CredentialErrorKind.Type

/** `expired` is a sign-in within EXPIRY_WARNING_MILLIS of its expiry, or past it. */
export const CredentialFailure = Schema.Struct({ block: BlockId, kind: CredentialErrorKind })
export type CredentialFailure = typeof CredentialFailure.Type

export const NeverStarted = Schema.Union([
  Schema.Struct({ why: Schema.Literal("programMissing"), program: Schema.String }),
  Schema.Struct({
    why: Schema.Literal("folderMissing"),
    program: Schema.String,
    folder: Schema.String,
  }),
  Schema.Struct({
    why: Schema.Literal("notPermitted"),
    program: Schema.String,
    folder: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ why: Schema.Literal("refused") }),
  Schema.Struct({ why: Schema.Literal("other"), program: Schema.optionalKey(Schema.String) }),
])
export type NeverStarted = typeof NeverStarted.Type

export class TaskFailed extends Schema.TaggedError<TaskFailed>()("TaskFailed", {
  message: Schema.String,
  exitCode: Schema.optionalKey(Schema.Int),
  verdict: Schema.optionalKey(Schema.Literal(true)),
  credential: Schema.optionalKey(CredentialFailure),
  neverStarted: Schema.optionalKey(NeverStarted),
}) {}

export class TaskCancelled extends Schema.TaggedError<TaskCancelled>()("TaskCancelled", {}) {}

export class TaskTimedOut extends Schema.TaggedError<TaskTimedOut>()("TaskTimedOut", {
  afterMillis: Schema.Int,
}) {}

export const Root = Schema.Literals(["runbook", "working", "generated", "repository"])
export type Root = typeof Root.Type

export class PathOutsideRoot extends Schema.TaggedError<PathOutsideRoot>()("PathOutsideRoot", {
  root: Root,
  path: Schema.String,
  message: Schema.String,
}) {}

export const TaskError = Schema.Union([
  PropError,
  TaskBlocked,
  TaskFailed,
  TaskCancelled,
  TaskTimedOut,
  PathOutsideRoot,
])
export type TaskError = typeof TaskError.Type

export type RunEnv = { readonly [name: string]: Redacted.Redacted<string> }

export interface RepositoryRef {
  readonly block: BlockId
  readonly path: string
  readonly remoteUrl: Option.Option<string>
  readonly branch: Option.Option<string>
  readonly unlisted?: true
}

export interface UncommittedFile {
  readonly path: string
  readonly change: "created" | "modified" | "deleted"
}

export interface EarlierChanges {
  readonly files: ReadonlyArray<UncommittedFile>
  readonly more?: true
}

export interface GitCredentialRef {
  readonly block: BlockId
  readonly provider: string
  readonly host: string
  readonly token: Redacted.Redacted<string>
}

export interface RootedPath {
  readonly root: Root
  readonly path: string
}

export type Roots = { readonly [R in Exclude<Root, "repository">]: string }

export type BlockOutputs = ReadonlyMap<BlockId, ReadonlyMap<string, Redacted.Redacted<string>>>

export type TaskValues = ReadonlyMap<string, Redacted.Redacted<FieldValue>>

export interface SensitiveReads {
  readonly values: ReadonlySet<string>
  readonly outputs: ReadonlyMap<BlockId, ReadonlySet<string>>
}

export interface RunbookFolder {
  /** Its path, as the runbook was opened: a script run by hand reads the folder here. */
  readonly path: string
  /** Its files by their paths from the folder, as Runbooks last read it; none when no block in the runbook runs a script, so the folder was not read, or when it was read but passed a limit, was the home folder or a file system root, or could not be listed. */
  readonly files: Option.Option<RunbookFiles>
  /** A file's path from the folder, `/` separated, for a `path` as the author wrote it; undefined when it isn't strictly inside the folder. */
  readonly placeOf: (path: string) => string | undefined
}

export interface TaskReads {
  readonly values: TaskValues
  readonly notDone?: ReadonlySet<string>
  readonly outputs: BlockOutputs
  readonly sensitive: SensitiveReads
  readonly files: RunbookTexts
  readonly fileBytes: RunbookFiles
  /** The engine always gives it. Its `files` are none when the folder was not read or gave no copy. */
  readonly runbookFolder?: RunbookFolder
}

export interface InstructionView {
  readonly viewDrawn: boolean
}

export const MAX_CHOICE_KEY_CHARS = 64

export type Choice<C extends string> =
  | {
      readonly key: C
      readonly label: string
      readonly personOnly: true
      readonly does?: never
      readonly destructive?: true
      readonly effects?: readonly [ChoiceEffect, ...Array<ChoiceEffect>]
    }
  | {
      readonly key: C
      readonly label: string
      readonly personOnly?: never
      readonly does: string
      readonly destructive?: never
      readonly effects?: never
    }

export interface Question<C extends string = string> {
  readonly subject: string
  readonly subjectLabel?: string
  readonly heading: string
  readonly message: string
  readonly choices: readonly [C, ...Array<C>]
}

export interface QuestionInput<N extends string> {
  readonly values: TaskValues
  readonly paths: { readonly [Name in N]: string }
  readonly roots: Roots
  readonly repository: Option.Option<RepositoryRef>
  readonly earlierChanges?: EarlierChanges
}

export interface RenderedOutput {
  readonly folder: string
  readonly files: ReadonlyArray<string>
  readonly removed: ReadonlyArray<string>
}

export interface TaskQuestion<P, N extends string, C extends string, R> {
  readonly choices: readonly [Choice<C>, ...Array<Choice<C>>]
  /** The engine stops it at a time limit, QUESTION_TIMEOUT in packages/core/src/engine/sessionRequests/asks.ts. */
  readonly ask: (
    p: P,
    input: QuestionInput<N>,
  ) => Effect.Effect<Option.Option<Question<C>>, never, R>
}

interface Resolved {
  readonly repository: { readonly key: "repository"; readonly value: RepositoryRef }
  readonly "git-credential": { readonly key: "gitCredential"; readonly value: GitCredentialRef }
}

type ResolvedCapability = keyof Resolved

type PropsNaming<X, Cap extends Capability> = {
  readonly [K in keyof X]-?: X[K] extends Cap ? K : never
}[keyof X]

type RequiredNaming<P, X, Cap extends Capability> = [PropsNaming<X, Cap>] extends [never]
  ? false
  : {} extends Pick<P, PropsNaming<X, Cap> & keyof P>
    ? false
    : true

type Given<Cap extends ResolvedCapability, Required extends boolean> = Required extends true
  ? { readonly [Key in Resolved[Cap]["key"]]: Resolved[Cap]["value"] }
  : { readonly [Key in Resolved[Cap]["key"]]?: Resolved[Cap]["value"] }

export type ReferencedBy<P, X> = ([PropsNaming<X, "repository">] extends [never]
  ? {}
  : Given<"repository", RequiredNaming<P, X, "repository">>) &
  ([PropsNaming<X, "git-credential">] extends [never] ? {} : Given<"git-credential", false>)

interface RequiredGitCredential {
  readonly "A required prop can't name a git credential block: when its values hold none, a run uses the environment's tokens. Make the prop optional.": never
}

type Refused<P, X> =
  RequiredNaming<P, X, "git-credential"> extends true ? RequiredGitCredential : {}

interface NotAPropOfTheTask {
  readonly "A task's references name its props by their names, and the block has no prop of this name.": never
}

type NotPropsOfTheTask<P, X> = {
  readonly [K in Exclude<keyof X, keyof References<P>>]: NotAPropOfTheTask
}

export type TaskInput<N extends string = never, C extends string = string, G = {}> = TaskInputOwn<
  N,
  C
> &
  G

interface TaskInputOwn<N extends string, C extends string> extends TaskReads {
  readonly env: RunEnv
  readonly cwd: string
  readonly roots: Roots
  readonly paths: { readonly [Name in N]: string }
  readonly envSources: ReadonlyMap<string, BlockId | typeof BLOCK_ENV>
  readonly answer: Option.Option<C>
  readonly rendered?: RenderedOutput
  readonly findings?: Schema.Json
  readonly earlierChanges?: EarlierChanges
}

export type ResumedCheck =
  | { readonly _tag: "Gone"; readonly notice: Notice }
  | { readonly _tag: "Changed"; readonly notice: Notice }

export interface ResumedRun {
  readonly env: RunEnv
  /** A repository's `branch` is the one the session last left it on, which a later block may have changed. */
  readonly repository: Option.Option<RepositoryRef>
  readonly findings?: Schema.Json
  readonly namedRepository?: RepositoryRef
}

export type TaskEvent<K extends string, F = never> =
  | {
      readonly _tag: "Log"
      readonly stream: "stdout" | "stderr"
      readonly line: string
      readonly cut?: number
    }
  | { readonly _tag: "Output"; readonly key: K; readonly value: string }
  | {
      readonly _tag: "File"
      readonly path: string
      readonly change: "created" | "modified" | "deleted"
    }
  | { readonly _tag: "Warning"; readonly message: string; readonly optional?: true }
  | { readonly _tag: "ExitWarning"; readonly exitCode: number }
  | { readonly _tag: "Findings"; readonly findings: F }
  | { readonly _tag: "CheckedOut"; readonly branch: string }
  | {
      readonly _tag: "EarlierChanges"
      readonly files: ReadonlyArray<UncommittedFile>
      readonly more?: true
    }

const WARNING_EXIT_CODE = 2

export const endWithExitCode = (exitCode: number): Stream.Stream<TaskEvent<never>, TaskFailed> => {
  switch (exitCode) {
    case 0:
      return Stream.empty
    case WARNING_EXIT_CODE:
      return Stream.make({ _tag: "ExitWarning", exitCode: WARNING_EXIT_CODE })
    default:
      return Stream.fail(
        new TaskFailed({ message: `The script exited with code ${exitCode}.`, exitCode }),
      )
  }
}

export interface ViewInput {
  readonly values: ReadonlyMap<string, FieldValue>
  readonly outputs: ReadonlyMap<BlockId, ReadonlyMap<string, string>>
  readonly roots: Roots
  readonly repository: Option.Option<RepositoryRef>
}

/** What fills in the `{{ }}` of each prop that is a template: Boilerplate, which renders the text as a file's, so no view draws it filled, or Runbooks, which puts each value in its place. View data waits for what they read. */
export type Templates<P> = { readonly [K in StringPropOf<P>]?: "boilerplate" | "runbooks" }

export interface ReadViewData<P, V, R> {
  readonly schema: Schema.Codec<V, Schema.Json>
  readonly does: string
  readonly read: (p: P, input: ViewInput) => Effect.Effect<V, never, R>
}

export interface PassedViewData<P, V> {
  readonly schema: Schema.Codec<V, Schema.Json>
  readonly passes: (p: P) => boolean
  readonly pass: (p: P, values: Readonly<Record<string, FieldValue>>) => V
}

export type ViewData<P, V, R> = ReadViewData<P, V, R> | PassedViewData<P, V>

/** What a block's read gives when what the block shows couldn't be made, for a client that draws no view: `runbooks test` fails a display block's step with its message. */
export const ViewFailed = Schema.TaggedStruct("Failed", { message: Schema.String })

export interface LookupInput {
  readonly gitCredential: Option.Option<GitCredentialRef>
  readonly repository: Option.Option<RepositoryRef>
}

export class LookupFailed extends Schema.TaggedError<LookupFailed>()("LookupFailed", {
  message: Schema.String,
}) {}

export class LookupBadRequest extends Schema.TaggedError<LookupBadRequest>()("LookupBadRequest", {
  message: Schema.String,
}) {}

export interface Lookup<P, R> {
  readonly does: string
  readonly answer: (
    p: P,
    input: LookupInput,
    request: Schema.Json,
  ) => Effect.Effect<Schema.Json, LookupFailed | LookupBadRequest, R>
}

export const defineLookup = <P, Q, A, R>(lookup: {
  readonly does: string
  readonly request: Schema.Codec<Q, Schema.Json>
  readonly reply: Schema.Codec<A, Schema.Json>
  readonly answer: (p: P, input: LookupInput, request: Q) => Effect.Effect<A, LookupFailed, R>
}): Lookup<P, R> => ({
  does: lookup.does,
  answer: (p, input, request) =>
    Schema.decodeUnknownEffect(lookup.request)(request).pipe(
      Effect.mapError((error) => new LookupBadRequest({ message: error.message })),
      Effect.flatMap((decoded) => lookup.answer(p, input, decoded)),
      Effect.flatMap((answered) =>
        Schema.encodeEffect(lookup.reply)(answered).pipe(
          Effect.mapError(
            () => new LookupFailed({ message: "The lookup's answer doesn't fit its own schema." }),
          ),
        ),
      ),
    ),
})

export type DisplayBlock<P, V = never, R = never> = DisplayBase<P> & DisplayViewData<P, V, R>

type DisplayViewData<P, V, R> =
  | {
      readonly viewData?: PassedViewData<P, V>
      readonly templates?: Templates<P>
    }
  | {
      readonly viewData: ReadViewData<P, V, R>
      readonly templates: Templates<P>
    }

export interface DisplayBase<P> extends Omit<BlockBase<P>, "references"> {
  readonly class: "display"
  readonly references: OptionalReferences<P>
  readonly shown?: { readonly markdown?: ReadonlyArray<StringPropOf<P>> }
  readonly page?: { readonly noun: string }
  readonly showWhen?: (p: P) => ShowCondition
}

export type StringPropOf<P> = {
  readonly [K in keyof P]-?: NonNullable<P[K]> extends string ? K : never
}[keyof P] &
  string

export interface ShownProps<P, S extends keyof P & string> {
  readonly props: ReadonlyArray<S>
  readonly markdown?: ReadonlyArray<StringPropOf<Pick<P, S>>>
  readonly nestedMarkdown?: {
    readonly [K in S]?: (value: NonNullable<P[K]>) => { readonly [key: string]: string }
  }
}

export type NestedMarkdownKey<P> = `${keyof P & string}.${string}`

export const nestedMarkdownKey = <P>(prop: keyof P & string, key: string): NestedMarkdownKey<P> =>
  `${prop}.${key}`

type CosmeticProps<P> = ReadonlyArray<StringPropOf<P>>

export interface FormBlock<
  P,
  S extends keyof P & string = never,
  V = never,
  R = never,
> extends BlockBase<P> {
  readonly class: "form"
  readonly outputs: (p: P) => FormOutputDecls
  readonly fields: (p: P, files: RunbookTexts) => Effect.Effect<FormSpec, PropErrors>
  readonly shown?: ShownProps<P, S>
  readonly cosmetic?: CosmeticProps<P>
  readonly viewData?: ViewData<P, V, R>
}

export type TaskCapability = Exclude<Capability, "run" | "git-credential" | "repository">

export interface SourceFolder {
  readonly folder: string
  readonly of: string
  readonly instead: string
  /** What the folder is when the text alone says it can't be in the runbook's folder, and what `instead` then adds. */
  readonly elsewhere?: { readonly is: string; readonly where?: string } | undefined
  readonly file: string
  readonly line: number
  readonly column: number
}

export interface TaskBlock<
  P,
  K extends string,
  R,
  N extends string = never,
  S extends keyof P & string = never,
  F = never,
  C extends string = string,
  V = never,
  G = {},
> extends BlockBase<P> {
  readonly class: "task"
  readonly provides?: ReadonlyArray<TaskCapability>
  readonly effects: ReadonlyArray<MachineEffect>
  /** What, of its `effects`, it can't do with these props. Never a push: `runbooks test` refuses to run what declares one. */
  readonly unusedEffects?: (p: P) => ReadonlyArray<Exclude<MachineEffect, "push">>
  readonly icon?: IconName
  readonly outputs: (p: P) => OutputDecls<K>
  readonly fields?: (p: P, files: RunbookTexts) => Effect.Effect<FormSpec, PropErrors>
  readonly inheritsFields?: true
  readonly paths?: (p: P, values: TaskValues) => { readonly [Name in N]: RootedPath }
  /** The names of the files and folders the task writes and of the branches it works on, each as written before any value fills it, and the values each reads. `fieldTexts` holds the text of each field of the task's own form that isn't declared sensitive: its default at load, and at a run what it holds, as written where that reads a sensitive value. A name that reads a sensitive value is refused: a file's or folder's name is shown wherever files are listed, and a branch's with its repository. A task that can't list every name it could write fails, and is refused when a name could read a sensitive value. A task with the `files` effect, `repository` or `renderOutput` must give it, as an empty list when no author or form fills a name it writes: leaving it out skips the check. */
  readonly writtenNames?: (
    p: P,
    files: RunbookTexts,
    fieldTexts: ReadonlyMap<string, string>,
  ) => Result.Result<ReadonlyArray<WrittenName<P>>, PropError>
  readonly repository?: TaskRepository<NoInfer<P>, N, K>
  readonly sourceFolders?: (p: P, files: RunbookTexts) => ReadonlyArray<SourceFolder>
  readonly question?: TaskQuestion<P, N, C, R>
  readonly scripts?: TaskScripts<NoInfer<P>>
  readonly timeLimit?: (p: P) => number | undefined
  readonly freshPath?: true
  readonly templates?: Templates<P>
  readonly run: (p: P, input: TaskInput<N, C, G>) => Stream.Stream<TaskEvent<K, F>, TaskError, R>
  readonly renderOutput?: "output" extends N
    ? (p: P, reads: TaskReads, into: string) => Effect.Effect<void, TaskError, R>
    : never
  readonly findings?: Schema.Codec<F, Schema.Json>
  readonly instruction: (p: P, reads: TaskReads, view?: InstructionView) => Instruction
  readonly labels?: (p: P, values: TaskValues) => TaskLabels
  readonly finishesSession?: true
  readonly folds?: ReadonlyArray<TaskFold>
  readonly checkResumed?: (
    p: P,
    resumed: ResumedRun,
  ) => Effect.Effect<Option.Option<ResumedCheck>, never, R>
  readonly outsideState?: true
  readonly shown?: ShownProps<P, S>
  readonly messages?: TaskMessagesOf<P>
  readonly cosmetic?: CosmeticProps<P>
  readonly viewData?: ReadViewData<P, V, R>
  readonly lookup?: Lookup<P, R>
}

export interface CredentialRequest {
  readonly detect: ReadonlyArray<DetectSource>
  readonly pins: { readonly [level: string]: GivenText }
  readonly requirements: ReadonlyArray<Requirement>
  readonly settings: { readonly [name: string]: GivenText }
  readonly methods: Option.Option<Arr.NonEmptyReadonlyArray<string>>
  readonly defaultMethod: Option.Option<string>
  readonly methodDefaults: { readonly [method: string]: { readonly [field: string]: string } }
  readonly methodLooks?: { readonly [method: string]: MethodLook }
  readonly levels?: { readonly [level: string]: LevelRequest }
  readonly nothingFoundHint?: string
}

export interface LevelRequest {
  /** The sign-in form's field for a target of this level. */
  readonly field?: string
  /** Its place in the sign-in form, which then asks for it. */
  readonly look?: LevelLook
  /** Said under the list of its targets. */
  readonly hint?: string
  readonly offersChange?: boolean
  /** The kinds of identity that can't change it. */
  readonly fixedFor?: ReadonlyArray<string>
}

export interface LevelLook {
  readonly label: string
  readonly typed?: {
    readonly label: string
    readonly placeholder?: string
    readonly help?: string
  }
}

export interface MethodLook {
  readonly icon?: IconName
  readonly description?: string
  readonly submit?: string
  readonly help?: ReadonlyArray<{ readonly question: string; readonly answer: string }>
  readonly fields?: {
    readonly [field: string]: {
      readonly placeholder?: string
      readonly help?: string
      readonly picker?: FieldPicker
      readonly browse?: { readonly kind: PathKind }
    }
  }
}

export interface FieldPicker {
  readonly choices: ReadonlyArray<{ readonly value: string; readonly label: string }>
  readonly search: string
  readonly noMatch: string
  readonly none?: string
}

export type DetectSource =
  | { readonly kind: "env"; readonly prefix: Option.Option<EnvPrefix> }
  | { readonly kind: "outputs"; readonly from: BlockId }
  | { readonly kind: "named"; readonly name: string }

export const Requirement = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("scopes"), scopes: Schema.Array(Schema.String) }),
  Schema.Struct({
    kind: Schema.Literal("roles"),
    roles: Schema.Array(
      Schema.Struct({ role: Schema.String, scope: Schema.optionalKey(Schema.String) }),
    ),
  }),
])
export type Requirement = typeof Requirement.Type

export const MAX_CHECKED_TARGETS = 10
export const MAX_TARGET_CHARS = 253
const CheckedTarget = Schema.String.check(Schema.isMaxLength(MAX_TARGET_CHARS))
export const LeftOut = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

export class CredentialError extends Schema.TaggedError<CredentialError>()("CredentialError", {
  kind: CredentialErrorKind,
  message: Schema.String,
  unmet: Schema.optionalKey(Schema.Array(Requirement)),
  unmetMore: Schema.optionalKey(LeftOut),
  tool: Schema.optionalKey(Schema.Struct({ name: Schema.String, installUrl: Schema.String })),
  interaction: Schema.optionalKey(
    Schema.Struct({
      level: Schema.String,
      id: Schema.String,
      name: Schema.optionalKey(Schema.String),
    }),
  ),
  checked: Schema.optionalKey(
    Schema.Struct({
      refused: Schema.Array(CheckedTarget).check(Schema.isMaxLength(MAX_CHECKED_TARGETS)),
      refusedMore: Schema.optionalKey(LeftOut),
      unchecked: Schema.Array(
        Schema.Struct({ target: CheckedTarget, limit: Schema.Literals(["count", "time"]) }),
      ).check(Schema.isMaxLength(MAX_CHECKED_TARGETS)),
      uncheckedMore: Schema.optionalKey(LeftOut),
    }),
  ),
}) {}

export const MAX_REACH_ROLES = 20

export const MAX_REACH_ROLE_NAME = 64

export const MAX_REACH_TEXT = 200

export const MAX_REACH_ID = 256

export const reachIdIssue = (id: string): string | undefined => {
  let length = 0
  let control: number | undefined
  for (const character of id) {
    length++
    const code = character.codePointAt(0) ?? 0
    if (
      control === undefined &&
      (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029)
    )
      control = code
  }
  if (length > MAX_REACH_ID)
    return `is ${length.toLocaleString("en-US")} characters long, more than the ${MAX_REACH_ID} an id may have`
  if (control !== undefined)
    return `has a control character, U+${control.toString(16).toUpperCase().padStart(4, "0")}, in it`
  return undefined
}

const excerpt = (text: string, max = 40): string =>
  `"${text.length <= max ? text : `${text.slice(0, max).replace(/[\uD800-\uDBFF]$/u, "")}…`}"`

export const ReachRole = Schema.Struct({
  role: Schema.String,
  id: Schema.optionalKey(Schema.String),
  label: Schema.optionalKey(Schema.String),
  optional: Schema.optionalKey(Schema.Boolean),
  when: Schema.optionalKey(Schema.String),
})
export type ReachRole = typeof ReachRole.Type

export const roleKey = (role: string): string =>
  role
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")

export const roleEnvName = (env: string, role: string): string => `${env}${roleKey(role)}`

export const TargetNoun = Schema.Struct({ one: Schema.String, many: Schema.String })
export type TargetNoun = typeof TargetNoun.Type

export const reachRoleIssues = (
  roles: ReadonlyArray<ReachRole>,
  {
    env,
    noun,
    reserved,
    at,
  }: {
    readonly env: string
    readonly noun: TargetNoun
    readonly reserved: ReadonlyArray<string>
    readonly at: ReadonlyArray<PropertyKey>
  },
): ReadonlyArray<{ readonly path: ReadonlyArray<PropertyKey>; readonly issue: string }> => {
  const named = new Map<string, string>()
  const many =
    roles.length > MAX_REACH_ROLES
      ? [
          {
            path: [...at],
            issue: `it lists ${roles.length} roles, at most ${MAX_REACH_ROLES}: each is a ${noun.one} the block checks`,
          },
        ]
      : []
  return [
    ...many,
    ...roles.flatMap(({ role, label, when }, index) => {
      const path = [...at, index, "role"]
      const long = (field: "label" | "when", text: string | undefined) =>
        text !== undefined && text.length > MAX_REACH_TEXT
          ? [
              {
                path: [...at, index, field],
                issue: `the ${field} of the role ${excerpt(role)} is ${text.length.toLocaleString("en-US")} characters long, more than the ${MAX_REACH_TEXT} a line may have`,
              },
            ]
          : []
      const rest = [...long("label", label), ...long("when", when)]
      if (role.length > MAX_REACH_ROLE_NAME)
        return [
          {
            path,
            issue: `the role ${excerpt(role)} is ${role.length.toLocaleString("en-US")} characters long: a role is named in at most ${MAX_REACH_ROLE_NAME}`,
          },
          ...rest,
        ]
      const key = roleKey(role)
      if (key === "") return [{ path, issue: "a role is named by letters or digits" }, ...rest]
      if (reserved.includes(key))
        return [
          {
            path,
            issue: `the role "${role}" would set ${env}${key}, which the block sets itself: name it something else`,
          },
          ...rest,
        ]
      const earlier = named.get(key)
      named.set(key, earlier ?? role)
      return earlier === undefined
        ? rest
        : [
            {
              path,
              issue: `the roles "${earlier}" and "${role}" both set ${env}${key}: give each role its own name`,
            },
            ...rest,
          ]
    }),
  ]
}

export interface Reach<P> {
  readonly prop: keyof P & string
  readonly level: string
  readonly noun: TargetNoun
  readonly env: string
  readonly roles: (p: P) => ReadonlyArray<ReachRole>
  readonly idProblem?: (id: string) => string | undefined
  readonly taskPropBefore?: string
}

export interface SuggestList {
  /** "targets": a level the sign-in chooses at. "choices": a list its provider offers, read under its current target. */
  readonly from: "targets" | "choices"
  readonly under?: string
  /** The outputs holding the sign-in's current item, which `prefill: current` reads. Absent when the sign-in has none. */
  readonly current?: { readonly id: string; readonly name?: string }
}

export interface Suggests {
  readonly lists: { readonly [list: string]: SuggestList }
  readonly principal?: string
}

export interface CredentialBlock<P> extends BlockBase<P> {
  readonly class: "credential"
  readonly effects: ReadonlyArray<MachineEffect>
  readonly unusedEffects?: (p: P) => ReadonlyArray<Exclude<MachineEffect, "push">>
  readonly scope: string
  readonly provider: string
  /** A task's prop that names one block of this scope: read as an `envFrom` source, with a warning. */
  readonly taskProp?: { readonly name: string; readonly older?: string }
  readonly envNames: ReadonlyArray<string>
  /** The groups of `envNames` that hold one value. Absent: none. */
  readonly envGroups?: ReadonlyArray<ReadonlyArray<string>>
  readonly outputs: (p: P) => CredentialOutputDecls
  readonly request: (p: P) => CredentialRequest
  /** Its provider uses a login already on this computer as the block opens, whatever `request` asks it to look for. */
  readonly alwaysFindsSignIns?: true
  readonly instruction: (p: P) => Instruction
  readonly reach?: Reach<P>
  readonly gitCredential?: (
    values: ReadonlyMap<string, Redacted.Redacted<string>>,
  ) => Option.Option<Omit<GitCredentialRef, "block">>
  readonly suggests?: (p: P) => Suggests
}

interface AskedServices {
  readonly askedServices: "the services a block asks for"
}

type RunbookPathPropOf<P> = {
  readonly [K in keyof P & string]-?: [NonNullable<P[K]>] extends [never]
    ? never
    : [NonNullable<P[K]>] extends [RunbookPath | ReadonlyArray<RunbookPath>]
      ? K
      : never
}[keyof P & string]

/** A prop that is a runbook file's path is read, and covered by trust, only through one of these. */
type NamesItsFiles<P, Or = never> = [RunbookPathPropOf<P>] extends [never]
  ? unknown
  : { readonly runbookFiles: {} } | Or

type EachClass =
  | DisplayBlock<unknown>
  | FormBlock<unknown>
  | TaskBlock<unknown, string, AskedServices, string>
  | TaskQuestion<unknown, string, string, AskedServices>
  | TaskScripts<unknown>
  | TaskRepository<unknown, string, string>
  | ReadViewData<unknown, unknown, AskedServices>
  | PassedViewData<unknown, unknown>
  | Lookup<unknown, AskedServices>
  | CredentialBlock<unknown>
  | Reach<unknown>

type IsFunction<A> = [A] extends [never]
  ? false
  : A extends (...args: never) => unknown
    ? true
    : false

type FunctionName<B> = B extends unknown
  ? { [K in keyof B]-?: IsFunction<NonNullable<B[K]>> extends true ? K : never }[keyof B]
  : never

export type BlockFunction = FunctionName<EachClass>

type ReturnOf<F extends BlockFunction, B = EachClass> = B extends unknown
  ? F extends keyof B
    ? NonNullable<B[F]> extends (...args: never) => infer A
      ? A
      : never
    : never
  : never

type ServicesIn<A> =
  A extends Effect.Effect<unknown, unknown, infer R>
    ? R
    : A extends Stream.Stream<unknown, unknown, infer R>
      ? R
      : never

type GetsNoServices<F extends BlockFunction> = [AskedServices] extends [ServicesIn<ReturnOf<F>>]
  ? false
  : true

export const BEFORE_TRUST = {
  runbookFiles: true,
  runbookFilesFrom: true,
  ignoredSettings: true,
  outputs: true,
  outputsProp: true,
  fields: true,
  paths: true,
  labels: true,
  writtenNames: true,
  sources: true,
  language: true,
  timeLimit: true,
  listed: true,
  sourceFolders: true,
  checkResumed: false,
  ask: false,
  read: false,
  answer: false,
  passes: true,
  pass: true,
  showWhen: true,
  instruction: true,
  request: true,
  gitCredential: true,
  roles: true,
  idProblem: true,
  suggests: true,
  unusedEffects: true,
  run: false,
  renderOutput: false,
  choose: true,
} as const satisfies { readonly [F in BlockFunction]: GetsNoServices<F> } & {
  readonly choose: [ServicesIn<ReturnType<Chooser<ReadonlyArray<Variant>>["choose"]>>] extends [
    never,
  ]
    ? true
    : false
}

/** `NoInfer`, else a context such as a registry `Entry`, whose blocks take `any`, infers `any`. */
export const defineDisplay = <P, V = never, R = never>(
  block: DisplayBlock<P, V, R> & NamesItsFiles<P>,
): NoInfer<DisplayBlock<P, V, R>> & NamesItsFiles<P> => block
export const defineForm = <P, S extends keyof P & string = never, V = never, R = never>(
  block: FormBlock<P, S, V, R> & NamesItsFiles<P>,
): NoInfer<FormBlock<P, S, V, R>> & NamesItsFiles<P> => block
export const defineTask = <
  P,
  K extends string,
  R = never,
  N extends string = never,
  S extends keyof P & string = never,
  F = never,
  C extends string = string,
  V = never,
  const X extends References<P> = References<P>,
>(
  block: TaskBlock<P, K, R, N, S, F, C, V, ReferencedBy<P, X>> & {
    readonly references: X & NotPropsOfTheTask<P, X>
  } & Refused<P, X> &
    NamesItsFiles<P, { readonly scripts: {} }>,
): NoInfer<TaskBlock<P, K, R, N, S, F, C, V, ReferencedBy<P, X>>> &
  NamesItsFiles<P, { readonly scripts: {} }> => block
export const defineCredential = <P>(
  block: CredentialBlock<P> & NamesItsFiles<P>,
): CredentialBlock<P> & NamesItsFiles<P> => block

type BlockTaking<P> =
  | DisplayBlock<P, any, any>
  | FormBlock<P, any, any, any>
  | TaskBlock<P, any, any, any, any, any, any, any, any>
  | CredentialBlock<P>

export interface Alias<S extends Schema.Top> {
  readonly name: string
  readonly since: string
  readonly of: BlockTaking<S["Type"]>
  readonly locked: Partial<S["Encoded"]>
}

interface Variant {
  readonly name: string
  readonly class: BlockClass
}

export interface Chooser<V extends ReadonlyArray<Variant>> {
  readonly name: string
  readonly since: string
  readonly variants: V
  readonly choose: (written: Readonly<Record<string, unknown>>) => V[number]
}

export const writtenTrue = (written: unknown): boolean => written === true || written === "true"

export const defineChooser = <const V extends ReadonlyArray<Variant>>(
  chooser: Chooser<V>,
): Chooser<V> => chooser
