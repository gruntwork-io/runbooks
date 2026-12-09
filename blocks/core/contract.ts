/**
 * The block contract. A block is a value of one of four types: it has no
 * React and does no I/O of its own. It asks for Effect services, so the app,
 * the CLI and MCP run the same code.
 *
 * This file imports `effect` only. Status, blockers and the form live beside
 * it in `status.ts` and `form.ts`.
 */
import type { Array as Arr, Option, Redacted, SchemaAST } from "effect"
import { Effect, Predicate, Schema, SchemaGetter, Stream } from "effect"
import type { FieldValue, FormSpec, IconName, PathKind } from "./form.ts"

// ---------------------------------------------------------------------------
// Closed sets
// ---------------------------------------------------------------------------

/**
 * How a block gets to done. A closed set: where a choice by class is a
 * `switch` naming every class, a fifth class fails the typecheck
 * (scripts/fifth-class.test.ts).
 */
export const BlockClass = Schema.Literals(["display", "form", "task", "credential"])
export type BlockClass = typeof BlockClass.Type

/** What another block may reference a block for. */
export const Capability = Schema.Literals(["values", "run", "env", "git-credential", "repository"])
export type Capability = typeof Capability.Type

/** What a block may do to the machine. A block that declares `push` is external. */
export const MachineEffect = Schema.Literals([
  "process",
  "files",
  "repository",
  "network",
  "push",
  "browser",
])
export type MachineEffect = typeof MachineEffect.Type

/**
 * What one choice of a task's question may do beyond its block's effects
 * (`Choice.effects`): `push`, which makes only that choice external. The
 * engine reads the block's own effects to set up each run (its
 * environment, `exclusive`), so the others stay the block's.
 */
export const ChoiceEffect = MachineEffect.pick(["push"])
export type ChoiceEffect = typeof ChoiceEffect.Type

/**
 * A task's own words for its run, where "Run" doesn't say what it does:
 * Check's "Check". The frame draws `run` on its run button and `running` as
 * its status while a run goes, in place of its own "Run" and "Running".
 * Once a run has ended, done or failed, its run button says `again`, as
 * Prerequisites' "Check again", or `run` when it has none. A run done with
 * a pass says `done` in place of "Done", as Template's "Up to date"; one
 * done with a warning says the frame's own words. Its run button is drawn
 * at the window's small size unless `size` says `default`, the kit's
 * default size, one step larger, as Template's Generate is.
 *
 * `reset` is the words of the button that sends the engine's reset once a
 * run has ended, and the window draws it only while the engine offers a
 * reset. A task with no form of its own draws it as a quiet button after
 * its stop, once a run has ended, done or failed, as Command's "Reset". One
 * with a form of its own draws it as an outline button in place of its run
 * once it is done, as GitClone's "Clone again". A block without it draws no
 * such button, and the engine's reset stays what an agent, the CLI or its
 * view (`ViewProps.act`) can do. While its form is folded (`TaskFold`),
 * the run button is not drawn either way.
 */
export const TaskLabels = Schema.Struct({
  run: Schema.String,
  running: Schema.String,
  again: Schema.optionalKey(Schema.String),
  done: Schema.optionalKey(Schema.String),
  size: Schema.optionalKey(Schema.Literal("default")),
  reset: Schema.optionalKey(Schema.String),
})
export type TaskLabels = typeof TaskLabels.Type

/**
 * A warning under a block's description (the protocol's
 * `BlockView.notices`). The window draws `heading` over `message`. Only
 * the engine posts one, for any block:
 *
 * - in the block's words, when a resumed run's check finds what the run
 *   left gone or changed (`TaskBlock.checkResumed`): gone also starts the
 *   block over, as a GitClone's repository gone from disk since the
 *   session closed; changed keeps the run, as its repository on another
 *   branch;
 * - in the engine's, when a `freshPath` run's PATH is the one from before
 *   (`TaskBlock.freshPath`), as the run starts.
 *
 * It goes when the block's next run starts, it is reset, or a reload
 * starts it over. A session saves none.
 */
export const Notice = Schema.Struct({
  heading: Schema.String,
  message: Schema.String,
})
export type Notice = typeof Notice.Type

/**
 * A task's words for its run (`TaskBlock.labels`): the same for every
 * block, or a function of its decoded props and its own form's values, but
 * its sensitive fields'.
 */
export type TaskLabelsOf<P> = TaskLabels | ((p: P, values: TaskValues) => TaskLabels)

/**
 * The words `block`'s run is called by, for its decoded `props` and
 * `values`, its own form's but its sensitive fields' (`TaskBlock.labels`):
 * its `labels`, or what they give for these when they are a function of
 * them. Undefined when it has none, so the window says "Run" and
 * "Running", draws its run button small, and draws no reset. Every reader of a task's labels calls this, so none
 * branches on the two forms. An alias's props hold the props it locks, so
 * an alias's words are its block's for those props.
 */
export const labelsOf = <P>(
  block: { readonly labels?: TaskLabelsOf<P> },
  props: P,
  values: TaskValues,
): TaskLabels | undefined =>
  Predicate.isFunction(block.labels) ? block.labels(props, values) : block.labels

/**
 * The props that hold a task's own words for how its run stands, by prop
 * name (`TaskBlock.messages`): `running` while a run goes, `success` once
 * it is done with a pass, `warning` once done with a warning, and
 * `failure` once what it ran failed by its exit code (`TaskFailed` with an
 * `exitCode`). The window's status line says the one for the block's
 * status in place of its own words: "Running", "Done", "Done, with
 * warnings", or "Failed:" and why. Each is a prop the block shows
 * (`ShownProps`), so it is filled as those are and never holds the block,
 * and is drawn as markdown where they name it so. A message the author
 * leaves out or empty leaves the window's words, and so does every other
 * status: a cancel, a time limit, a run that failed before its script ran.
 */
export const TaskMessages = Schema.Struct({
  running: Schema.optionalKey(Schema.String),
  success: Schema.optionalKey(Schema.String),
  warning: Schema.optionalKey(Schema.String),
  failure: Schema.optionalKey(Schema.String),
})
export type TaskMessages = typeof TaskMessages.Type

/**
 * A part of a task's frame that its block folds (`TaskBlock.folds`), as
 * today's GitClone folds them: `form`, its form and its run button, once a
 * run is done with a pass and findings, which its view draws in the form's
 * place, with what the person may do next, until a reset or a run that ends
 * without them: a run started from there, as one the view starts, keeps the
 * form folded and the view its findings while it runs (`ViewProps.findings`),
 * and the frame draws only the block's reset words (`TaskLabels.reset`)
 * and its Cancel in place of the run; `outputs`, its outputs, from the
 * start, for the person to open;
 * `log`, its log, which a run doesn't open, since its own view shows what
 * the run found, and its outputs' bar, whose room is held while it has
 * none, so the block keeps its size through a run.
 */
export const TaskFold = Schema.Literals(["form", "outputs", "log"])
export type TaskFold = typeof TaskFold.Type

/** A task's messages (`TaskMessages`), each a text prop of `P` among `S`, the props it shows. */
export type TaskMessagesOf<P, S extends keyof P & string> = {
  readonly [K in keyof TaskMessages]?: StringPropOf<P> & S
}

// ---------------------------------------------------------------------------
// Identifiers and references
// ---------------------------------------------------------------------------

/**
 * The one id comparison: a hyphen and an underscore are the same, and case
 * counts. A Go template reads a hyphen as subtraction, so `id="create-account"`
 * is read as `.outputs.create_account`.
 */
const sameIdAs = SchemaGetter.transform((written: string) => written.replaceAll("-", "_"))

/**
 * What a block's id may hold: letters, digits, `-` and `_`. It names the
 * block's credential state folder, so a `/` or a `.` would let it reach
 * outside its session's folder, or share another block's.
 */
export const ID_WORD = /^[A-Za-z0-9_-]+$/

/** The `ID_WORD` check, with the message a person reads. */
export const isIdWord = Schema.isPattern(ID_WORD, {
  message: "an id is letters, digits, `-` and `_`, such as deploy-vpc",
})

/**
 * A block's id, normalized as it decodes, so two ids compare with `===`
 * wherever they came from: a prop, a template reference, a test file, an MCP
 * call. It encodes to the normalized form.
 */
export const BlockId = Schema.String.check(isIdWord).pipe(
  Schema.decode({ decode: sameIdAs, encode: sameIdAs }),
  Schema.brand("BlockId"),
)
export type BlockId = typeof BlockId.Type

/**
 * The `title` of a block that must have one, as the block's own prop over
 * the shared one (each prop is read once): a string with text in it. With
 * none, or a blank one, the block is a configuration error, and `hint` says
 * what to write, such as `name the chapter, such as title="Deploy"`. Chapter
 * names a page with it, and each block that gives a default title in today's
 * app requires one in its place, as no block can default a shared prop.
 */
export const requiredTitle = (hint: string) =>
  Schema.String.check(
    Schema.makeFilter((title: string) =>
      title.trim() === "" ? `it holds no text: ${hint}` : undefined,
    ),
  ).annotate({
    description:
      "The block's heading, which it must have: one without it, or with a blank one, is a configuration error. It can read inputs and outputs, as `{{ .inputs.name }}`.",
  })

/** A path relative to the runbook's folder, checked to stay inside it. */
export const RunbookPath = Schema.NonEmptyString.pipe(Schema.brand("RunbookPath"))
export type RunbookPath = typeof RunbookPath.Type

/**
 * The text of each file a block names, in `runbookFiles` or as a script
 * (`TaskBlock.scripts`), as the engine read and hashed it when the runbook
 * opened. A file is keyed by the path as the block named it; each file in
 * a named folder, by its path joined to the folder's.
 */
export type RunbookTexts = ReadonlyMap<string, string>

/** One file a block names in `runbookFiles`, as the engine read and hashed it. */
export interface RunbookFile {
  /** All its bytes, as read: a binary file's, or a text's that `RunbookTexts` holds decoded. */
  readonly bytes: Uint8Array
  /**
   * Its permission bits (`0o777` at most), as the file system keeps them,
   * `0o644` where it keeps none (Windows): what a run that copies the file
   * gives the copy, as the `boilerplate` CLI keeps a template file's, so a
   * key stays readable by its owner only. The hash covers only the owner's
   * executable bit, the bit git keeps: the others follow the umask, which
   * differs from one clone to the next.
   */
  readonly mode: number
}

/**
 * Each file a block names in `runbookFiles` as bytes, with its permission
 * bits, keyed as `RunbookTexts` keys it.
 */
export type RunbookFiles = ReadonlyMap<string, RunbookFile>

/** A reference prop's decoded value: one block, or an ordered list of them. */
export type ReferenceValue = BlockId | ReadonlyArray<BlockId>

/**
 * A reference prop whose decoded value holds the blocks it names inside it,
 * such as AwsAuth's `detectCredentials={["env", { block: "assume_role" }]}`.
 */
export interface NestedReference<V> {
  /**
   * What each block the prop names must provide. Not a capability a run
   * gets the block of (`ReferencedBy`): that is one block, which a prop
   * names alone.
   */
  readonly capability: Exclude<Capability, ResolvedCapability>
  /**
   * The blocks `value`, the prop's decoded value, names, in order. The
   * parser calls it while it parses, so it must not throw.
   */
  readonly ids: (value: V) => ReadonlyArray<BlockId>
}

/**
 * The props of `P` whose decoded value is a `ReferenceValue`, absent or not.
 * An index signature, as the registry's `any` props have, names none.
 */
type ReferenceValueProps<P> = {
  readonly [K in keyof P & string]-?: string extends K
    ? never
    : NonNullable<P[K]> extends ReferenceValue
      ? K
      : never
}[keyof P & string]

/**
 * The capability alone a reference prop whose decoded value is `V` may
 * give: any for one block, but a capability a run gets the block of
 * (`ReferencedBy`) only there, as the run gets one.
 */
type CapabilityFor<V extends ReferenceValue> = V extends BlockId
  ? Capability
  : Exclude<Capability, ResolvedCapability>

/**
 * A block's own reference props, none of them required, as a display block
 * declares them. A prop whose decoded value is a `ReferenceValue` may give
 * the capability alone; any prop may give a `NestedReference`.
 */
type OptionalReferences<P> = {
  readonly [K in keyof P & string]?:
    | (NonNullable<P[K]> extends ReferenceValue ? CapabilityFor<NonNullable<P[K]>> : never)
    | NestedReference<NonNullable<P[K]>>
}

/**
 * A form, task or credential block's own reference props. Each prop whose
 * decoded value is a `ReferenceValue` is listed, with the capability alone
 * or a `NestedReference`: one left out names a block the parser never
 * checks, with no edge, no wait and nothing in the run's input for it. Any
 * other prop may give a `NestedReference`. Each block a reference prop
 * names is an edge, as a `{{ .outputs.<id>.<key> }}` is, and an id no
 * block has is a configuration error. The block waits for it, unless it is
 * a credential block and its request's `detect` names that block in an
 * `outputs` source: detection walks those sources in order and waits at
 * that one only if the sources before it hold no login. The props every
 * block of a class shares (`dependsOn`, `envFrom`, `inputsId`) are the
 * host's and are not listed here.
 */
