/**
 * `runbook_test.yml`: the answers a runbook's tests give and what each test
 * expects. Its format is today's (`docs/.../authoring/testing.mdx`), with
 * two changes: a key the format does not have is an error, where today it is
 * ignored (`expects:` fell back to success), and what a step may say about a
 * block comes from the block's definition in the registry. It adds one
 * token, `${RUNBOOKS_TEST_DIR}`, in a test case's env values (`EnvValue`).
 *
 * Two layers, one source, the table of what each kind of block allows:
 *
 * - `TestFile`, the format: every key any kind of block allows. The JSON
 *   Schema for editors is this schema's (`testFileJsonSchema`).
 * - `bindTestFile`, the binding to one runbook: each step's block found
 *   through the registry, and the step held to what that block's kind
 *   allows. A runbook is needed for it, so an editor's schema cannot carry
 *   it.
 */
import { Effect, Result, Schema, SchemaGetter, SchemaIssue } from "effect"
import { nodeAt, parseYaml, yamlData } from "@runbooks/core/document/yamlData"
import { isMap, isScalar, isSeq, type LineCounter, type Node } from "yaml"
import { isIdWord, type MachineEffect } from "@runbooks/blocks-core/contract"
import { FieldValue } from "@runbooks/blocks-core/form"
import type { AnyBlock } from "@runbooks/blocks-core/registry"
import type { RunbookDocument } from "@runbooks/core/document/document"
import { nearest } from "@runbooks/core/document/nearest"
import { errorMessage } from "@runbooks/core/errors/message"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { ExpectedStatus } from "./contract.ts"

// ---------------------------------------------------------------------------
// What each kind of block allows
// ---------------------------------------------------------------------------

/**
 * A block's kind, for a test: its class, unless it is external. A block that
 * declares the `push` effect is external: a test cannot reach what it
 * changes, so it never runs it.
 */
export const StepKind = Schema.Literals(["display", "form", "task", "credential", "external"])
export type StepKind = typeof StepKind.Type

/**
 * Why a block, or a choice of its question (`Choice.effects`), is external:
 * what its `effects` declare that a test cannot undo. Undefined for one
 * that is not.
 */
export function externalBecause(effects: ReadonlyArray<MachineEffect>): string | undefined {
  return effects.includes("push") ? "declares push" : undefined
}

export const kindOf = (block: AnyBlock): StepKind =>
  externalBecause(block.effects) === undefined ? block.class : "external"

/** The keys a step may have besides `block` and `expect`. */
type StepKey =
  | "env_prefix"
  | "missing_outputs"
  | "error_contains"
  | "assertions"
  | "set_outputs"
  | "answer"

interface KindRules {
  /** The first is what a step that says no `expect` expects, when it is allowed. */
  readonly expects: ReadonlyArray<ExpectedStatus>
  readonly keys: ReadonlyArray<StepKey>
}

/**
 * What a step may say about a block of each kind.
 *
 * - A display block does not run: it can only be misconfigured or skipped.
 * - A form succeeds when its values are accepted, and fails when they are not.
 * - Only a task can warn, or be hidden: by its `showWhenBlock`, or by a
 *   block it is written inside, as ShowWhen. A hidden one does not run.
 * - A credential can wait on a block it reads outputs from, so it can be blocked.
 * - An external block never runs: it skips, is blocked, or is ready to run, and says so.
 *
 * `error_contains` goes with `config_error`, `missing_outputs` with
 * `blocked`, `set_outputs` with a form that declares outputs, and
 * `answer` with a task that asks a question (`TaskBlock.question`), one
 * of the choices it offers that is not external (`externalBecause`).
 */
