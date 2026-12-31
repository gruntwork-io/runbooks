import { Effect, Option, Predicate, Result, Schema, SchemaGetter, SchemaIssue } from "effect"
import { nodeAt, parseYaml, yamlData } from "@runbooks/core/document/yamlData"
import { isMap, isScalar, isSeq, type LineCounter, type Node } from "yaml"
import { BlockId, ifClass, isIdWord, type MachineEffect } from "@runbooks/blocks-core/contract"
import { FieldValue } from "@runbooks/blocks-core/form"
import { EnvPrefix } from "@runbooks/blocks-core/given"
import { type AnyBlock, effectsOf, outputDeclsOf } from "@runbooks/blocks-core/registry"
import type { RunbookDocument } from "@runbooks/core/document/document"
import { nearest } from "@runbooks/core/document/nearest"
import { errorMessage } from "@runbooks/core/errors/message"
import { FileSystem } from "@runbooks/core/services/FileSystem"

export const ExpectedStatus = Schema.Literals([
  "success",
  "fail",
  "warn",
  "blocked",
  "ready",
  "skip",
  "hidden",
  "config_error",
])
export type ExpectedStatus = typeof ExpectedStatus.Type

export const StepKind = Schema.Literals(["display", "form", "task", "credential", "external"])
export type StepKind = typeof StepKind.Type

export function externalBecause(effects: ReadonlyArray<MachineEffect>): string | undefined {
  return effects.includes("push") ? "declares push" : undefined
}

export const kindOf = (block: AnyBlock): StepKind =>
  externalBecause(effectsOf(block)) === undefined ? block.class : "external"

type StepKey =
  | "env_prefix"
  | "missing_outputs"
  | "error_contains"
  | "assertions"
  | "set_outputs"
  | "answer"
  | "exit_code"

interface KindRules {
  readonly expects: ReadonlyArray<ExpectedStatus>
  readonly keys: ReadonlyArray<StepKey>
}

export const KIND_RULES: { readonly [K in StepKind]: KindRules } = {
  display: { expects: ["success", "skip", "hidden", "config_error"], keys: ["error_contains"] },
  form: {
    expects: ["success", "fail", "skip", "config_error"],
    keys: ["error_contains", "assertions", "set_outputs"],
  },
  task: {
    expects: ["success", "fail", "warn", "blocked", "skip", "hidden", "config_error"],
    keys: ["error_contains", "missing_outputs", "assertions", "answer", "exit_code"],
  },
  credential: {
    expects: ["success", "fail", "blocked", "skip", "config_error"],
    keys: ["env_prefix", "error_contains", "missing_outputs", "assertions"],
  },
  external: { expects: ["skip", "blocked", "ready"], keys: [] },
}

export const DEFAULT_EXPECT: ExpectedStatus = "success"

const Text = Schema.NonEmptyString
const BlockName = Schema.String.check(isIdWord)
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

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

const UNIT_MILLIS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 } as const

const Duration = Schema.String.check(
  Schema.isPattern(new RegExp(`^\\d+(${Object.keys(UNIT_MILLIS).join("|")})$`, "u")),
)

export const millisOfDuration = (duration: string): number =>
  Number.parseInt(duration, 10) *
  UNIT_MILLIS[duration.replace(/^\d+/u, "") as keyof typeof UNIT_MILLIS]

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

const mayBeEmpty = <S extends Schema.Top>(schema: S) => Schema.optionalKey(Schema.NullOr(schema))

export const FUZZ_LIMITS = {
  length: 1024,
  wordCount: 1024,
  count: 100,
} as const

const SizeUpTo = (most: number, of: string) =>
  Count.check(Schema.isLessThanOrEqualTo(most, { message: `at most ${most}, the most ${of}` }))
const Length = SizeUpTo(FUZZ_LIMITS.length, "characters a fuzz string, list item or map value has")
const WordCount = SizeUpTo(FUZZ_LIMITS.wordCount, "words a fuzz words value has")
const ItemCount = SizeUpTo(FUZZ_LIMITS.count, "items or entries a fuzz list or map has")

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

const LiteralValue = LiteralShape.pipe(Schema.decodeTo(FieldValue))

export const FuzzInput = Schema.Struct({ fuzz: FuzzConfig })
export const isFuzzInput = Schema.is(FuzzInput)

export const InputValue = Schema.Union([FuzzInput, Schema.Null, LiteralValue])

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
  env_prefix: EnvPrefix,
  missing_outputs: Schema.Array(Text),
  error_contains: Text,
  assertions: Schema.Array(Assertion),
  set_outputs: Schema.Record(Text, Schema.String),
  answer: Schema.String,
  exit_code: Count,
} satisfies { readonly [K in StepKey]: Schema.Top }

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
  block: BlockName,
  expect: Schema.optionalKey(Schema.Literals(allowedExpects)),
  ...optionalFields,
})
export type Step = typeof Step.Type

export const Cleanup = Schema.Union([
  Schema.Struct({ command: Text }),
  Schema.Struct({ path: Text }),
])

export const TEST_DIR_TOKEN = "${RUNBOOKS_TEST_DIR}"

const ENV_VALUE_PART = /\$\$\{|\$\{[^}]*\}?|[^$]+|\$/gu

const unknownTokens = (value: string): ReadonlyArray<string> =>
  Array.from(value.matchAll(ENV_VALUE_PART), ([part]) => part).filter(
    (part) => part.startsWith("${") && part !== TEST_DIR_TOKEN,
  )

const EnvValue = Schema.String.check(
  Schema.makeFilter((value: string) => {
    const unknown = unknownTokens(value)
    return unknown.length === 0
      ? undefined
      : `${unknown.join(", ")} can't be used: an env value expands only ${TEST_DIR_TOKEN}, the folder runbook_test.yml is in. Write $\${ for a literal \${.`
  }),
)