export type References<P> = {
  readonly [K in ReferenceValueProps<P>]:
    | CapabilityFor<NonNullable<P[K]> & ReferenceValue>
    | NestedReference<NonNullable<P[K]>>
} & OptionalReferences<P>

/**
 * Where a task's script is: a prop that holds its text, or a file in the
 * runbook's folder, which the engine reads, hashes and watches as one of
 * the block's files, as it does each one `runbookFiles` names. A block need
 * not name it there too. A script runs as written and reads values only
 * from its environment, so the parser reads no `{{ }}` in it as a
 * reference: it makes no edge, and the text is another tool's, such as
 * docker's `{{.Names}}`. A `{{ .inputs.X }}` or `{{ .outputs.B.K }}`, or a
 * `.inputs` or `.outputs` read whole, as in `{{ index .inputs "x" }}`,
 * which earlier versions filled in, gets a `referenceInScript` warning.
 */
export type ScriptSource<P> =
  | { readonly _tag: "Prop"; readonly prop: StringPropOf<P> }
  | { readonly _tag: "File"; readonly path: RunbookPath }

// ---------------------------------------------------------------------------
// Show conditions
// ---------------------------------------------------------------------------

/**
 * How a task's latest run ended, as a show condition reads it: Done with
 * success, Done with a warning (exit 2), or Failed, a time limit included.
 * A run the person or an agent stopped ended none of these ways.
 */
export const RunEnding = Schema.Literals(["success", "warn", "fail"])
export type RunEnding = typeof RunEnding.Type

/**
 * Whether a block shows, by what another block holds now. The parser checks
 * the block it names as it checks a reference (it exists; for `Result` it
 * runs, for `Output` it declares the key) and makes no edge, so nothing
 * waits for it. The engine says whether it holds (the protocol's
 * `ShownView.hidden`), and the block, and every block written inside it,
 * shows only while it does.
 *
 * - `Result`: `block`'s latest run ended one of the `endings` ways. While
 *   it has not run, runs, or was stopped, it does not hold.
 * - `Output`: `block`'s output `key`, as it last published it, is one of
 *   `values`, or, with `negate`, none of them, compared as text, exactly.
 *   Until the block publishes it, `whenUnknown` decides. Nothing secret
 *   decides what shows: the parser refuses a condition on an output its
 *   block declares sensitive, and a value the engine holds as sensitive
 *   compares as `<redacted>`, as Filling's.
 */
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

// ---------------------------------------------------------------------------
// What a block declares
// ---------------------------------------------------------------------------

/** An output of a task or credential block, which its run or provider gives. */
export interface OutputDecl {
  /** A sensitive value is redacted in every event, log and saved session. */
  readonly sensitive: boolean
}

/** The output keys a task or credential block may publish, by key. */
export type OutputDecls<K extends string> = { readonly [Key in K]: OutputDecl }

/**
 * An output of a form block: the value of one of its fields, as a task's
 * template reads that field (an empty one is `""`, `[]` or `{}`). It is
 * sensitive exactly when its field is, since the field already says whether
 * the value is a secret: DirPicker's `PATH` is its `path` field.
 */
export interface FormOutputDecl {
  /**
   * The field the output carries. A form whose `fields` lack it is a
   * configuration error in the block (`badProp`), found when the session
   * opens: the block is misconfigured and never done.
   */
  readonly field: string
}

/** A form block's outputs, by output name. Several may carry one field. */
export type FormOutputDecls = { readonly [output: string]: FormOutputDecl }

/**
 * How a block reads its MDX children. `yaml` names the prop that receives
 * the fenced YAML, parsed, before the props are decoded.
 *
 * A task's markdown children may hold its own form: the first form block
 * in them, not inside another block, as today's Command and Check take an
 * `<Inputs>` written in them. The task reads it after the forms its
 * `inputsId` names, and the window draws it inside the task. `ownForm:
 * false` takes none, so such a form is a block of its own, as in a display
 * block's children: Finish's are next steps. Absent, a task takes its own
 * form; a block of another class never does.
 *
 * `fence` names the text prop that receives the text of the last fenced
 * code block in its children, in any language, as written: TemplateInline's
 * template. Its other children are ignored, and a block inside it never
 * appears or runs. With no fence, the block is a configuration error at
 * that prop, as it is with no YAML. Its `{{ }}` reads are the prop's, as
 * any prop's are.
 */
export type ChildrenSpec<P> =
  | { readonly kind: "none" }
  | { readonly kind: "markdown"; readonly ownForm?: false }
  | { readonly kind: "yaml"; readonly prop: keyof P & string }
  | { readonly kind: "fence"; readonly prop: StringPropOf<P> }

/** What instruction mode shows instead of running the block. */
export type InstructionStep =
  | { readonly kind: "text"; readonly markdown: string }
  | { readonly kind: "code"; readonly language: string; readonly code: string }
  | { readonly kind: "link"; readonly label: string; readonly url: string }
export type Instruction = ReadonlyArray<InstructionStep>

/**
 * `written` as inline code in a text step's markdown: on one line, in a
 * fence longer than any run of backticks in it. A value filled into an
 * instruction may hold line breaks, and a blank line would end the code and
 * start a paragraph of the value's own markdown, such as a link: each line
 * ending becomes a space. Every block that puts a value in a text step
 * uses it.
 */