export const KIND_RULES: { readonly [K in StepKind]: KindRules } = {
  display: { expects: ["success", "skip", "config_error"], keys: ["error_contains"] },
  form: {
    expects: ["success", "fail", "skip", "config_error"],
    keys: ["error_contains", "assertions", "set_outputs"],
  },
  task: {
    expects: ["success", "fail", "warn", "blocked", "skip", "hidden", "config_error"],
    keys: ["error_contains", "missing_outputs", "assertions", "answer"],
  },
  credential: {
    expects: ["success", "fail", "blocked", "skip", "config_error"],
    keys: ["env_prefix", "error_contains", "missing_outputs", "assertions"],
  },
  external: { expects: ["skip", "blocked", "ready"], keys: [] },
}

/** What a step that says no `expect` expects. An external block's step must say `skip`, `blocked` or `ready`. */
export const DEFAULT_EXPECT: ExpectedStatus = "success"

// ---------------------------------------------------------------------------
// The format
// ---------------------------------------------------------------------------

const Text = Schema.NonEmptyString
/** A block's id as the runbook writes it. */
const BlockName = Schema.String.check(isIdWord)
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/**
 * A regular expression, as `new RegExp` reads it with no flags. One it
 * cannot read is an error at its line in the test file, so nothing runs.
 */
const Pattern = Text.pipe(
  Schema.decodeTo(Schema.instanceOf(RegExp), {
    decode: SchemaGetter.transformEffect((written: string, options) =>
      Effect.try({
        try: () => new RegExp(written),
        catch: (error) =>
          new SchemaIssue.InvalidValue(
            {
              message: `not a regular expression: ${errorMessage(error)}`,
            },
            written,
            options,
          ),
      }),
    ),
    encode: SchemaGetter.transform((regex: RegExp) => regex.source),
  }),
)

/** A duration as `timeout` takes it: `500ms`, `30s`, `5m`, `1h`. */
export const Duration = Schema.String.check(Schema.isPattern(/^\d+(ms|s|m|h)$/u))

export const Settings = Schema.Struct({
  use_temp_working_dir: Schema.optionalKey(Schema.Boolean),
  working_dir: Schema.optionalKey(Schema.String),
  output_path: Schema.optionalKey(Schema.String),
  timeout: Schema.optionalKey(Duration),
  parallelizable: Schema.optionalKey(Schema.Boolean),
})

export const FuzzType = Schema.Literals([
  "string",
  "int",
  "float",
  "bool",
  "enum",
  "email",
  "url",
  "uuid",
  "date",
  "timestamp",
  "words",
  "list",
  "map",
])

/**
 * A key a file may leave empty: absent, or the key with nothing after it,
 * as the generated `runbook_test.yml` writes `steps:` above its
 * commented-out steps. Either way it is unset.
 */
const mayBeEmpty = <S extends Schema.Top>(schema: S) => Schema.optionalKey(Schema.NullOr(schema))

/**
 * The most a fuzz setting may ask for, refused at its line. At these, a
 * list as JSON text is under 104 KB and a map without a `schema` under
 * 105 KB, so either fits the one environment variable a script reads a
 * value from: 128 KiB on Linux (MAX_ARG_STRLEN), as the engine holds a
 * run's `env` to it (`RUN_ENV_LIMITS.variableBytes`). Today's defaults
 * are 8 to 18 characters, 2 to 5 words, and 2 to 5 items.
 */
export const FUZZ_LIMITS = {
  /** Characters in a string, a list item or a map value: `length`, `minLength`, `maxLength`. */
  length: 1024,
  /** Words in a `words` value: `wordCount`, `minWordCount`, `maxWordCount`. */
  wordCount: 1024,
  /** Items in a list, entries in a map, and names in a map's `schema`: `count`, `minCount`, `maxCount`, `schema`. */
  count: 100,
} as const

/** A fuzz size: a whole number from 0 to `most`. */
const SizeUpTo = (most: number, of: string) =>
  Count.check(Schema.isLessThanOrEqualTo(most, { message: `at most ${most}, the most ${of}` }))
const Length = SizeUpTo(FUZZ_LIMITS.length, "characters a fuzz string, list item or map value has")
const WordCount = SizeUpTo(FUZZ_LIMITS.wordCount, "words a fuzz words value has")
const ItemCount = SizeUpTo(FUZZ_LIMITS.count, "items or entries a fuzz list or map has")