export const expandEnvValue = (value: string, folder: string): string =>
  value.replace(ENV_VALUE_PART, (part) =>
    part === "$${" ? "${" : part === TEST_DIR_TOKEN ? folder : part,
  )

export const TestCase = Schema.Struct({
  name: Text,
  description: Schema.optionalKey(Schema.String),
  env: mayBeEmpty(Schema.Record(Schema.String, EnvValue)),
  inputs: mayBeEmpty(Schema.Record(InputKey, InputValue)),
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

export interface Target {
  readonly tag: string
  readonly kind: StepKind
  readonly external?: string
  readonly outputs: ReadonlyArray<string> | undefined
  readonly outputFields: ReadonlyMap<string, string>
  readonly takesInputs: boolean
  readonly choices: ReadonlyArray<string>
  readonly externalChoices: ReadonlyMap<string, string>
}

export const decodeBlockId = Schema.decodeUnknownOption(BlockId)

export const targetNamed = (
  targets: ReadonlyMap<BlockId, Target>,
  written: string,
): Target | undefined => {
  const id = decodeBlockId(written)
  return Option.isNone(id) ? undefined : targets.get(id.value)
}

export function targetsOf(document: RunbookDocument): Map<BlockId, Target> {
  const targets = new Map<BlockId, Target>()
  const seen = new Set<BlockId>()
  for (const node of document.blocks) {
    if (node.id === undefined || seen.has(node.id)) continue
    seen.add(node.id)
    const { block } = node
    const outputs =
      node._tag === "Misconfigured" ? undefined : Object.keys(outputDeclsOf(node.block, node.props))
    const external = externalBecause(effectsOf(block))
    const form = node._tag === "Configured" ? ifClass(node, "form") : undefined
    const outputFields = Object.entries(form?.block.outputs(form.props) ?? {}).map(
      ([key, { field }]) => [key, field] as const,
    )
    const target: Target = {
      tag: node.tag,
      kind: kindOf(block),
      ...(external === undefined ? {} : { external }),
      outputs,
      outputFields: new Map(outputFields),
      ...asksOf(block),
    }
    targets.set(node.id, target)
  }
  return targets
}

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

function exitCodeIssue(code: number, expect: ExpectedStatus): string | undefined {
  if (expect !== "fail") return "exit_code goes with expect: fail"
  if (code === 0)
    return "a script that exits with 0 succeeds: write expect: success, with no exit_code"
  if (code === 2) return "a script that exits with 2 warns: write expect: warn, with no exit_code"
  return undefined
}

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
  if (step.exit_code !== undefined && rules.keys.includes("exit_code")) {
    const issue = exitCodeIssue(step.exit_code, expect)
    if (issue !== undefined) issues.push({ path: [...at, "exit_code"], issue })
  }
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

function bindingIssues(file: TestFile, targets: ReadonlyMap<BlockId, Target>): Issue[] {
  const issues: Issue[] = []
  file.tests.forEach((test, t) => {
    const prefixes = new Map<BlockId, string>()
    test.steps?.forEach((step, s) => {
      const id = Option.getOrUndefined(decodeBlockId(step.block))
      const target = id === undefined ? undefined : targets.get(id)
      if (id === undefined || target === undefined) return
      issues.push(...stepIssues(step, ["tests", t, "steps", s], target))
      if (step.env_prefix === undefined) return
      const first = prefixes.get(id)
      if (first === undefined) prefixes.set(id, step.env_prefix)
      else if (first !== step.env_prefix)
        issues.push({
          path: ["tests", t, "steps", s, "env_prefix"],
          issue: `<${target.tag}> "${step.block}" has env_prefix ${first} in an earlier step of this test case. A block looks for a login once, as its test case starts, so its steps give it one prefix`,
        })
    })
    for (const key of Object.keys(test.inputs ?? {})) {
      const id = key.slice(0, key.indexOf("."))
      const target = targetNamed(targets, id)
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

export const boundTestFile = (targets: ReadonlyMap<BlockId, Target>) =>
  TestFile.check(Schema.makeFilter((file: TestFile) => bindingIssues(file, targets)))

export const MAX_TEST_FILE_BYTES = 1024 * 1024

export class TestFileError extends Schema.TaggedError<TestFileError>()("TestFileError", {
  path: Schema.String,
  message: Schema.String,
}) {}

const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1()

const EXCESS = "Expected no excess property"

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

function located(
  file: string,
  issue: SchemaIssue.Issue,
  root: Node | null,
  lines: LineCounter,
): string[] {
  const issues = formatIssue(issue).issues.map(({ path, message }) => ({
    keys: (path ?? []).map((key) => (Predicate.hasProperty(key, "key") ? key.key : key)),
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
      const written = writtenAt(root, keys)
      if (message.startsWith('Expected "') && typeof written === "string")
        return `${file}:${line}:${col}: ${where}${message}, not ${JSON.stringify(written)}`
      if (message !== EXCESS || typeof key !== "string")
        return `${file}:${line}:${col}: ${where}${message}`
      if (keys.at(-2) === "inputs")
        return `${file}:${line}:${col}: ${where}an input is written <block id>.<field>, as config.region`
      if (key === "existing_folder")
        return `${file}:${line}:${col}: ${where}there is no key existing_folder here: use answer:, as answer: delete or answer: use`
      const suggestion = nearest(key, KNOWN_KEYS)
      return `${file}:${line}:${col}: ${where}there is no key ${key} here.${suggestion === undefined ? "" : ` Did you mean ${suggestion}?`}`
    })
}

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