export const inlineCode = (written: string): string => {
  const text = written.replace(/\r\n|\r|\n/g, " ")
  const longest = Math.max(0, ...Array.from(text.matchAll(/`+/g), (run) => run[0].length))
  const fence = "`".repeat(longest + 1)
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : ""
  return `${fence}${pad}${text}${pad}${fence}`
}

interface BlockBase<P> {
  /** The MDX tag. */
  readonly name: string
  /** The first app version that has this block, so an older app can say which version a runbook needs. */
  readonly since: string
  /** The block's own props. Decoded once, at parse time; a failure is a configuration error with its line. */
  readonly props: Schema.Codec<P, unknown>
  /**
   * Checks of the props as the author wrote them, values unfilled. The
   * loader runs them with `props`' own, and reports their errors the same
   * way, at the prop's line. The fill never runs them: there, a value the
   * author left to the person stands where the template was. A check that
   * refuses what no value could change, but would refuse what a value fills
   * in, belongs here, not in `props`. An example is GitAuth's
   * `allowPlainHttp` beside a literal https:// instance, which allows
   * nothing; beside `{{ .inputs.Url }}` it allows a value that fills to
   * http://, and must not refuse one that fills to https://. Absent: none.
   */
  readonly writtenChecks?: readonly [SchemaAST.Check<P>, ...Array<SchemaAST.Check<P>>]
  readonly children: ChildrenSpec<P>
  readonly references: References<P>
  /**
   * Files and folders the block reads from the runbook's folder, such as its
   * template, besides its script files, which the engine takes from
   * `TaskBlock.scripts`. The document hashes each, and trust is keyed by the
   * hashes. The parser calls it while it parses, so it must not throw: a
   * prop that names a file decodes as `RunbookPath` in `props`, and a bad
   * one is a `badProp` error at its line.
   */
  readonly runbookFiles: (p: P) => ReadonlyArray<RunbookPath>
  /**
   * Further files and folders in the runbook's folder that the files it
   * names say it reads: a template's dependencies, which its boilerplate.yml
   * names. The engine calls it once it has read what `runbookFiles` names,
   * with their texts, then again with each further one's added, until it
   * names nothing new, at most 16 times. Each path it gives is read, hashed
   * and refused as one `runbookFiles` names is, outside the runbook's
   * folder or in a `.git` among them, and the run gets its texts in
   * `TaskInput.files`. Like `runbookFiles`, it must not throw: a text it
   * can't read names nothing. Absent: none.
   */
  readonly runbookFilesFrom?: (p: P, texts: RunbookTexts) => ReadonlyArray<RunbookPath>
  /**
   * Each setting in its YAML, or in a file it names, that does nothing
   * where it is written, so the block reads its props without it, as a
   * boilerplate.yml's `x-schema` on a string. The parser warns of each
   * (`ignoredSetting`), as of a prop the block doesn't take, once the
   * props decode and the files they name are read, with their texts. Like
   * `runbookFiles`, it must not throw. Absent: none.
   */
  readonly ignoredSettings?: (p: P, texts: RunbookTexts) => ReadonlyArray<IgnoredSetting>
  /**
   * What the files it names are, in `runbookFiles` or as scripts, in the
   * words of the error that says one doesn't exist: "script file",
   * "template directory". Today's app said "Script file not found", and a
   * runbook test's `error_contains` may hold those words. Absent: the error
   * says the path doesn't exist.
   */
  readonly runbookFileNoun?: string
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** A 1-based line or column. */
const Place = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

/**
 * The block's verdict on one of its props. The parser adds the block and
 * the line, or the engine, for a form it reads when the session opens.
 */
export class PropError extends Schema.TaggedError<PropError>()("PropError", {
  prop: Schema.String,
  message: Schema.String,
  /**
   * Where the problem is, when it is in a file the prop names (a
   * boilerplate.yml): the file as the block names it, from the runbook's
   * folder, and the line and column in it. The error is placed there, not
   * at the block.
   */
  at: Schema.optionalKey(Schema.Struct({ file: Schema.String, line: Place, column: Place })),
}) {}

/**
 * A setting a block ignores (`BlockBase.ignoredSettings`), and where it is:
 * - `InChildren`: in the YAML inside the block, at `path` in its data.
 *   `message` is a clause, which the parser words as it does an error
 *   there: "The YAML in <Inputs> has a setting that does nothing: ...".
 * - `InFile`: in a file `prop` names, at its line and column there, as a
 *   `PropError`'s `at`. `message` is whole, and names the file.
 */
export type IgnoredSetting =
  | {
      readonly _tag: "InChildren"
      readonly path: ReadonlyArray<PropertyKey>
      readonly message: string
    }
  | {
      readonly _tag: "InFile"
      readonly prop: string
      readonly at: NonNullable<PropError["at"]>
      readonly message: string
    }

/**
 * Why a form's fields cannot be read: every problem found, each its own
 * PropError, so each is an error at its own place.
 */
export type PropErrors = Arr.NonEmptyReadonlyArray<PropError>

export class TaskBlocked extends Schema.TaggedError<TaskBlocked>()("TaskBlocked", {
  by: Schema.Array(BlockId),
}) {}

/**
 * Why a credential is not ready. `kind` is a closed set: the provider's
 * kinds (`plugin/credential.schema.json`, `errorKind`), plus
 * `providerFailed` when the provider could not run at all (not installed, a
 * hash mismatch, it exited or broke the protocol) and `unknown` for a kind
 * newer than this app. A client branches on `kind`, never on `message`.
 * `interactionRequired` is a provider's answer that the person must sign in
 * to a target before the sign-in can use it, as an Azure tenant that wants
 * multi-factor authentication: the error names the target
 * (`CredentialError.interaction`).
 */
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

/**
 * The block a run failed for the credential of, and why: a credential
 * block the task names in `envFrom` or with a `git-credential` prop, such
 * as a GitAuth, that gave the run nothing; or the block that gave the run a
 * token its host refused. A client names the block, and links to it.
 * `kind` is the CredentialError's: `expired` for a sign-in within the
 * engine's five minutes before its expiry, or past it; `notSignedIn` for one
 * no longer signed in when the run read it; `accessDenied` for a token the
 * host refused; `pinMismatch` for a sign-in at another host or provider
 * than the run needs.
 */
export const CredentialFailure = Schema.Struct({ block: BlockId, kind: CredentialErrorKind })
export type CredentialFailure = typeof CredentialFailure.Type

export class TaskFailed extends Schema.TaggedError<TaskFailed>()("TaskFailed", {
  /** Why, for a person to read: it says the exit code, when there is one. */
  message: Schema.String,
  /** The script's exit code, when a process ran. */
  exitCode: Schema.optionalKey(Schema.Int),
  /** For a run that failed for a block's credential: that block, and why. */
  credential: Schema.optionalKey(CredentialFailure),
}) {}

export class TaskCancelled extends Schema.TaggedError<TaskCancelled>()("TaskCancelled", {}) {}

export class TaskTimedOut extends Schema.TaggedError<TaskTimedOut>()("TaskTimedOut", {
  afterMillis: Schema.Int,
}) {}

/**
 * A folder the engine sets for a session. No client names one.
 * - `runbook`: the folder the runbook is in.
 * - `working`: the session's own folder. A run starts here, and a clone goes here.
 * - `generated`: where generated files go, `generated` in the working folder.
 * - `repository`: the repository the task names with `repository`.
 */
export const Root = Schema.Literals(["runbook", "working", "generated", "repository"])
export type Root = typeof Root.Type

/**
 * A path a task named that the engine refuses, so the run fails before
 * the task starts: one that leaves its root, as written or through a
 * symbolic link, names a folder git reads as a repository's own (`.git`),
 * or, for the folder a task makes its repository in, is not a folder
 * inside the working folder.
 */
export class PathOutsideRoot extends Schema.TaggedError<PathOutsideRoot>()("PathOutsideRoot", {
  root: Root,
  /** As the task named it. */
  path: Schema.String,
  message: Schema.String,
}) {}

/** Why a task did not finish. A closed set; a client branches on the tag. */
export const TaskError = Schema.Union([
  PropError,
  TaskBlocked,
  TaskFailed,
  TaskCancelled,
  TaskTimedOut,
  PathOutsideRoot,
])
export type TaskError = typeof TaskError.Type

// ---------------------------------------------------------------------------
// Running a task
// ---------------------------------------------------------------------------

/** A run's environment. The engine builds it per run; every value is treated as a secret. */
export type RunEnv = { readonly [name: string]: Redacted.Redacted<string> }

/** A repository a task names with `repository`, as the engine registered it. */
export interface RepositoryRef {
  readonly block: BlockId
  readonly path: string
  readonly remoteUrl: Option.Option<string>
  /**
   * The branch the repository was on when the run that made or took it
   * ended, as that run said (`TaskEvent` `CheckedOut`): the branch a clone
   * checked out, or a local checkout's. None when the run said none, as on
   * a detached HEAD: a clone of a tag or a commit.
   */
  readonly branch: Option.Option<string>
  /**
   * Set when the block that made it keeps it out of the Files panel's list
   * (`TaskBlock.listsRepository`). It is registered all the same: a task
   * that names it gets it, and starts in it. Absent: the panel lists it.
   */
  readonly unlisted?: true
}

/**
 * A git credential a task names with `gitAuthId`, resolved by the engine
 * from the block's `gitCredential`. A task matches the token to a remote by
 * `provider` (github, gitlab), never by the remote's host: a self-hosted
 * instance has any host.
 */
export interface GitCredentialRef {
  readonly block: BlockId
  readonly provider: string
  /** Where the provider's API is: a host (github.com, a GHES host) or a self-hosted instance's URL. */
  readonly host: string
  readonly token: Redacted.Redacted<string>
}

/** A path a task names, relative to one of the roots. An absolute one must still be inside it. */
export interface RootedPath {
  readonly root: Root
  readonly path: string
}

/** The session's roots, as absolute paths. The repository's is `TaskInput.repository`. */
export type Roots = { readonly [R in Exclude<Root, "repository">]: string }

/**
 * The outputs a task's templates read (`{{ .outputs.<id>.<key> }}`), by
 * block, then key, as the blocks last published them. Only the blocks the
 * task names are here. Every value is redacted, a sensitive one or not.
 */
export type BlockOutputs = ReadonlyMap<BlockId, ReadonlyMap<string, Redacted.Redacted<string>>>

/**
 * The form values a task reads (`{{ .inputs.<name> }}`), by field name: its
 * `inputsId` forms' in order, then its own form's, a later one winning, but
 * for a field its own form inherits (`TaskBlock.inheritsFields`), which is
 * the `inputsId` form's.
 * Every value is redacted, a sensitive one or not, so a block that prints
 * what it got shows none of them, and no block needs to know which fields
 * are sensitive. A block unwraps the one it needs with `Redacted.value`.
 */
export type TaskValues = ReadonlyMap<string, Redacted.Redacted<FieldValue>>

/**
 * What a task reads that the engine already holds, so it is built with no
 * I/O: instruction mode builds it before trust, and a run gets it as part
 * of its input.
 */
export interface TaskReads {
  readonly values: TaskValues
  readonly outputs: BlockOutputs
  /** The files it names, in `runbookFiles` or as scripts, as the engine read and hashed them when the runbook opened. */
  readonly files: RunbookTexts
  /**
   * The same files, as bytes with their permission bits: what a run that
   * copies them copies, so a binary file and a script's bits come out as
   * they went in: Template's copy of its template.
   */
  readonly fileBytes: RunbookFiles
}

/**
 * What a task's instruction is drawn with that its props and reads don't
 * say (`TaskBlock.instruction`). Not part of `TaskReads`, which a run's
 * input extends: a run draws nothing.
 */
export interface InstructionView {
  /**
   * Whether the window draws the task's own view, with its view data
   * (`ViewData`), above the instruction, as the frame does in instruction
   * mode. It is true exactly when the engine reads that view data: the
   * session is trusted, and the block declares `viewData` and has no
   * configuration errors (which a block with an instruction never has).
   */
  readonly viewDrawn: boolean
}

/** The characters of a choice's `key`, at most (`registryProblems`): an answer names it. */
export const MAX_CHOICE_KEY_CHARS = 64

/**
 * One answer a task's question offers (`TaskQuestion.choices`): a button,
 * in the order given, `destructive` ones drawn red. `key` is what an
 * answer names (the protocol's `Answer.choice`, a test step's `answer:`)
 * and what the run is told (`TaskInput.answer`). Each is one of two kinds:
 *
 * - `personOnly`: only a person gives it. An agent's answer that names it
 *   is Forbidden (`personOnlyChoice`), a reply or sent ahead. Only this
 *   kind may be `destructive`, and only this kind may declare `effects`
 *   its block doesn't (`ChoiceEffect`), as GitClone's Create default
 *   branch pushes. Such a choice is taken only as the person's reply to a
 *   question that offers it: an answer sent ahead that names it is refused
 *   (the protocol's `ReplyOnly`), and a test step's `answer:` that names it
 *   is an error in the test file, as a test never runs what pushes. The
 *   trust prompt names its effects with its label.
 * - Any other says what it does (`does`), in words that hold before any
 *   question is asked: the person approves an agent's run that names it,
 *   sent ahead or in reply, with these words (the protocol's
 *   `Approval.answer`). It is never `destructive`: a choice that destroys
 *   something is the person's alone. It declares no effects: an approval
 *   is skipped while the person lets agents run without one.
 */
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

/**
 * What a task asks before its run starts, in its words (`TaskQuestion.ask`):
 * GitClone's "The folder is already there". `C` is its block's choices.
 */
export interface Question<C extends string = string> {
  /**
   * What it is about, such as a folder's absolute path. A reply names it
   * (the protocol's `Answer.subject`), and holds only while the block asks
   * about it. The engine redacts it and marks each invisible character,
   * tab and line break in it, and a reply names it so. At most the
   * protocol's `LIMITS.maxQuestionChars` characters so marked, and never
   * cut: a longer one fails the run that met it, naming the limit, before
   * anything of the block's runs, and no answer is taken for it.
   */
  readonly subject: string
  /**
   * A shorter name for `subject`, which the window shows in its place, the
   * whole `subject` on hover: GitClone's folder in the session's working
   * folder, `session/infra-live`. Cut as `heading` is, and marked as
   * `subject` is. Absent: the window shows `subject`.
   */
  readonly subjectLabel?: string
  /**
   * The engine cuts one longer than the protocol's
   * `LIMITS.maxQuestionChars`, and redacts and marks it as `subject`.
   */
  readonly heading: string
  /**
   * Plain text. The window shows `subject` above it. Cut as `heading` is,
   * and marked as it is, but its tabs and line breaks kept.
   */
  readonly message: string
  /**
   * The keys of the block's choices this question offers, as a block that
   * asks more than one question offers each its own: GitClone's folder
   * already there takes Delete & Clone or Use existing, its repository
   * with no commits Create default branch or Delete & Clone. The window
   * draws them in the block's order. A reply that names another, or one
   * the question the person was shown didn't offer, is refused (the
   * protocol's `NotOffered`, listing the shown question's). A key that is
   * none of the block's choices is a bug in Runbooks: the run dies.
   */
  readonly choices: readonly [C, ...Array<C>]
}

/**
 * What a question's check reads (`TaskQuestion.ask`): the run's values, its
 * own form's, each path the task names, resolved as the run gets them
 * (`TaskInput.paths`), and the session's roots (`TaskInput.roots`).
 */
export interface QuestionInput<N extends string> {
  readonly values: TaskValues
  readonly paths: { readonly [Name in N]: string }
  readonly roots: Roots
}

/**
 * What a run of a task that renders its output (`TaskBlock.renderOutput`)
 * writes into its `output` path, as the engine rendered it before the run.
 */
export interface RenderedOutput {
  /**
   * The folder the engine rendered the files in, absolute and of its own.
   * The engine removes it once the run ends.
   */
  readonly folder: string
  /**
   * Each file of `folder` the run writes, by its path there with `/`
   * between its folders, at the same path in `output`: every file the
   * render gave, for the block's first run; for a run that writes the next
   * files a person saw (the protocol's `NextFiles`), each that is not in
   * `output` as the render has it, and under auto-accept none a person
   * changed since the block wrote it. A file of `folder` not listed is
   * left as it is in `output`.
   */
  readonly files: ReadonlyArray<string>
  /**
   * Each file, by its path in `output` with `/` between its folders, that
   * the block's runs wrote there, that the render no longer gives and that
   * is still there: the run removes it. Empty for the block's first run.
   * Under auto-accept, none a person changed since the block wrote it.
   */
  readonly removed: ReadonlyArray<string>
}

/**
 * A question a task's run may need answered before it starts: GitClone's,
 * when the folder a clone makes is already there.
 *
 * - When a run is asked for, the engine asks `ask` whether a run with
 *   these values meets the question now. Some: nothing starts, and the
 *   block asks it (the protocol's `BlockSummary.question`) until it is
 *   answered with one of `choices`, cancelled, or no longer holds. The
 *   run an answer starts is told it (`TaskInput.answer`).
 * - A run may send its answer ahead, for whatever it meets, with no
 *   question asked: the test CLI's `answer:`. The run is told it, and does
 *   what it says only if it meets what the question is about. A choice
 *   that declares `effects` is never sent ahead (`Choice`).
 */
export interface TaskQuestion<P, N extends string, C extends string, R> {
  /** Its answers, in the order the window draws them, each `key` once and none empty (`registryProblems`). */
  readonly choices: readonly [Choice<C>, ...Array<Choice<C>>]
  /**
   * Whether a run with this input meets the question now: Some with the
   * question, or None when it doesn't or can't tell. The engine calls it
   * in a trusted session only, with the block's services, inside the
   * session's lock, and stops it after 2 seconds. A run asked for with no
   * answer then starts, so the run must look again itself; a reply is
   * refused (the protocol's `QuestionUnchecked`), and the question stays.
   */
  readonly ask: (
    p: P,
    input: QuestionInput<N>,
  ) => Effect.Effect<Option.Option<Question<C>>, never, R>
}

/**
 * What a run gets of the block a reference prop names, for each capability
 * the engine resolves for it: the key it is under in `TaskInput`, and what
 * it holds.
 */
interface Resolved {
  readonly repository: { readonly key: "repository"; readonly value: RepositoryRef }
  readonly "git-credential": { readonly key: "gitCredential"; readonly value: GitCredentialRef }
}

/** The capabilities the engine resolves for a run (`Resolved`). */
type ResolvedCapability = keyof Resolved

/** The props `X`, a block's references, names a block of capability `Cap` in. */
type PropsNaming<X, Cap extends Capability> = {
  readonly [K in keyof X]-?: X[K] extends Cap ? K : never
}[keyof X]

/** Whether a prop of `P` its references `X` name a block of capability `Cap` in is required. */
type RequiredNaming<P, X, Cap extends Capability> = [PropsNaming<X, Cap>] extends [never]
  ? false
  : {} extends Pick<P, PropsNaming<X, Cap> & keyof P>
    ? false
    : true

/** What a run gets for capability `Cap`: the value, under its key, optional or not. */
type Given<Cap extends ResolvedCapability, Required extends boolean> = Required extends true
  ? { readonly [Key in Resolved[Cap]["key"]]: Resolved[Cap]["value"] }
  : { readonly [Key in Resolved[Cap]["key"]]?: Resolved[Cap]["value"] }

/**
 * What a task's run gets of the blocks its reference props `X` name, for
 * props `P`. A task with no prop of a capability has no key for it.
 *
 * - `repository`: the repository a `repository` prop names, once its block
 *   made it. A task waits for the block it names, so a written prop gives
 *   it, or the run fails: the value when the prop is required, as the
 *   parser refuses a block without it, and while it is written when the
 *   prop is optional.
 * - `gitCredential`: the git credential a `git-credential` prop names,
 *   while the prop is written and its block's values hold one. Always
 *   optional: a credential block's values may hold none, and the run then
 *   uses the environment's tokens. `defineTask` refuses a required prop
 *   that names one (`RequiredGitCredential`).
 */
export type ReferencedBy<P, X> = ([PropsNaming<X, "repository">] extends [never]
  ? {}
  : Given<"repository", RequiredNaming<P, X, "repository">>) &
  ([PropsNaming<X, "git-credential">] extends [never] ? {} : Given<"git-credential", false>)

/**
 * Why `defineTask` refuses a task whose required prop names a git
 * credential block: the block's values may hold no credential, and a run
 * then uses the environment's tokens, so a required prop couldn't give its
 * run a credential each time. No block needs one; a block that does needs
 * the engine to fail its run when the values hold none.
 */
interface RequiredGitCredential {
  readonly "A required prop can't name a git credential block: when its values hold none, a run uses the environment's tokens. Make the prop optional.": never
}

/** `RequiredGitCredential` when a required prop of `P` names a git credential block. */
type Refused<P, X> =
  RequiredNaming<P, X, "git-credential"> extends true ? RequiredGitCredential : {}

/** Why `defineTask` refuses a key of a task's references that is none of its props. */
interface NotAPropOfTheTask {
  readonly "A task's references name its props by their names, and the block has no prop of this name.": never
}

/**
 * `NotAPropOfTheTask` at each key of `X`, a task's references, that
 * `References<P>` doesn't have. `defineTask` infers `X` from the literal,
 * which so holds every key written, so the compiler's check of a literal's
 * excess keys would find none: this one does.
 */
type NotPropsOfTheTask<P, X> = {
  readonly [K in Exclude<keyof X, keyof References<P>>]: NotAPropOfTheTask
}

/**
 * What the engine resolves before a task runs. `N` names the task's
 * `paths`, `C` its question's choices (`TaskBlock.question`), and `G` what
 * it gets of the blocks its reference props name (`ReferencedBy`).
 */
export type TaskInput<N extends string = never, C extends string = string, G = {}> = TaskInputOwn<
  N,
  C
> &
  G

/** All a task's run gets but what it gets of the blocks it names (`TaskInput`). */
interface TaskInputOwn<N extends string, C extends string> extends TaskReads {
  readonly env: RunEnv
  /** Where the run starts: the repository the task names, or else the working folder. */
  readonly cwd: string
  readonly roots: Roots
  /** Each path the task names in `paths`, resolved inside its root, as an absolute path. */
  readonly paths: { readonly [Name in N]: string }
  /**
   * The block that gave each variable of `env` a block gave, by name: a
   * block `envFrom` names, a run's `$RUNBOOK_ENV` or a sign-in's. A
   * variable of the base environment, or of the block's own `env`, has
   * none. A run that fails for a token it read from `env` names the block
   * it came from (`TaskFailed.credential`).
   */
  readonly envSources: ReadonlyMap<string, BlockId>
  /**
   * For a task that asks a question (`TaskBlock.question`): the choice the
   * person or the run's request made, a reply or sent ahead. None when
   * nobody chose: the question did not apply when the run was asked for.
   * The run does what it says only if the question applies as the run
   * starts; one that applies with None fails the run, as it came after
   * the engine looked. Always None for a task that asks none: the engine
   * refuses an answer to it (`NotOffered`).
   */
  readonly answer: Option.Option<C>
  /**
   * For a task that renders its output (`TaskBlock.renderOutput`), what its
   * run writes there and removes. Absent for every other task.
   */
  readonly rendered?: RenderedOutput
}

/**
 * What a task's check found of a done run that a resumed session took back
 * (`TaskBlock.checkResumed`), each with the notice the engine posts under
 * the block (`Notice`):
 *
 * - `Gone`: what the run left is gone, as a GitClone's repository deleted
 *   from disk. The engine starts the block over, as a reset does: its
 *   outputs and repository withdrawn, and the blocks that wait for it
 *   waiting again.
 * - `Changed`: what the run left is there but not as the run left it, as a
 *   GitClone's repository now on another branch. The engine keeps the run,
 *   its outputs and repository, and the blocks after it read them as
 *   before: the notice tells the person what to put back.
 */
export type ResumedCheck =
  | { readonly _tag: "Gone"; readonly notice: Notice }
  | { readonly _tag: "Changed"; readonly notice: Notice }

/**
 * What a task's check is given of a done run that a resumed session took
 * back (`TaskBlock.checkResumed`).
 */
export interface ResumedRun {
  /** What a run's environment starts from: the app's, with no variable of its block's. */
  readonly env: RunEnv
  /** The repository the run made, for a task that names it with `repository`. */
  readonly repository: Option.Option<RepositoryRef>
}

/**
 * What a run streams to the engine. Outputs are held until the run ends,
 * then published. A run gives environment only through `$RUNBOOK_ENV`,
 * which the engine reads once the run ends well. `F` is what its block's
 * runs find (`TaskBlock.findings`): a block that declares none gives no
 * `Findings`.
 */
export type TaskEvent<K extends string, F = never> =
  /**
   * A line of the run's log. `cut` is how many characters of it the run
   * left out after `line`, as a run that keeps no more of a line than the
   * engine's log holds does; the engine cuts a longer `line` itself, and
   * says in the log how much of a line was cut.
   */
  | {
      readonly _tag: "Log"
      readonly stream: "stdout" | "stderr"
      readonly line: string
      readonly cut?: number
    }
  | { readonly _tag: "Output"; readonly key: K; readonly value: string }
  /**
   * The run wrote, changed or removed the file at `path`, an absolute path.
   * The engine lists it in the block's view and tells clients.
   */
  | {
      readonly _tag: "File"
      readonly path: string
      readonly change: "created" | "modified" | "deleted"
    }
  /**
   * The run ends as a warning: outputs are still published and later
   * blocks still run. `message` says why, which the engine adds to the log.
   */
  | { readonly _tag: "Warning"; readonly message: string }
  /**
   * The run ends as a warning by its script's exit code (2), as `Warning`
   * does. The engine keeps the code on the block's status (`Done.exitCode`),
   * whose status line says what it means, and adds nothing to the log, which
   * holds only what the script printed.
   */
  | { readonly _tag: "ExitWarning"; readonly exitCode: number }
  /**
   * What the run found, for its block's view (`TaskBlock.findings`). A
   * later one replaces it. The engine holds the latest until the run ends,
   * then sends it with the block's view, however the run ended.
   */
  | { readonly _tag: "Findings"; readonly findings: F }
  /**
   * The branch the repository the run makes or takes is on, for a task
   * that names its folder with `repository`; a later one replaces it. The
   * engine gives it with the repository to the tasks that name this one
   * (`RepositoryRef.branch`). A run on a detached HEAD gives none.
   */
  | { readonly _tag: "CheckedOut"; readonly branch: string }

/** The exit code that makes a run a warning. */
const WARNING_EXIT_CODE = 2

/**
 * The exit-code table, the one for every task that runs a process. A
 * process task ends its run's stream with this, given the process's exit
 * code; the engine then publishes or withdraws.
 *
 * | Exit  | Status  | Outputs and env | Satisfies `dependsOn` and `envFrom` |
 * | 0     | success | published       | yes |
 * | 2     | warning | published       | yes |
 * | other | failure | withdrawn       | no  |
 *
 * A timeout is a failure too: a run the engine stops at its `timeLimit`
 * fails with `TaskTimedOut`.
 */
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

// ---------------------------------------------------------------------------
// Filling
// ---------------------------------------------------------------------------
//
// The engine fills a display block's props (but those its `asWritten`
// names), a block's shown props (`ShownProps`), a credential block's
// props, and every block's title and description, before a view or the
// block gets them. It reads the forms
// the block's `inputsId` names, in order, then a task's own form (a
// form's starting values until its first Submit, then each change, but a
// credential block's props each form as of its latest Submit:
// CredentialBlock), a field the task inherits being the `inputsId` form's
// (`TaskBlock.inheritsFields`), and each output the text names, as its
// block last published it. It evaluates what today's app evaluates in the
// text a block shows (web/src/lib/templateUtils.ts,
// `resolveTemplateReferences`):
//
// - `{{ .inputs.<path> }}` and `{{ .outputs.<id>.<key> }}`: the value. A
//   List or a Map field's value is its JSON.
// - `{{ if C }}`, `{{ else if C }}`, `{{ else }}` and `{{ end }}`, nested,
//   where C is a reference, true as Go's `if` decides (`isTemplateTrue`:
//   false, 0 and an empty text, list or map are false), or `eq` or `ne` of
//   two operands' text, each a reference or a double-quoted string. A
//   reference with no value is empty in C.
// - And, as the value grammar does (packages/core/src/document/
//   valueTemplate.ts), comments, string constants and the `{{-` and `-}}`
//   trims, which today's app leaves as written.
//
// A sensitive value, a field's or an output's, is `<redacted>` where it
// is shown and in `eq` and `ne`, as `maskOutput` shows a sensitive output:
// an empty one is empty. A bare reference in C decides on the value itself,
// as the template a block renders does, so the branch shown tells whether
// a sensitive value is false, 0 or empty: that one bit, never the value.
// So no secret's value reaches the window through what a block shows or a
// credential request makes (its instruction, its sign-in fields' defaults). Anything else in `{{ }}` stays as written:
// a pipe, a function, another tool's `{{.Names}}`. A text with an
// `{{ if }}` whose condition is none of these, or whose `{{ if }}` and
// `{{ end }}` do not pair, keeps every `{{ if }}`, `{{ else }}` and
// `{{ end }}` in it as written, and its references still fill. A
// reference with no value stays as written in text a block shows; in a
// credential block's own props it fails the block (`CredentialBlock`). So
// does a credential block's own prop that still holds `{{ }}` once every
// reference in it has filled: an action left as written, a constant's
// `{{`, or a value that holds one, which the fill puts in as text and
// never fills. The block would read it as a value still to come.
//
// Markdown. A display block's markdown props (`DisplayBlock.markdown`)
// reach the window as trees, which the core parses as it parses a field's
// description (`markdownTree`): plain markdown, not MDX, where a tag is
// text. A value filled into one is text in the tree, never markdown. The
// fill chooses the author's text by its conditionals as for any text, and
// leaves in each reference's place one character the author's text does
// not hold (a hole), not its value. The parser reads that, each hole as a
// letter, so the tree is the author's markdown alone. Then each hole in a
// node's text, code, URL or label becomes its value, as it is. So a value
// cannot open a link, an image, emphasis, a list or HTML, nor close the
// author's: `[x](https://evil)`, `![](x.png)`, `**`, `<img>` and a blank
// line are their characters. A value in the URL of the author's link or
// image is part of that URL, which the window's link and asset rules
// check as any URL. A reference with no value is a hole for its text as
// written, so the tree has one shape with the value and without.

// ---------------------------------------------------------------------------
// View data
// ---------------------------------------------------------------------------

/**
 * What a read of a block's view data gets (`ViewData.read`): what the block
 * reads, each value as every client may see it, and where it may look. The
 * read's result goes to every client, so it gets no secret.
 */
export interface ViewInput {
  /**
   * The values of the forms the block reads, by field name, as a run's
   * (`TaskReads.values`): its `inputsId` forms' in order, then its own
   * form's, a later one winning. A sensitive value is `<redacted>`, empty
   * when empty, as the text a block shows is (Filling, above). A field
   * that holds no value is left out.
   */
  readonly values: ReadonlyMap<string, FieldValue>
  /**
   * The outputs its `templates` read, by block then key, as each block
   * last published them, a sensitive one `<redacted>`. Only those: a read
   * whose templates read none gets none.
   */
  readonly outputs: ReadonlyMap<BlockId, ReadonlyMap<string, string>>
  /** The session's folders, as a run's (`TaskInput.roots`). */
  readonly roots: Roots
  /**
   * The repository a reference of the block's names with the `repository`
   * capability, once that block made it: None before then, and for a
   * block with no such reference.
   */
  readonly repository: Option.Option<RepositoryRef>
}

/**
 * Data a display, form or task block reads for its view that only a read
 * of the machine gives, not its props or values: the folders DirPicker's
 * dropdowns pick from, or the file TemplateInline shows rendered. The
 * engine reads it with `read` and sends the latest result with what the
 * block shows (the protocol's `ShownView.viewData`, and for a block with
 * an id `BlockView.viewData`):
 *
 * - only in a trusted session, with the block's services, as a task's run
 *   gets them: a read may run code the runbook holds, as a template's,
 *   though it writes nothing;
 * - waiting, not read, while a field its `templates` read is empty, or a
 *   block whose outputs they read is not done;
 * - again when what it gets (`ViewInput`) or its props change, at most
 *   four times a second (the protocol's `LIMITS.viewDataEveryMillis`). A
 *   newer read stops one still going, and the engine takes a result only
 *   from the read it started last: one from older values is dropped;
 * - within bounds: a read that takes over `LIMITS.viewDataTimeLimitMillis`
 *   is stopped, and the engine keeps no result over
 *   `LIMITS.maxViewDataChars` characters as JSON, none that would take
 *   the session's blocks together past `LIMITS.maxSessionViewDataChars`
 *   (`SessionFull`, which drops the block's earlier data too, until it
 *   reads again), none `schema` cannot encode, none whose encoding is not
 *   JSON after all, and none of a read that dies or throws, whose message
 *   the session's log gives, redacted, once. A block bounds its own
 *   work tighter where it can, as a listing's size or a render's time, and
 *   says so in its data. A read that can't be interrupted runs to its end
 *   past the time limit, beside the read after it: make none.
 *
 * A reset of the block drops its view data, and the engine reads it
 * again. A reload keeps what the block's last read gave, by its id, until
 * the read after it ends. What a read reads holds up nothing but the read.
 * Every client is sent its result as the block gave it, as a run's
 * findings are: the engine redacts nothing in it, as a block is compiled
 * in and trusted, so a block gives no secret. Its read gets each
 * sensitive value `<redacted>`. Not saved: a resumed session reads it
 * again.
 */
export interface ViewData<P, V, R> {
  /** The schema of what `read` gives: JSON, which its view decodes. */
  readonly schema: Schema.Codec<V, Schema.Json>
  /**
   * What a read may do, in the trust prompt's words after "may", such as
   * "list the folders under its root folder": the prompt lists it beside the
   * block's machine effects, as trusting the session lets the engine read.
   */
  readonly does: string
  /**
   * The texts whose `{{ }}` references a read reads, as written, such as
   * a template it renders: it waits while one reads an empty field or an
   * output not published, and gets those outputs (`ViewInput.outputs`).
   * Its props' alone, so callable before trust. Absent: none.
   */
  readonly templates?: (p: P) => ReadonlyArray<string>
  /** Reads it, with the block's services, in a trusted session only. */
  readonly read: (p: P, input: ViewInput) => Effect.Effect<V, never, R>
}

/**
 * What a task's lookup reads (`Lookup`) of what the engine holds: the git
 * credential, which the window never gets, and the repository the task
 * names.
 */
export interface LookupInput {
  /**
   * The git credential the task's `git-credential` prop names, once that
   * block is signed in (`GitCredentialRef`). None when the task names none.
   */
  readonly gitCredential: Option.Option<GitCredentialRef>
  /**
   * The repository a reference of the task's names with the `repository`
   * capability, once the block that made it is done: None before then, and
   * for a task with no such reference. The engine sets it, never the
   * request, which comes from the window.
   */
  readonly repository: Option.Option<RepositoryRef>
}

/**
 * Why a lookup gave no answer, in words the person reads as they are: the
 * host refused, a rate limit, a certificate. The block quotes nothing the
 * host sent that holds the token it used (`quoted`).
 */
export class LookupFailed extends Schema.TaggedError<LookupFailed>()("LookupFailed", {
  message: Schema.String,
}) {}

/** The request is no request the lookup's block takes: a bug in the window's code for it, not a person's. */
export class LookupBadRequest extends Schema.TaggedError<LookupBadRequest>()("LookupBadRequest", {
  message: Schema.String,
}) {}

/**
 * What a person asks a task for while its form is open, which only a read
 * of the machine answers and only a person's click asks: the repositories
 * a signed-in account can see, for GitClone's browsers. Made with
 * `defineLookup`, so the engine passes JSON in and out and the block's own
 * schemas decode and encode it.
 *
 * - Person only (`Lookup` in the protocol): an agent is refused, and MCP
 *   has no tool for it. What it lists is the person's to choose from, and
 *   an agent that needs a value sets it.
 * - Only in a trusted session, with the block's services, as its run gets
 *   them (`BEFORE_TRUST`), and only on a task whose configuration is valid.
 * - Bounded by the engine, whatever the block does: at most
 *   `LIMITS.maxLookupRequestChars` characters of request and
 *   `LIMITS.maxLookupReplyChars` of reply as JSON, `LIMITS.lookupTimeLimitMillis`
 *   each (the call is interrupted), and `LIMITS.maxLookupsInFlight` in a
 *   session at once. A block bounds its own work tighter where it can.
 * - It writes nothing, and the answer is not saved: a resumed session asks
 *   again. The answer goes to the window as the block gave it, so it holds
 *   no secret. What the block lists is the window's, never the credential:
 *   it gets `LookupInput.gitCredential` and `LookupInput.repository`, and
 *   nothing else the engine holds.
 */
export interface Lookup<P, R> {
  /**
   * What an answer may do, in the trust prompt's words after "may", such
   * as "list the repositories of the account GitHub is signed in as".
   */
  readonly does: string
  /** Decodes `request`, answers it, and encodes the answer. */
  readonly answer: (
    p: P,
    input: LookupInput,
    request: Schema.Json,
  ) => Effect.Effect<Schema.Json, LookupFailed | LookupBadRequest, R>
}

/**
 * A lookup from the schemas of its requests and replies and the function
 * that answers one. The compiler infers the props, services and both
 * types from the literal; the engine sees only JSON.
 */
export const defineLookup = <P, Q, A, R>(lookup: {
  readonly does: string
  /** The requests it takes, as JSON. */
  readonly request: Schema.Codec<Q, Schema.Json>
  /** The replies it gives, as JSON. */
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
          // A reply its own schema can't encode is a fault in the block, and its words may hold a value.
          Effect.mapError(
            () => new LookupFailed({ message: "The lookup's answer doesn't fit its own schema." }),
          ),
        ),
      ),
    ),
})

// ---------------------------------------------------------------------------
// The four block types
// ---------------------------------------------------------------------------

/**
 * Gives the runbook nothing. Never a progress step; nothing saved. Its view
 * draws its props filled (Filling, above), but those `asWritten` names.
 * It has no status, so nothing it reads is waited for: a reference with no
 * value yet shows as written until it has one.
 */
export type DisplayBlock<P, V = never, R = never> = DisplayBase<P> & DisplayViewData<P, V, R>

/**
 * A display block's view data and the props it keeps as written. One with
 * view data names those props, `[]` if none: a prop that holds a template
 * its read renders, filled first, would be half rendered, so the choice is
 * the block's to make, not a default's. A prop kept as written is not one
 * of its `markdown`, which are drawn filled (`registryProblems`).
 */
type DisplayViewData<P, V, R> =
  | {
      readonly viewData?: never
      /** The props the engine sends its view as written, never filled, each a string prop. Absent: none. */
      readonly asWritten?: ReadonlyArray<StringPropOf<P>>
    }
  | {
      /** What it reads for its view (`ViewData`). */
      readonly viewData: ViewData<P, V, R>
      /**
       * The props the engine sends its view as written, never filled, each a
       * string prop: a template its read renders, which a fill would half
       * render, before trust too.
       */
      readonly asWritten: ReadonlyArray<StringPropOf<P>>
    }

/** All a display block declares but its view data (`DisplayBlock`). */
interface DisplayBase<P> extends Omit<BlockBase<P>, "references"> {
  readonly class: "display"
  /**
   * Its reference props, none required. A display block waits for nothing,
   * and the block its show condition names, as a prop that holds only its
   * id may, is checked from the condition (`showWhen`). As a reference, a
   * capability would refuse a block whose output the condition reads, such
   * as a form's.
   */
  readonly references: OptionalReferences<P>
  readonly provides: readonly []
  readonly effects: readonly []
  /**
   * The props whose text is markdown, each a string prop: the window draws
   * each from its tree, with a filled value as text (Filling, above), not
   * from the string. Every other prop shows as text. Absent: none.
   */
  readonly markdown?: ReadonlyArray<StringPropOf<P>>
  /**
   * The block is a page of the runbook, as a chapter is: its markdown
   * children are the page. With two or more pages in a runbook, the window
   * shows one at a time, headed by a bar that says which and lists them
   * with the progress of each, and ended by links to the previous and
   * next. Content outside every page shows with each, where it is
   * written. A page is named by its shared `title`, or one without one by
   * `noun` and its number ("Chapter 3"). The window names no block, so
   * `noun` is its word for one: lower case, as it reads in a sentence
   * ("Next chapter"), and the window capitalizes it to start one. A page
   * is written at the top of the runbook, in no other block: the parser
   * refuses one inside another (`nestedPage`). Absent: not a page.
   */
  readonly page?: { readonly noun: string }
  /**
   * Whether its view is sent the values of the forms its `inputsId`
   * names (`ShownView.values`), for a view that hands them on, as an
   * Iframe's local page gets them: by field name, a later form's field
   * winning, a sensitive value as `<redacted>`, and a field that holds
   * none left out. The engine sends them again as they change. Its props'
   * alone, so callable before trust. Absent: never sent.
   */
  readonly viewValues?: (p: P) => boolean
  /**
   * When it shows (`ShowCondition`): it, and every block and line written
   * inside it, show only while this holds. Its props' alone, so callable
   * before trust. Absent: always.
   */
  readonly showWhen?: (p: P) => ShowCondition
}

/** A prop of `P` whose value, when it has one, is text. */
export type StringPropOf<P> = {
  readonly [K in keyof P]-?: NonNullable<P[K]> extends string ? K : never
}[keyof P] &
  string

/**
 * The props a form, task or credential block only shows, as a display
 * block shows all of its own: text its view draws, such as a label or the
 * message a task shows once done. Its view gets these of its props and no
 * others, so a prop that holds a sensitive field's default, or what a run
 * is given, never reaches the window by a view's need. Absent: its view
 * gets none of its own props.
 *
 * - The engine sends them filled (Filling, above), a sensitive value as
 *   `<redacted>`, and fills them again as what they read changes.
 * - What they read is checked when the runbook is parsed, as a title's is:
 *   a reference to a block that does not exist, or does not give that
 *   output, is a configuration error. But nothing waits for it: a field
 *   one reads never makes the block need input, an output one reads never
 *   holds it Blocked, and a credential block's request is not failed by a
 *   reference in one with no value yet.
 * - The block's own functions still get them, as any prop, as written,
 *   or filled for a credential block's request and instruction.
 */
export interface ShownProps<P, S extends keyof P & string> {
  /** The props its view gets. Its props schema is a struct, which the view's are picked from. */
  readonly props: ReadonlyArray<S>
  /** Those of them whose text is markdown, drawn as `DisplayBlock.markdown`'s are. Absent: none. */
  readonly markdown?: ReadonlyArray<StringPropOf<Pick<P, S>>>
  /**
   * The markdown written inside those of them that are not text, such as
   * the description and install hint of each tool in Prerequisites' list:
   * for such a prop, each text by a key the block names, from the prop's
   * value as written, decoded. A key says where its text is, never what it
   * says (`requirements.0.install`), so the view finds the same key in the
   * prop filled. Each is drawn as `markdown`'s props are: the engine sends
   * its tree, each value filled into it text, under
   * `nestedMarkdownKey(prop, key)` beside theirs, and the view draws
   * `ViewProps.markdown` at that key, or the text where there is none. Its
   * props' alone, so callable before trust. Absent: none.
   */
  readonly nestedMarkdown?: {
    readonly [K in S]?: (value: NonNullable<P[K]>) => { readonly [key: string]: string }
  }
}

/** A key of a markdown text nested in a prop (`ShownProps.nestedMarkdown`): its prop's name, a dot, and its key. */
export type NestedMarkdownKey<P> = `${keyof P & string}.${string}`

/**
 * Where the engine sends the tree of the text a block's `nestedMarkdown`
 * names `key` in `prop`, and where its view finds it. No prop's name has a
 * dot (`registryProblems` refuses one), so no such key is a prop's.
 */
export const nestedMarkdownKey = <P>(prop: keyof P & string, key: string): NestedMarkdownKey<P> =>
  `${prop}.${key}`

/**
 * The props of a form, task or credential block that are text it only
 * shows, such as its own `title` or the message it shows once done. A
 * reload whose only change to the block is in these, or in its shared
 * `title` and `description`, keeps what the block holds: its run and
 * outputs, its form's values and Submit, its login (the protocol's
 * `DocumentChanged`). Any other change to its props starts it over. A
 * display block holds nothing a reload could keep.
 *
 * Its functions still get them, as any prop, so a prop is cosmetic only
 * if neither its functions' results nor what its run does depend on it.
 * One that names a script, a file, a block, a target or a field's default
 * never is, and `registryProblems` refuses a reference prop and the prop
 * its children fill. Absent: none, so a change to any of its own props
 * starts it over.
 */
type CosmeticProps<P> = ReadonlyArray<StringPropOf<P>>

/**
 * Gives the runbook values. Edited by the person; done when submitted and
 * valid. It may not declare a machine effect.
 *
 * Every value it holds is a field, and every output is one of its fields
 * (`FormOutputDecl`), published while it is done. A value that comes from
 * elsewhere, such as an Iframe page's, still goes in a field: a client sets
 * it with `SetValues` on the page's behalf.
 */
export interface FormBlock<
  P,
  S extends keyof P & string = never,
  V = never,
  R = never,
> extends BlockBase<P> {
  readonly class: "form"
  readonly provides: readonly ["values"]
  /** None: a read of its view data (`viewData`) is no machine effect, as it changes nothing. */
  readonly effects: readonly []
  readonly outputs: (p: P) => FormOutputDecls
  /**
   * Read when the runbook opens, before trust: from the props and the files
   * the block names. It fails with every problem it finds, each a
   * configuration error of the block's.
   */
  readonly fields: (p: P, files: RunbookTexts) => Effect.Effect<FormSpec, PropErrors>
  readonly shown?: ShownProps<P, S>
  readonly cosmetic?: CosmeticProps<P>
  /** What it reads for its view (`ViewData`), as the folders DirPicker's dropdowns pick from. Absent: none. */
  readonly viewData?: ViewData<P, V, R>
  /** As a display block's: whether its view is sent the values of the forms its `inputsId` names. */
  readonly viewValues?: (p: P) => boolean
}

/**
 * The capabilities a task may add to `run`. It does not list `repository`:
 * a task that names the path it makes one in (`TaskBlock.repository`)
 * provides it (`providesOf` in registry.ts).
 */
export type TaskCapability = Exclude<Capability, "run" | "git-credential" | "repository">

/**
 * Runs on a click and gives outputs, files, and a pass or fail. May carry a
 * form for its own parameters. `F` is what its runs find for its view
 * (`findings`), `C` the choices its question offers (`question`), `V`
 * what it reads for its view (`viewData`), and `G` what its run gets of
 * the blocks its reference props name (`ReferencedBy`, which `defineTask`
 * works out from its `references`). `C` is any string for a task that asks
 * none, whose runs are always told None. Not never: the registry's
 * `TaskBlock<any, ...>` (`AnyBlock`) takes a run of an `Option<string>`
 * answer but not one of `Option<never>`, as `any` is no `never`. `G` is a
 * type of its own, not worked out here from the references: a conditional
 * type in a member would leave `AnyBlock` no way to take a block but
 * comparing them member by member, and `any`'s paths are no block's.
 */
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
  readonly provides: readonly ["run", ...ReadonlyArray<TaskCapability>]
  readonly effects: ReadonlyArray<MachineEffect>
  /**
   * The picture the window draws in the task's left column while it hasn't
   * run; a spinner, a tick, a warning or a cross takes its place once it
   * has. An alias has its block's. Absent: the task has no such column, as
   * a block that only writes files has none.
   */
  readonly icon?: IconName
  readonly outputs: (p: P) => OutputDecls<K>
  /** As a form block's: read when the runbook opens, before trust. */
  readonly fields?: (p: P, files: RunbookTexts) => Effect.Effect<FormSpec, PropErrors>
  /**
   * Each field of its own form (`fields`) that a form its `inputsId` names
   * has too is inherited: it takes that form's value, the last such form's,
   * read-only (the protocol's `FieldView.readOnly` `inherited`), that form
   * shows its error and what it waits for, and neither a person nor an
   * agent may set it here.
   * Template's, as today's app has its variables: the other block's value
   * wins, read-only, which lets a runbook's author fix a value the person
   * can't change. Absent: its own form's value wins, as `TaskValues`
   * merges them.
   */
  readonly inheritsFields?: true
  /**
   * Each path the task reads or writes, by name, inside a root. Before a run
   * the engine resolves each one and fails the run with `PathOutsideRoot` if
   * it leaves its root, names a folder git reads as `.git`, or is no file
   * name (a NUL character, a name past what a file system takes); `run`
   * gets them as `TaskInput.paths`.
   */
  readonly paths?: (p: P, values: TaskValues) => { readonly [Name in N]: RootedPath }
  /**
   * The one of its `paths` it makes a repository in, which makes the task
   * provide `repository` (`providesOf` in registry.ts). That path must be a
   * folder inside the working folder, not the working folder itself, since
   * the task may delete what is there.
   */
  readonly repository?: N
  /**
   * Whether the Files panel lists the repository it makes (`repository`).
   * False keeps it out of the list the panel reads, and leaves the rest as
   * it is: the repository is registered, and the tasks that name it get it
   * (`RepositoryRef.unlisted`). Absent, or true for these props: listed.
   */
  readonly listsRepository?: (p: P) => boolean
  /**
   * What its run may need answered before it starts (`TaskQuestion`), as
   * GitClone asks what to do with a folder its clone would make that is
   * already there. Absent: it asks nothing, and the engine refuses an
   * answer (the protocol's `NotOffered`).
   */
  readonly question?: TaskQuestion<P, N, C, R>
  /** Its scripts, which run as written (`ScriptSource`). */
  readonly scripts?: (p: P) => ReadonlyArray<ScriptSource<P>>
  /**
   * What one of its scripts is written in, given its text: the `language`
   * its instruction's `code` step gives that script, and the one the engine
   * gives with a script file's text (`GetScriptFiles`), so the two name one
   * language. Absent: `text`, read as plain text.
   */
  readonly scriptLanguage?: (p: P, text: string) => string
  /**
   * How long a run may take, in milliseconds. The engine stops a run still
   * going then, as a cancel does, and the task fails with `TaskTimedOut`.
   * Absent, or undefined for these props: no limit.
   */
  readonly timeLimit?: (p: P) => number | undefined
  /**
   * Whether it runs alone: it does not start while a task that runs
   * commands (the `process` effect) is running, and no such task starts
   * while it runs. The engine holds the one that waits with an `Exclusive`
   * blocker naming the one running. Absent, or false for these props: it
   * runs beside them.
   */
  readonly exclusive?: (p: P) => boolean
  /**
   * Whether PATH is read again before each of its runs, so a run finds a
   * tool installed since PATH was last read: Prerequisites'. Only a task
   * with the `process` effect has an environment to read it for.
   *
   * - Before such a run's environment is built, the engine asks the entry
   *   point to read PATH again (`LiveEnvironment.freshPath` in the engine's
   *   options), and the run waits for a read that starts after it asks. In
   *   the app that is a read of the login shell's PATH, which a switch to
   *   the window may have asked for too: the run waits for the read the
   *   switch queued, or the one it started, never one already running.
   * - The run's environment is then built from what that read found, so
   *   the folders it added to PATH are on the run's.
   * - A read that fails, or doesn't finish within the entry point's time
   *   limit, leaves PATH as it was. The run goes on with that PATH, and the
   *   engine says so, in its own words, as the run starts: a notice under
   *   the block (`Notice`) and a line in the run's log, each saying what
   *   wasn't read, why, and that the run used the PATH from before. The
   *   block's run is told nothing of it.
   * - An entry point that reads no PATH again (the CLI and its MCP server,
   *   whose PATH is the terminal's) gives the run the PATH it has, at once.
   *
   * Absent: its runs start from PATH as it is.
   */
  readonly freshPath?: true
  /**
   * The run itself, which gets its block's services, as `checkResumed`
   * and its question's `ask` do, and no other function does. The engine
   * calls each only in a trusted session.
   */
  readonly run: (p: P, input: TaskInput<N, C, G>) => Stream.Stream<TaskEvent<K, F>, TaskError, R>
  /**
   * For a task that writes files into its `output` path, as Template's
   * Generate does: renders the files a run would write there now into
   * `into`, at the paths it would write them, and writes nothing else.
   * `into` is an empty folder of the engine's own, never `output`. It gets
   * its block's services, as `run` does, and the values and outputs a run
   * reads, each in clear.
   *
   * - Before each run of it, the engine renders, and gives the run what it
   *   rendered (`TaskInput.rendered`): the run writes the files it lists,
   *   and removes each the block's runs wrote that the render no longer
   *   gives.
   * - Once a run of it has ended, while none runs and nothing keeps it
   *   from running, in a trusted session, the engine renders again each
   *   time what it reads changes, and diffs the render against what is in
   *   `output` (the protocol's `NextFiles`), so the person reads what the
   *   next run would change before it does, and which of those files they
   *   changed since the block wrote them. A person's run that names that
   *   diff writes that render, once the engine has read `output` again and
   *   found it as the diff has it. Auto-accept (the protocol's
   *   `Settings.autoAccept`) starts that run for a person's change, and it
   *   leaves each file they changed.
   * - A failure fails the run, as one of `run` would, and is what the
   *   diff shows in place of the files.
   *
   * Absent: the engine renders nothing, and its runs' input has no
   * `rendered`.
   */
  readonly renderOutput?: "output" extends N
    ? (p: P, reads: TaskReads, into: string) => Effect.Effect<void, TaskError, R>
    : never
  /**
   * The schema of what its runs find for its view, such as what a
   * Prerequisites check found of each tool: data its view draws that the
   * outputs, which a failed run withdraws, and the log, which is text, do
   * not give. A run gives it as a `Findings` event. The engine encodes a
   * run's latest with this schema when the run ends, however it ends, and
   * sends it with the block's view (the protocol's `BlockView.findings`)
   * until the block's next run starts, the block is reset, or a reload
   * starts it over; a saved session keeps it with the run. Encoded, it is
   * JSON, as this type says, of at most the protocol's
   * `LIMITS.maxFindingsChars` characters: the engine keeps none over that,
   * none the schema cannot encode, and none whose encoding is not JSON after
   * all (a number that isn't finite, or a schema cast to this type), and says
   * so in the run's log. Every client is sent it, as the log is, so it
   * holds no secret: it says what the run found, never a value it was
   * given. Absent: its runs find nothing.
   */
  readonly findings?: Schema.Codec<F, Schema.Json>
  /**
   * What instruction mode shows the person in place of a run, built before
   * trust. Its values and outputs are redacted, as a run's are, and it
   * unwraps none: it cannot tell a sensitive one, and the person sees what
   * it returns. The engine passes `view` (`InstructionView`), which a
   * block that draws nothing above its instruction ignores. A caller that
   * builds an instruction alone, as a block's test does, may leave it out:
   * nothing is drawn above it then.
   */
  readonly instruction: (p: P, reads: TaskReads, view?: InstructionView) => Instruction
  /**
   * Its own words for its run (`TaskLabels`), or a function of its props
   * and its own form's values that gives them, as a pull request block's
   * provider picks "Create Pull Request" or "Create Merge Request", and
   * GitClone's source field picks Clone or Use This Repo. It is pure and
   * called before trust, as `outputs` is, each time its block's view is
   * read. The engine gives it the values of its own `fields` only, and none
   * of a sensitive field: a change to its own fields re-reads its view in
   * the window (the protocol's `FieldsChanged`), and one to another block's
   * would not; and every client is sent the words. It reads a value only
   * to choose its words, never to say it. An alias of it has them too, for
   * the props the alias locks. Read through `labelsOf`. Absent: "Run" and
   * "Running", a small run button, and no reset button.
   */
  readonly labels?: TaskLabelsOf<P>
  /**
   * Whether a run of it finishes the session, as Finish's does: the
   * session's first run of such a task to end Done with outcome `success`
   * does (the protocol's `SessionFinished`). A warning, a failure, a cancel
   * or a time limit finishes nothing, and once the session is finished, no
   * re-run or reset of any block changes that. A finished session is never
   * resumed: the runbook's next open starts a new one. Absent: its runs
   * finish nothing.
   */
  readonly finishesSession?: true
  /**
   * The parts of its frame it folds (`TaskFold`), as GitClone folds its
   * form once a clone is done, and its outputs. Absent: none, and its form
   * and outputs show open.
   */
  readonly folds?: ReadonlyArray<TaskFold>
  /**
   * Whether a run of it that ends Done with outcome `success` leaves it
   * nothing more to do, as a Finish with no final check: until a reset, its
   * actions hold no `run`, and the engine refuses one (the protocol's
   * `AlreadyDone`). A warning or a failure leaves it to run again. Absent:
   * it runs again after a pass too.
   */
  readonly staysDone?: (p: P) => boolean
  /**
   * Whether what a done run of it left is still there as it left it, which
   * the engine asks as a resumed session takes the run back, once the
   * session is trusted: a GitClone's repository may have gone from disk, or
   * moved to another branch, while the session was closed. Only a run that
   * ended Done is asked about. Some says what it found (`ResumedCheck`):
   * gone starts the block over, changed keeps the run; either way the
   * engine posts its notice under the block (`Notice`) until it runs again
   * or is reset. None keeps the run with no notice, and so does a check
   * that fails, or answers once the block ran or was reset since. It gets
   * its block's services, as `run` does, so it says None when it can't
   * tell, as when it can't start a program it needs. Absent: a resumed run
   * is kept as it was saved.
   */
  readonly checkResumed?: (
    p: P,
    resumed: ResumedRun,
  ) => Effect.Effect<Option.Option<ResumedCheck>, never, R>
  /**
   * Whether what it gives later blocks, here the repository it made and
   * its outputs, stands for something outside the session that changes
   * between sessions: a GitClone's folder and branch. A script task
   * (`scripts`) that reads it, with `repository`, `envFrom`, a
   * `git-credential` prop or an `{{ .outputs }}` template, or reads a
   * script task that does, in the same ways, wrote outputs that describe
   * it as it was. A resumed session takes those outputs back, and the
   * engine marks them as from an earlier run (the protocol's
   * `BlockView.fromEarlierRun`) until the block runs again. The mark only
   * informs: nothing waits for it, and the outputs are still read. Absent:
   * what it gives is not marked.
   */
  readonly outsideState?: true
  readonly shown?: ShownProps<P, S>
  /** Which of the props it shows are its messages (`TaskMessages`). Absent: none, so the window says its own words. */
  readonly messages?: TaskMessagesOf<P, NoInfer<S>>
  readonly cosmetic?: CosmeticProps<P>
  /** The roles it needs of the credential block in its `envFrom` (`RoleNeeds`). Absent: none. */
  readonly reaches?: RoleNeeds<P>
  /**
   * As a display block's: what it reads for its view (`ViewData`), as the
   * file TemplateInline shows rendered before a run. Absent: none.
   */
  readonly viewData?: ViewData<P, V, R>
  /**
   * What a person asks it while its form is open (`Lookup`), as GitClone's
   * repository browsers ask what an account can see. Absent: none.
   */
  readonly lookup?: Lookup<P, R>
}