/** How a fuzz input draws its value. A setting left empty (`max:`) is unset, as the docs say. */
export const FuzzConfig = Schema.Struct({
  type: FuzzType,
  length: mayBeEmpty(Length),
  minLength: mayBeEmpty(Length),
  maxLength: mayBeEmpty(Length),
  pattern: mayBeEmpty(Schema.String),
  prefix: mayBeEmpty(Schema.String),
  suffix: mayBeEmpty(Schema.String),
  includeSpaces: mayBeEmpty(Schema.Boolean),
  includeSpecialChars: mayBeEmpty(Schema.Boolean),
  min: mayBeEmpty(Schema.Finite),
  max: mayBeEmpty(Schema.Finite),
  options: mayBeEmpty(Schema.Array(Schema.String)),
  domain: mayBeEmpty(Schema.String),
  minDate: mayBeEmpty(Schema.String),
  maxDate: mayBeEmpty(Schema.String),
  format: mayBeEmpty(Schema.String),
  wordCount: mayBeEmpty(WordCount),
  minWordCount: mayBeEmpty(WordCount),
  maxWordCount: mayBeEmpty(WordCount),
  count: mayBeEmpty(ItemCount),
  minCount: mayBeEmpty(ItemCount),
  maxCount: mayBeEmpty(ItemCount),
  schema: mayBeEmpty(
    Schema.Array(Schema.String).check(
      Schema.isMaxLength(FUZZ_LIMITS.count, {
        message: `at most ${FUZZ_LIMITS.count} names, the most fields an entry of a fuzz map has`,
      }),
    ),
  ),
})
export type FuzzConfig = typeof FuzzConfig.Type

/**
 * A value as written: text, a number, true or false, a list or a map. A map
 * with a `fuzz` key is a fuzz configuration, never a value, so one that is
 * wrong is an error rather than a map passed on as written. It is spelled
 * out here, where `FieldValue` checks its depth by a walk, so the editor's
 * JSON Schema has its shape.
 */
const LiteralShape: Schema.Codec<FieldValue> = Schema.Union([
  Schema.String,
  Schema.Finite,
  Schema.Boolean,
  Schema.Array(Schema.suspend((): Schema.Codec<FieldValue> => LiteralShape)),
  Schema.Record(
    Schema.String.check(Schema.isPattern(/^(?!fuzz$)/u)),
    Schema.suspend((): Schema.Codec<FieldValue> => LiteralShape),
  ),
])

/** A value as written, decoded as the form value `SetValues` enters, so one no form holds is an error at its line. */
const LiteralValue = LiteralShape.pipe(Schema.decodeTo(FieldValue))

export const FuzzInput = Schema.Struct({ fuzz: FuzzConfig })
/** A decoded input is a fuzz configuration exactly when it has the `fuzz` key, which no value has. */
export const isFuzzInput = Schema.is(FuzzInput)

/** An input's answer: a fuzz configuration, a value, or nothing, written `key:` alone, which gives none. */
export const InputValue = Schema.Union([FuzzInput, Schema.Null, LiteralValue])

/** `inputsID.varName`: the block whose fields it answers, and the field. */
export const InputKey = Schema.String.check(Schema.isPattern(/^[^.\s]+\.[^.\s]+$/u))

const pathAssertion = <T extends string>(type: T) =>
  Schema.Struct({ type: Schema.Literal(type), path: Text })