/** The settings, pins and sources a credential block's props turn into. The provider answers it. */
export interface CredentialRequest {
  /** Where to look for an existing login. Empty turns detection off. */
  readonly detect: ReadonlyArray<DetectSource>
  /**
   * Keyed by target level: account, role, project, tenant, subscription,
   * host. A pin is the text the block's props gave, which the provider
   * matches its own way: Azure takes a tenant by its domain or its id in
   * either case, and a subscription by its id or name. The provider is the
   * authority on whether its target meets a pin: it refuses a login, or a
   * select, whose target at a pinned level does not (`pinMismatch`). The
   * engine takes the target the provider answers at a pinned level, whatever
   * its id, and refuses only an answer with no target there. Where the
   * identity has none at a level chosen after sign-in, it selects the pin's
   * own text, so a provider that matches a pin by more than its id answers
   * that level's target at `detect` and `signIn`.
   */
  readonly pins: { readonly [level: string]: string }
  /** Scopes or roles the identity must hold. */
  readonly requirements: ReadonlyArray<Requirement>
  /** Neither secret nor identity: region, zone. */
  readonly settings: { readonly [name: string]: string }
  /**
   * The sign-in methods the block offers, by name, in the order its tabs
   * show them, each once however often it is named. None offers every one
   * its provider describes, in the provider's order. The engine offers
   * only these: the view lists no other, a SignIn with another is
   * NotOffered, and a login it held is taken back only by a way it still
   * takes (a method it offers, or a source it detects from). A name the
   * provider does not describe leaves the block Unavailable: the block was
   * written for another version of the provider.
   */
  readonly methods: Option.Option<Arr.NonEmptyReadonlyArray<string>>
  /** The method the view opens on, when the block offers it and it is available. */
  readonly defaultMethod: Option.Option<string>
  /**
   * Field defaults per sign-in method: sso: { startUrl, region }. A view
   * shows none of a secret field's, and a sign-in sends it with the rest.
   */
  readonly methodDefaults: { readonly [method: string]: { readonly [field: string]: string } }
  /**
   * How the auth view draws each sign-in method, by method name: the
   * block's words, which the provider's `describe` doesn't give. Never
   * sent to the provider. Absent, or a method it doesn't name: the
   * provider's labels alone.
   */
  readonly methodLooks?: { readonly [method: string]: MethodLook }
  /**
   * By level name, the sign-in field that takes the id of a target at that
   * level, as AzureAuth's Tenant ID takes a tenant's. When a detection
   * fails with the provider's `interactionRequired` for a target at the
   * level, the block is signed out with that field filled in, in each method
   * that has it, with the target's id: the person signs in to it there. A
   * level the block pins keeps its field as the block wrote it, since the
   * pin may name the target another way than by its id. Never sent to the
   * provider. None when absent.
   */
  readonly levelFields?: { readonly [level: string]: string }
  /**
   * The view offers a Ready block's person a button to change its first
   * level after sign-in that the block does not pin and `changeFixedFor`
   * does not fix (`Ready.change`). The engine takes a ChangeTarget at any
   * level after sign-in that the block does not pin and `changeFixedFor`
   * does not fix, whether it is set or not. False when absent.
   */
  readonly offersChange?: boolean
  /**
   * By level name, the identity kinds whose target at that level the block
   * fixes, such as a service principal's tenant: a Ready block with such an
   * identity has no button to change that level, and the engine takes no
   * ChangeTarget there, nor a ChooseTarget on the Ready block: both are
   * NotOffered. None when absent.
   */
  readonly changeFixedFor?: { readonly [level: string]: ReadonlyArray<string> }
  /**
   * The levels the provider chooses before sign-in that the sign-in form
   * asks, by level name, each with the block's words for it, as today's
   * GitAuth asks its host above its tabs. The form asks such a level when
   * the block doesn't pin it and pins every level before it, under which
   * its targets are listed; the engine asks every other level once the
   * person signs in. A Ready block's Switch (`Ready.switch`) uses the look
   * too: its form asks the first such level, under the levels the login the
   * block has fixes before it, so a block that pins no level before it may
   * give a look for the level and ask it only when it switches. Never sent
   * to the provider. Absent: the form asks none, and the block has no Switch.
   */
  readonly levelLooks?: { readonly [level: string]: LevelLook }
  /**
   * What the person can do instead, in the block's words, after "No
   * existing credentials found." when detection found no login, as
   * today's GitAuth's "Sign in below, set GITLAB_TOKEN, or run 'glab auth
   * login'.". Plain text. Never sent to the provider. Absent: "Sign in
   * below."
   */
  readonly nothingFoundHint?: string
}

/** How the sign-in form, and a Ready block's Switch form, ask a level the provider chooses before sign-in (`CredentialRequest.levelLooks`). */
export interface LevelLook {
  /** The picker's label: "GitLab host". */
  readonly label: string
  /**
   * At a level that takes a typed target (the provider's `Level.typed`),
   * the field the form always shows for one, as today's GitLab Instance
   * URL. Left blank, the picker's target is the one chosen. Absent: the
   * picker's typed choice opens a field labelled `label`.
   */
  readonly typed?: {
    readonly label: string
    readonly placeholder?: string
    /** Markdown under the field. */
    readonly help?: string
  }
}

/**
 * How the auth view draws one sign-in method, as today's sign-in blocks
 * did. Markdown is the block's own, drawn as a runbook's is.
 */
export interface MethodLook {
  /** Its tab's icon. */
  readonly icon?: IconName
  /** Markdown under the tabs, saying what the method does. */
  readonly description?: string
  /** The sign-in button's words. Absent: "Authenticate". */
  readonly submit?: string
  /** Disclosures under the button: the question each opens on, and its answer, in markdown. */
  readonly help?: ReadonlyArray<{ readonly question: string; readonly answer: string }>
  /**
   * By the provider's field name: an example of what to type, markdown
   * under the field, a list to pick its value from, and the path it takes.
   */
  readonly fields?: {
    readonly [field: string]: {
      readonly placeholder?: string
      readonly help?: string
      readonly picker?: FieldPicker
      /**
       * The field takes a path on this machine, which the window offers to
       * pick in the OS's dialog with Browse…, a `file` or a `folder`, as a
       * form field's `browse` does. The path is entered whole, as if the
       * person had typed it, and the provider checks it as it checks a
       * typed one. A secret field takes none, and neither does one that has
       * `choices` or a `picker`. Absent: no Browse….
       */
      readonly browse?: { readonly kind: PathKind }
    }
  }
}