export const Assertion = Schema.Union([
  pathAssertion("file_exists"),
  pathAssertion("file_not_exists"),
  pathAssertion("dir_exists"),
  pathAssertion("dir_not_exists"),
  Schema.Struct({ type: Schema.Literal("file_contains"), path: Text, contains: Text }),
  Schema.Struct({ type: Schema.Literal("file_not_contains"), path: Text, contains: Text }),
  Schema.Struct({ type: Schema.Literal("file_matches"), path: Text, pattern: Pattern }),
  Schema.Struct({ type: Schema.Literal("file_equals"), path: Text, value: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("output_equals"),
    block: BlockName,
    output: Text,
    value: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("output_matches"),
    block: BlockName,
    output: Text,
    pattern: Pattern,
  }),
  Schema.Struct({ type: Schema.Literal("output_exists"), block: BlockName, output: Text }),
  Schema.Struct({
    type: Schema.Literal("files_generated"),
    block: BlockName,
    min_count: Schema.optionalKey(Count),
  }),
  Schema.Struct({ type: Schema.Literal("script"), command: Text }),
])
export type Assertion = typeof Assertion.Type

const STEP_FIELDS = {
  env_prefix: Schema.String,
  missing_outputs: Schema.Array(Text),
  error_contains: Text,
  assertions: Schema.Array(Assertion),
  set_outputs: Schema.Record(Text, Schema.String),
  /**
   * The step's answer to the question its block may ask, one of the
   * choices it offers, sent ahead (RunBlock's `answer`).
   */
  answer: Schema.String,
} satisfies { readonly [K in StepKey]: Schema.Top }

/** Every key some kind of block allows, from `KIND_RULES`. */
const allowedKeys: ReadonlyArray<StepKey> = [
  ...new Set(Object.values(KIND_RULES).flatMap(({ keys }) => keys)),
]
const allowedExpects: ReadonlyArray<ExpectedStatus> = ExpectedStatus.literals.filter((status) =>
  Object.values(KIND_RULES).some(({ expects }) => expects.includes(status)),
)

const optionalFields = Object.fromEntries(
  allowedKeys.map((key) => [key, Schema.optionalKey(STEP_FIELDS[key])]),
) as { readonly [K in StepKey]: Schema.optionalKey<(typeof STEP_FIELDS)[K]> }

export const Step = Schema.Struct({
  /** The block's id. */
  block: BlockName,
  expect: Schema.optionalKey(Schema.Literals(allowedExpects)),
  ...optionalFields,
})
export type Step = typeof Step.Type

export const Cleanup = Schema.Union([
  Schema.Struct({ command: Text }),
  Schema.Struct({ path: Text }),
])

/**
 * The one token a test case's env value may hold: the real path of the
 * folder runbook_test.yml is in, as `expandEnvValue` puts it in.
 */
export const TEST_DIR_TOKEN = "${RUNBOOKS_TEST_DIR}"

/**
 * An env value's parts, in the order `expandEnvValue` reads them: `$${`, a
 * `${` with what follows up to its `}` if it has one, text with no `$`, and
 * a `$` that starts neither.
 */
const ENV_VALUE_PART = /\$\$\{|\$\{[^}]*\}?|[^$]+|\$/gu