/**
 * A list the auth view offers in place of a field's text box, as today's
 * region pickers: a search over values, each beside its name. The field's
 * `placeholder` is the box's words while it holds nothing. The provider
 * gets the value picked as if it were typed. A secret field takes none,
 * and a field the provider lists `choices` for keeps the provider's.
 */
export interface FieldPicker {
  /**
   * The values, in the order shown, each with the name shown beside it. At
   * most 1,000: a block that lists more is Unavailable, with a
   * `providerFailed` error that names the field.
   */
  readonly choices: ReadonlyArray<{ readonly value: string; readonly label: string }>
  /** The search box's placeholder. */
  readonly search: string
  /** What the list says when the search matches none. */
  readonly noMatch: string
  /**
   * The row that empties the field, in these words. It shows while the
   * field holds a value, even one the method fills in. A sign-in the
   * person emptied it for gives the provider the field present and empty,
   * which a provider may read as "none", where a field the person never
   * touched is the method's default, or left out. Absent: no such row.
   */
  readonly none?: string
}

export type DetectSource =
  | { readonly kind: "env"; readonly prefix: Option.Option<string> }
  /**
   * An earlier block's outputs. The engine reads them and passes the
   * values once that block is done, passes over the source once it has
   * failed, and until then waits there.
   */
  | { readonly kind: "outputs"; readonly from: BlockId }
  /** A source the provider names itself: "cli", "adc", "gcloud". */
  | { readonly kind: "named"; readonly name: string }