/** What `EnvValue` takes, as one pattern, for the editor's JSON Schema. */
const ENV_VALUE_PATTERN = /^(?:[^$]|\$\$\{|\$\{RUNBOOKS_TEST_DIR\}|\$(?!\{))*$/u

/** Each `${` part of `value` other than the token, as written. */
const unknownTokens = (value: string): ReadonlyArray<string> =>
  Array.from(value.matchAll(ENV_VALUE_PART), ([part]) => part).filter(
    (part) => part.startsWith("${") && part !== TEST_DIR_TOKEN,
  )

/**
 * A test case's env value: text in which `${RUNBOOKS_TEST_DIR}` is the one
 * token and `$${` writes `${`. Any other `${` is an error at its line: no
 * variable of the environment `runbooks test` started with, such as a
 * credential that runs don't get, can be copied into a run's.
 */
const EnvValue = Schema.String.check(
  Schema.makeFilter(
    (value: string) => {
      const unknown = unknownTokens(value)
      return unknown.length === 0
        ? undefined
        : `${unknown.join(", ")} can't be used: an env value expands only ${TEST_DIR_TOKEN}, the folder runbook_test.yml is in. Write $\${ for a literal \${.`
    },
    { toJsonSchema: () => ({ pattern: ENV_VALUE_PATTERN.source }) },
  ),
)

/**
 * `value`, one `EnvValue` took, with each `${RUNBOOKS_TEST_DIR}` replaced by
 * `folder` and each `$${` by `${`. The rest stays as written.
 */
export const expandEnvValue = (value: string, folder: string): string =>
  value.replace(ENV_VALUE_PART, (part) =>
    part === "$${" ? "${" : part === TEST_DIR_TOKEN ? folder : part,
  )

export const TestCase = Schema.Struct({
  name: Text,
  description: Schema.optionalKey(Schema.String),
  /** Added to the environment runbooks test started with; see `EnvValue`. */
  env: mayBeEmpty(Schema.Record(Schema.String, EnvValue)),
  inputs: mayBeEmpty(Schema.Record(InputKey, InputValue)),
  /** Absent or empty: every block once, in document order. */
  steps: mayBeEmpty(Schema.Array(Step)),
  assertions: mayBeEmpty(Schema.Array(Assertion)),
  cleanup: mayBeEmpty(Schema.Array(Cleanup)),
})
export type TestCase = typeof TestCase.Type

export const TestFile = Schema.Struct({
  version: Schema.optionalKey(Schema.Literal(1)),
  settings: Schema.optionalKey(Settings),
  tests: Schema.Array(TestCase).check(Schema.isMinLength(1)),
})
export type TestFile = typeof TestFile.Type

/**
 * The JSON Schema file an editor checks `runbook_test.yml` against:
 * `TestFile`'s, keys closed, as one Draft 2020-12 document. It holds the
 * format only: what a step may say about a block needs the runbook.
 */
export function testFileJsonSchema(): string {
  const { schema, definitions } = Schema.toJsonSchemaDocument(TestFile, {
    onExcessProperty: "error",
  })
  const file = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "runbook_test.yml",
    description: "The tests of the runbook in the same folder, for `runbooks test`.",
    ...schema,
    ...(Object.keys(definitions).length === 0 ? {} : { $defs: definitions }),
  }
  return `${JSON.stringify(file, null, 2)}\n`
}

/** Every key the format has somewhere, for the suggestion a misspelt one gets. */
const KNOWN_KEYS: ReadonlyArray<string> = [
  ...new Set(
    [
      TestFile,
      Settings,
      TestCase,
      Step,
      FuzzConfig,
      ...Assertion.members,
      ...Cleanup.members,
    ].flatMap((struct) => Object.keys(struct.fields)),
  ),
]

// ---------------------------------------------------------------------------
// The binding to one runbook
// ---------------------------------------------------------------------------

/** What a test file may say about one block of a runbook. */
export interface Target {
  /** The tag as written, for messages. */
  readonly tag: string
  readonly kind: StepKind
  /** For an external block, why: `externalBecause`. */
  readonly external?: string
  /**
   * The outputs it declares; undefined for a display block, and for a
   * misconfigured one, which has no props to declare them from.
   */
  readonly outputs: ReadonlyArray<string> | undefined
  /** Whether `inputs` may answer its fields: a form, or a task with a form of its own. */
  readonly takesInputs: boolean
  /** The keys of the choices its question offers (`TaskBlock.question`): none for a block that asks none. */
  readonly choices: ReadonlyArray<string>
  /** Why each external choice among them is (`externalBecause`), by key: a test never gives one. */
  readonly externalChoices: ReadonlyMap<string, string>
}

/** Each block of `document` with an id, by the id as written and as templates write it. */
export function targetsOf(document: RunbookDocument): Map<string, Target> {
  const targets = new Map<string, Target>()
  const seen = new Set<string>()
  for (const node of document.blocks) {
    // As the parser and the graph: an id is the first block's that has it; a later one is a duplicateId error.
    if (node.id === undefined || seen.has(node.id)) continue
    seen.add(node.id)
    const { block } = node
    const outputs =
      node._tag === "Misconfigured" || node.class === "display"
        ? undefined
        : Object.keys(node.block.outputs(node.props))
    const external = externalBecause(block.effects)
    const target: Target = {
      tag: node.tag,
      kind: kindOf(block),
      ...(external === undefined ? {} : { external }),
      outputs,
      ...asksOf(block),
    }
    targets.set(node.id, target)
    if (node.idAsWritten !== undefined) targets.set(node.idAsWritten, target)
  }
  return targets
}

/**
 * What a test step may ask of a block by its class: `inputs` for its
 * fields, a form's or a task's own, and `answer` for a task's question.
 */
function asksOf(block: AnyBlock): Pick<Target, "takesInputs" | "choices" | "externalChoices"> {
  switch (block.class) {
    case "form":
      return { takesInputs: true, choices: [], externalChoices: new Map() }
    case "task": {
      const choices = block.question?.choices ?? []
      return {
        takesInputs: block.fields !== undefined,
        choices: choices.map(({ key }) => key),
        externalChoices: new Map(
          choices.flatMap(({ key, effects }) => {
            const why = externalBecause(effects ?? [])
            return why === undefined ? [] : [[key, why] as const]
          }),
        ),
      }
    }
    case "display":
    case "credential":
      return { takesInputs: false, choices: [], externalChoices: new Map() }
  }
}

const quoted = (values: ReadonlyArray<string>) => values.map((v) => `"${v}"`).join(", ")

type Issue = { readonly path: ReadonlyArray<PropertyKey>; readonly issue: string }

function stepIssues(step: Step, at: ReadonlyArray<PropertyKey>, target: Target): Issue[] {
  const issues: Issue[] = []
  const rules = KIND_RULES[target.kind]
  const what = `<${target.tag}> "${step.block}"`
  const expect = step.expect ?? DEFAULT_EXPECT
  if (!rules.expects.includes(expect))
    issues.push({
      path: step.expect === undefined ? at : [...at, "expect"],
      issue:
        target.kind === "external"
          ? `${what} ${target.external ?? "is external"}, so a test never runs it: say expect: ready, expect: blocked, or expect: skip`
          : `${what} cannot be expected to be ${expect}. Expected one of ${quoted(rules.expects)}`,
    })
  for (const key of allowedKeys) {
    if (step[key] === undefined) continue
    if (!rules.keys.includes(key))
      issues.push({ path: [...at, key], issue: `A step for ${what} cannot have ${key}` })
  }
  if (step.error_contains !== undefined && expect !== "config_error")
    issues.push({
      path: [...at, "error_contains"],
      issue: "error_contains goes with expect: config_error",
    })
  if (step.missing_outputs !== undefined && expect !== "blocked")
    issues.push({
      path: [...at, "missing_outputs"],
      issue: "missing_outputs goes with expect: blocked",
    })
  if (step.answer !== undefined && rules.keys.includes("answer"))
    if (target.choices.length === 0)
      issues.push({
        path: [...at, "answer"],
        issue: `${what} asks no question, so it takes no answer`,
      })
    else if (!target.choices.includes(step.answer))
      issues.push({
        path: [...at, "answer"],
        issue: `${what} offers ${target.choices.map((key) => `"${key}"`).join(" | ")}, not ${JSON.stringify(step.answer)}`,
      })
    else {
      const external = target.externalChoices.get(step.answer)
      const given = target.choices.filter((key) => !target.externalChoices.has(key))
      if (external !== undefined)
        issues.push({
          path: [...at, "answer"],
          issue: `${what}'s choice ${JSON.stringify(step.answer)} ${external}, so a test never gives it: what it does, a test can't undo. ${given.length === 0 ? "Leave answer out" : `Give ${given.map((key) => `"${key}"`).join(" | ")}, or leave answer out`}`,
        })
    }
  if (step.set_outputs !== undefined && rules.keys.includes("set_outputs")) {
    const declared = target.outputs
    if (declared !== undefined)
      for (const name of Object.keys(step.set_outputs))
        if (!declared.includes(name))
          issues.push({
            path: [...at, "set_outputs", name],
            issue:
              declared.length === 0
                ? `${what} declares no outputs`
                : `${what} declares no output "${name}". It declares ${quoted(declared)}`,
          })
  }
  return issues
}

/**
 * The issues in `file` against the runbook's blocks. A step or assertion
 * that names no block is left to the run, which fails it, as today.
 */
function bindingIssues(file: TestFile, targets: ReadonlyMap<string, Target>): Issue[] {
  const issues: Issue[] = []
  file.tests.forEach((test, t) => {
    // Each block's env_prefix in this test case, from the first step that gives one.
    const prefixes = new Map<string, string>()
    test.steps?.forEach((step, s) => {
      const target = targets.get(step.block)
      if (target === undefined) return
      issues.push(...stepIssues(step, ["tests", t, "steps", s], target))
      if (step.env_prefix === undefined) return
      const first = prefixes.get(step.block)
      if (first === undefined) prefixes.set(step.block, step.env_prefix)
      else if (first !== step.env_prefix)
        issues.push({
          path: ["tests", t, "steps", s, "env_prefix"],
          issue: `<${target.tag}> "${step.block}" has env_prefix ${first} in an earlier step of this test case. A block looks for a login once, as its test case starts, so its steps give it one prefix`,
        })
    })
    for (const key of Object.keys(test.inputs ?? {})) {
      const id = key.slice(0, key.indexOf("."))
      const target = targets.get(id)
      if (target === undefined || !target.takesInputs)
        issues.push({
          path: ["tests", t, "inputs", key],
          issue:
            target === undefined
              ? `No block in the runbook has the id "${id}"`
              : `<${target.tag}> "${id}" has no fields for inputs to answer`,
        })
    }
  })
  return issues
}

/** `TestFile` bound to a runbook's blocks. */
export const boundTestFile = (targets: ReadonlyMap<string, Target>) =>
  TestFile.check(Schema.makeFilter((file: TestFile) => bindingIssues(file, targets)))

// ---------------------------------------------------------------------------
// Reading one
// ---------------------------------------------------------------------------

/** The largest `runbook_test.yml` the CLI reads. */
export const MAX_TEST_FILE_BYTES = 1024 * 1024

/** A test file that cannot be used, with each problem at its line. */
export class TestFileError extends Schema.TaggedError<TestFileError>()("TestFileError", {
  path: Schema.String,
  message: Schema.String,
}) {}

const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1()

/** What Effect says of a key a struct does not have. */
const EXCESS = "Expected no excess property"

/** A decode path as a person reads it: `tests[0].inputs["form.region"]`. */
export function pathText(keys: ReadonlyArray<PropertyKey>): string {
  return keys
    .map((key, i) =>
      typeof key === "number"
        ? `[${key}]`
        : /^[A-Za-z_][\w-]*$/u.test(String(key))
          ? `${i === 0 ? "" : "."}${String(key)}`
          : `[${JSON.stringify(String(key))}]`,
    )
    .join("")
}

/** The value written at `keys` in `root`, when it is a scalar: what a choice's issue names. */
function writtenAt(root: Node | null, keys: ReadonlyArray<PropertyKey>): unknown {
  let node: unknown = root
  for (const key of keys) {
    if (isMap(node))
      node = node.items.find((p) => isScalar(p.key) && String(p.key.value) === String(key))?.value
    else if (isSeq(node) && typeof key === "number") node = node.items[key]
    else return undefined
  }
  return isScalar(node) ? node.value : undefined
}

/**
 * Each issue as `file:line:column: path: message`. Where a value could be
 * one of several shapes, each shape it fails is an issue. A key one shape
 * lacks is not reported when another shape has it and found a problem
 * inside it: `fuzz` is not a key of a map value, but it is the fuzz
 * configuration's.
 */
function located(
  file: string,
  issue: SchemaIssue.Issue,
  root: Node | null,
  lines: LineCounter,
): string[] {
  const issues = formatIssue(issue).issues.map(({ path, message }) => ({
    keys: (path ?? []).map((key) => (typeof key === "object" ? key.key : key)),
    message,
  }))
  const isUnder = (keys: ReadonlyArray<PropertyKey>, prefix: ReadonlyArray<PropertyKey>) =>
    keys.length > prefix.length && prefix.every((key, i) => keys[i] === key)
  return issues
    .filter(
      ({ keys, message }) =>
        message !== EXCESS || !issues.some((other) => isUnder(other.keys, keys)),
    )
    .map(({ keys, message }) => {
      const offset = nodeAt(root, keys)?.range?.[0] ?? 0
      const { line, col } = lines.linePos(offset)
      const where = keys.length === 0 ? "" : `${pathText(keys)}: `
      const key = keys.at(-1)
      // A value that is none of a choice's words is named, as `answer: keep` is.
      const written = writtenAt(root, keys)
      if (message.startsWith('Expected "') && typeof written === "string")
        return `${file}:${line}:${col}: ${where}${message}, not ${JSON.stringify(written)}`
      if (message !== EXCESS || typeof key !== "string")
        return `${file}:${line}:${col}: ${where}${message}`
      if (keys.at(-2) === "inputs")
        return `${file}:${line}:${col}: ${where}an input is written <block id>.<field>, as config.region`
      // A step's answer to a GitClone's folder already there was existing_folder.
      if (key === "existing_folder")
        return `${file}:${line}:${col}: ${where}there is no key existing_folder here: use answer:, as answer: delete or answer: use`
      const suggestion = nearest(key, KNOWN_KEYS)
      return `${file}:${line}:${col}: ${where}there is no key ${key} here.${suggestion === undefined ? "" : ` Did you mean ${suggestion}?`}`
    })
}

/**
 * `text`, a `runbook_test.yml`, decoded against `schema`. Every problem is
 * in the error, each with its line: YAML that does not parse, a key the
 * format does not have, a value of the wrong type, a step its block does
 * not allow.
 */
export function parseTestFile(
  file: string,
  text: string,
  schema: Schema.Codec<TestFile, unknown> = TestFile,
): Effect.Effect<TestFile, TestFileError> {
  const { doc, lines, problems } = parseYaml(text)
  if (problems.length > 0)
    return Effect.fail(
      new TestFileError({
        path: file,
        message: problems
          .map(({ line, column, reason }) => `${file}:${line}:${column}: ${reason}.`)
          .join("\n"),
      }),
    )
  const data = yamlData(doc)
  if (Result.isFailure(data)) {
    const { line, col } = lines.linePos(data.failure.offset)
    return Effect.fail(
      new TestFileError({ path: file, message: `${file}:${line}:${col}: ${data.failure.message}` }),
    )
  }
  return Schema.decodeUnknownEffect(schema)(data.success, {
    onExcessProperty: "error",
    errors: "all",
  }).pipe(
    Effect.mapError(
      ({ issue }) =>
        new TestFileError({
          path: file,
          message: located(file, issue, doc.contents, lines).join("\n"),
        }),
    ),
  )
}

/**
 * Reads and decodes the `runbook_test.yml` at `file`, up to
 * `MAX_TEST_FILE_BYTES`. Its errors name it as `shown`.
 */
export const readTestFile = (
  file: string,
  schema: Schema.Codec<TestFile, unknown> = TestFile,
  shown: string = file,
): Effect.Effect<TestFile, TestFileError, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const { text, truncated } = yield* fs.readFileUpTo(file, MAX_TEST_FILE_BYTES).pipe(
      Effect.mapError(
        (error) =>
          new TestFileError({
            path: shown,
            message:
              error._tag === "FileNotFoundError"
                ? `${shown} does not exist.`
                : `${shown} could not be read: ${String(error.cause)}`,
          }),
      ),
    )
    if (truncated)
      return yield* new TestFileError({
        path: shown,
        message: `${shown} is larger than ${MAX_TEST_FILE_BYTES} bytes.`,
      })
    return yield* parseTestFile(shown, text, schema)
  })