/** Scopes or roles an identity must hold. The plugin protocol carries the same shape. */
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

/**
 * The most targets each of a CredentialError's `checked` lists names. Ten
 * keep the error a few lines long, and hold every host one GitAuth source
 * checks for both its providers, five each. The targets past it are
 * counted, not named.
 */
export const MAX_CHECKED_TARGETS = 10
/**
 * The longest target `checked` names: 253 characters, a DNS name's limit.
 * A provider cuts a longer one, which no resolver takes.
 */
export const MAX_TARGET_CHARS = 253
const CheckedTarget = Schema.String.check(Schema.isMaxLength(MAX_TARGET_CHARS))
/** How many a list left out, present only when it left some: targets in `checked`, names in `unmet`. */
export const LeftOut = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

export class CredentialError extends Schema.TaggedError<CredentialError>()("CredentialError", {
  kind: CredentialErrorKind,
  message: Schema.String,
  /** For `requirementNotMet`: what the identity lacks. */
  unmet: Schema.optionalKey(Schema.Array(Requirement)),
  /**
   * How many scopes and roles the identity lacks that `unmet` leaves out,
   * where the engine kept only the first (packages/core's `shownUnmet`).
   */
  unmetMore: Schema.optionalKey(LeftOut),
  /** For `toolMissing`: the tool and where to get it. */
  tool: Schema.optionalKey(Schema.Struct({ name: Schema.String, installUrl: Schema.String })),
  /**
   * For `interactionRequired`: the target, at `level`, that the person must
   * sign in to before this sign-in can use it, with its `name` when the
   * provider gives one (marked and cut as `shownTargetName` has it).
   */
  interaction: Schema.optionalKey(
    Schema.Struct({
      level: Schema.String,
      id: Schema.String,
      name: Schema.optionalKey(Schema.String),
    }),
  ),
  /**
   * For a detection that checks a login at several targets in turn, as
   * GitAuth's does at each git host: the targets whose login was refused,
   * in the order checked, and those it left unchecked, each with the limit
   * that stopped it first (`count`, the most targets it checks; `time`,
   * its deadline), in the order it would have checked them. Each list
   * names at most MAX_CHECKED_TARGETS, and its `More` count says how many
   * it left out.
   */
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

/**
 * The most roles one credential block names: each is a target the engine
 * checks the provider for, so the count is the size of a check.
 */
export const MAX_REACH_ROLES = 20

/** The most characters a role's name has: it names a variable and a row. */
export const MAX_REACH_ROLE_NAME = 64

/** The most characters a role's label or `when` has: a line of a row. */
export const MAX_REACH_TEXT = 200

/**
 * The most characters, counted by code point, a target's id has, as the
 * block gives it to the provider: a tenant ID is 36, a domain name 253 at
 * most. The credential schema and the plugins count code points.
 */
export const MAX_REACH_ID = 256

/**
 * What is wrong with a target's id before any provider sees it, whatever
 * the provider: more than `MAX_REACH_ID` code points, or a control
 * character, in which a flag, a path or a line break could hide. Undefined
 * when nothing is, as a phrase for after the role's name.
 */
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

/** `text` for a message about it: its start, quoted, with "…" where it was cut at `max` characters. */
const excerpt = (text: string, max = 40): string =>
  `"${text.length <= max ? text : `${text.slice(0, max).replace(/[\uD800-\uDBFF]$/u, "")}…`}"`

/**
 * A target a runbook uses by name, as an Azure tenant by what it is for:
 * "landing zone", "billing". A credential block lists them
 * (`CredentialBlock.reach`) and a task names the ones it needs
 * (`TaskBlock.reaches`).
 */
export const ReachRole = Schema.Struct({
  /** What the target is for. Spellings that make one `roleKey` are the same role. */
  role: Schema.String,
  /**
   * The target's id, as written: it may read a value, `{{ .outputs.b.Id }}`,
   * that a block earlier in the runbook gives. Absent: the target the block
   * signed in at the level (`Reach.level`).
   */
  id: Schema.optionalKey(Schema.String),
  /** Shown in place of the role. */
  label: Schema.optionalKey(Schema.String),
  /** An empty id then means the runbook does not need the target this time. */
  optional: Schema.optionalKey(Schema.Boolean),
  /** When the runbook needs the target, in words, for the person to read. */
  when: Schema.optionalKey(Schema.String),
})
export type ReachRole = typeof ReachRole.Type

/** The upper-case, underscored form of a role that names it, and the variable it sets: "landing zone" is "LANDING_ZONE". */
export const roleKey = (role: string): string =>
  role
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")

/** The variable a role's target id reaches a run in: the block's `env` prefix, then the role's key. */
export const roleEnvName = (env: string, role: string): string => `${env}${roleKey(role)}`

/**
 * What a list of roles gets wrong, each as the issue a schema check
 * reports at the role's own `role`, `label` or `when`: none that names
 * nothing or is named past `MAX_REACH_ROLE_NAME`, none whose key is one
 * `reserved` takes (the variable is the block's own), none that makes the
 * variable of an earlier one, no label or `when` past `MAX_REACH_TEXT`, and
 * no more than `MAX_REACH_ROLES` of them, said with how many there are.
 * An id is not checked here: it may read a value, and the props are checked
 * again once filled, which would fail the whole block for one role's id. It
 * is checked where it is read (`Reach.idProblem`). `at` is the roles' path
 * in the props.
 */
export const reachRoleIssues = (
  roles: ReadonlyArray<ReachRole>,
  {
    env,
    reserved,
    at,
  }: {
    readonly env: string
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
            issue: `it lists ${roles.length} roles, at most ${MAX_REACH_ROLES}: each is a tenant the block checks`,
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

/**
 * The targets a credential block's runbook names, which its engine checks
 * for: a role is a target the person signed in to the provider for, or one
 * more it can reach, with the provider's `reach` and `signInTo`.
 *
 * - `prop` holds them, as written. The block only shows that prop, as it
 *   shows its title: what it reads checks, and nothing waits for it, so a
 *   step that uses the sign-in can give a role's id without holding the
 *   sign-in up. A role waits for what its own `id` reads.
 * - Each role gives a run that names the block in `envFrom` a variable,
 *   `env` and the role's key (`roleEnvName`): its target's id, empty when
 *   the role is not needed.
 */
export interface Reach<P> {
  readonly prop: keyof P & string
  /** The provider's level whose targets the roles name. The provider must check it (`level.reach`). */
  readonly level: string
  /** What each role's variable starts with: `AZURE_TENANT_`. */
  readonly env: string
  readonly roles: (p: P) => ReadonlyArray<ReachRole>
  /**
   * Why an id, as a role gives it, is not one the provider takes, as a
   * phrase for after the role's name ("is not a tenant ID or a domain
   * name"), or none. The engine asks it, after `reachIdIssue`, of every id
   * before the provider sees it, written out or read from a value: the
   * role's row says why, and nothing asks the provider about it. Absent: any
   * text within `reachIdIssue`.
   */
  readonly idProblem?: (id: string) => string | undefined
}

/**
 * The roles a task needs of the credential block of one `scope` in its
 * `envFrom`: a run waits for each, and does not start if the provider
 * refuses one. The parser checks that exactly one such block is named, and
 * that it lists each role.
 */
export interface RoleNeeds<P> {
  /** The prop the names are written in. */
  readonly prop: keyof P & string
  /** The scope of the credential block that lists them (`CredentialBlock.scope`). */
  readonly scope: string
  readonly roles: (p: P) => ReadonlyArray<string>
}

/**
 * Gives environment under a named scope, with an expiry. Detected, or
 * obtained through a sign-in method. The block does no I/O: it names a
 * provider and turns its props into one request. The engine runs the
 * lifecycle.
 *
 * `request` and `instruction` get its props filled (Filling, above).
 *
 * - It waits, Blocked, for each block whose outputs its own props read to
 *   be done, and for each field they read to hold a value, as a task does;
 *   never for what its title and description read. Its lifecycle starts
 *   with the request its props make then.
 * - Its props, and what it waits for, read each form as of that form's
 *   latest Submit, and as it starts before the first: what it signs in
 *   with changes only when the person submits, so an edit typed a key at
 *   a time neither starts it over nor blocks it. A form with no Submit (a
 *   task's own, or any under the test runner's live form values) is read
 *   as it is. Its title and description read each change, as any block's.
 * - A reference that has no value once nothing blocks it (a field no form
 *   it reads has, an output its block did not give), props its schema
 *   refuses once filled, or a prop that still holds `{{ }}` once filled
 *   (Filling, above), fail it with `PropError`, until what it reads
 *   changes. What its title and its description read fails nothing.
 * - When the request its props make changes, or something blocks it
 *   again, its lifecycle starts over as a reloaded block's does: its call
 *   stops, its login is withdrawn, and its first detection tries that
 *   login again. The session logs `CredentialStartedOver`.
 * - An agent's SignIn or Confirm while a form its `inputsId` names is not
 *   yet Submitted is refused, naming the form (`ActResult`'s `Refused`),
 *   as an agent's run of a task is: the request was made from the form's
 *   starting values.
 */
export interface CredentialBlock<P> extends BlockBase<P> {
  readonly class: "credential"
  /**
   * It gives `env`. It does not list `git-credential`: a block that maps
   * its values to one (`gitCredential`) provides it (`providesOf` in
   * registry.ts).
   */
  readonly provides: readonly ["env"]
  /** What signing in may do: open a browser, reach the network, write its state directory. */
  readonly effects: ReadonlyArray<MachineEffect>
  /** The environment scope it fills: "aws". */
  readonly scope: string
  /** The credential provider that serves it, by registry name. */
  readonly provider: string
  /**
   * Every environment variable its provider may set for a run. A run gets
   * only these from the block. The engine strips the names of every
   * credential block in the registry from the base environment, so a script
   * gets a credential only from a block it names in `envFrom`. Known without
   * starting the provider, unlike its `describe` answer.
   */
  readonly envNames: ReadonlyArray<string>
  /** Its props as written: what another block may read of it is known when the runbook is parsed. */
  readonly outputs: (p: P) => OutputDecls<string>
  /** Its props filled. */
  readonly request: (p: P) => CredentialRequest
  /** Its props filled, as `request` gets them. */
  readonly instruction: (p: P) => Instruction
  readonly cosmetic?: CosmeticProps<P>
  /** The targets its runbook names by role (`Reach`). Absent: none. */
  readonly reach?: Reach<P>
  /**
   * The git credential a task that names this block in a `git-credential`
   * prop gets (`TaskInput.gitCredential`), from the values its provider
   * gives a run's environment, by name. None when they hold none. The
   * engine calls it as each such run starts, while the block is Ready.
   * Declaring it makes the block provide `git-credential` (`providesOf` in
   * registry.ts).
   */
  readonly gitCredential?: (
    values: ReadonlyMap<string, Redacted.Redacted<string>>,
  ) => Option.Option<Omit<GitCredentialRef, "block">>
  /**
   * Whether its login stands for something outside the session that
   * changes between sessions: the tenants and subscriptions an Azure
   * sign-in chose among, or the account a git host token belongs to. As a
   * task's `outsideState`, a script task that reads it wrote outputs that
   * describe that as it was, which a resumed session marks as from an
   * earlier run. Absent: its login is not marked.
   */
  readonly outsideState?: true
}

// ---------------------------------------------------------------------------
// Trust
// ---------------------------------------------------------------------------

/** Stands for the services a block asks for, so the types below can tell which functions get them. */
interface AskedServices {
  readonly askedServices: "the services a block asks for"
}

/**
 * A block of each class, asking for `AskedServices`, and naming paths; a
 * task's question, whose `ask` is a block's function too; and view data,
 * whose `templates` and `read` are too.
 */
type EachClass =
  | DisplayBlock<unknown>
  | FormBlock<unknown>
  | TaskBlock<unknown, string, AskedServices, string>
  | TaskQuestion<unknown, string, string, AskedServices>
  | ViewData<unknown, unknown, AskedServices>
  | Lookup<unknown, AskedServices>
  | CredentialBlock<unknown>

/** Whether `A` is a function. `never`, which extends every type, is not one. */
type IsFunction<A> = [A] extends [never]
  ? false
  : A extends (...args: never) => unknown
    ? true
    : false

/** The name of each function a block of some class declares. */
type FunctionName<B> = B extends unknown
  ? { [K in keyof B]-?: IsFunction<NonNullable<B[K]>> extends true ? K : never }[keyof B]
  : never

export type BlockFunction = FunctionName<EachClass>

/** What the function named `F` returns, in each class that declares it. */
type ReturnOf<F extends BlockFunction, B = EachClass> = B extends unknown
  ? F extends keyof B
    ? NonNullable<B[F]> extends (...args: never) => infer A
      ? A
      : never
    : never
  : never

/** The services a returned effect or stream asks for. */
type ServicesIn<A> =
  A extends Effect.Effect<unknown, unknown, infer R>
    ? R
    : A extends Stream.Stream<unknown, unknown, infer R>
      ? R
      : never

/** The function named `F` gets no services, so it can do no I/O. */
type GetsNoServices<F extends BlockFunction> = [AskedServices] extends [ServicesIn<ReturnOf<F>>]
  ? false
  : true

/**
 * Whether the engine may call each function a block declares before the
 * person trusts the session. One that may gets no services, only its
 * arguments (props decode with none either), so it does no I/O. One that may
 * not gets its block's services, which the engine holds only for a trusted
 * session. The compiler checks each entry against the function's type, and
 * fails while a block type declares a function this does not list.
 */
export const BEFORE_TRUST = {
  runbookFiles: true,
  runbookFilesFrom: true,
  ignoredSettings: true,
  outputs: true,
  fields: true,
  paths: true,
  scripts: true,
  scriptLanguage: true,
  timeLimit: true,
  exclusive: true,
  staysDone: true,
  listsRepository: true,
  checkResumed: false,
  ask: false,
  templates: true,
  read: false,
  answer: false,
  viewValues: true,
  showWhen: true,
  instruction: true,
  request: true,
  gitCredential: true,
  run: false,
  renderOutput: false,
  // A chooser's (`Chooser`), not a block's: it returns a variant, no effect.
  choose: true,
} as const satisfies { readonly [F in BlockFunction]: GetsNoServices<F> } & {
  readonly choose: [ServicesIn<ReturnType<Chooser<ReadonlyArray<Variant>>["choose"]>>] extends [
    never,
  ]
    ? true
    : false
}

// ---------------------------------------------------------------------------
// Definitions
// ---------------------------------------------------------------------------

/**
 * Each `define*` is the identity function. It exists so the compiler infers
 * a block's props, output keys and services from the literal, and checks the
 * literal against its class. It infers them from the literal alone, not
 * from where the block goes (`NoInfer`): a registry's `Entry`, whose blocks
 * take `any`, would make a block that reads no view data read `any`.
 */
export const defineDisplay = <P, V = never, R = never>(
  block: DisplayBlock<P, V, R>,
): NoInfer<DisplayBlock<P, V, R>> => block
export const defineForm = <P, S extends keyof P & string = never, V = never, R = never>(
  block: FormBlock<P, S, V, R>,
): NoInfer<FormBlock<P, S, V, R>> => block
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
  } & Refused<P, X>,
): NoInfer<TaskBlock<P, K, R, N, S, F, C, V, ReferencedBy<P, X>>> => block
export const defineCredential = <P>(block: CredentialBlock<P>): CredentialBlock<P> => block

/**
 * A second MDX tag for a block, with some props locked: GitHubAuth is GitAuth
 * with `provider="github"`. One registry line each. `S` is the block's props
 * schema.
 */
export interface Alias<S extends Schema.Top> {
  readonly name: string
  readonly since: string
  readonly of: string
  /**
   * Props the alias sets, as an author would write them: the parser adds
   * them to the props as written and decodes them with the block's schema.
   * An author who sets one of them gets a configuration error.
   */
  readonly locked: Partial<S["Encoded"]>
}

/** A block as a chooser names its variants: its name and class. */
interface Variant {
  readonly name: string
  readonly class: BlockClass
}

/**
 * One MDX tag for two or more blocks of different classes, which the props
 * as written choose between: an Iframe is a display block without
 * `outputs` and a form with them. Each variant is a block named for the
 * tag, of a class no other variant has (`registryProblems`), so a parsed
 * block's class names its variant from then on. One registry line.
 *
 * `choose` picks by presence and shape only: whether a prop is written,
 * and whether its value is a string, a number, a boolean, an array, an
 * object or empty, and how long an array is; and of a boolean prop, only
 * whether it is true (`writtenTrue`), as TemplateInline's `generateFile`
 * makes it a task. Never by what any other value means, so the chosen
 * variant's own schema decodes every prop and reports each problem at its
 * line, as for any block, and no value moves a block between classes
 * unseen: a boolean prop's variants refuse a text other than "true" or
 * "false", such as a template, at its line. It is pure: it reads only
 * `written`, each prop as the author wrote it, before any decode, and
 * returns one of `variants`. The parser calls it before trust
 * (`BEFORE_TRUST.choose`).
 */
export interface Chooser<V extends ReadonlyArray<Variant>> {
  readonly name: string
  readonly since: string
  readonly variants: V
  readonly choose: (written: Readonly<Record<string, unknown>>) => V[number]
}

/**
 * Whether a boolean prop is written true, the one meaning a chooser may
 * read (`Chooser`): as a bare prop or `{true}`, or as the text "true", as
 * today's app read its text. Anything else, `false` and "false" too, is
 * not true.
 */
export const writtenTrue = (written: unknown): boolean => written === true || written === "true"

/** As `define*`: the identity, so the compiler infers the variants. */
export const defineChooser = <const V extends ReadonlyArray<Variant>>(
  chooser: Chooser<V>,
): Chooser<V> => chooser
