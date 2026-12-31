/** A flag that configures behaviour has a RUNBOOKS_ variable, and the flag wins over it. */
import type { Effect } from "effect"
import { Config, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { NeverStarted } from "@runbooks/blocks-core/contract"
import { ConfigError, ConfigWarning, MAX_ERRORS } from "@runbooks/core/document/configError"
import { OutputView } from "@runbooks/core/protocol"
import { Assertion, ExpectedStatus } from "./testFile.ts"

export const CLI_NAME = "runbooks"

export type CommandName = "test" | "validate" | "mcp"

export const EXIT = {
  success: 0,
  failure: 1,
  messageTooLarge: 2,
} as const

const FLAG_VARIABLES = {
  verbose: "RUNBOOKS_VERBOSE",
  output: "RUNBOOKS_OUTPUT",
  "max-parallel": "RUNBOOKS_MAX_PARALLEL",
  "fuzz-seed": "RUNBOOKS_FUZZ_SEED",
  app: "RUNBOOKS_APP",
  "user-data-dir": "RUNBOOKS_USER_DATA_DIR",
} as const

type FlagWithVariable = keyof typeof FLAG_VARIABLES

const hasVariable = (flag: string): flag is FlagWithVariable => Object.hasOwn(FLAG_VARIABLES, flag)

export const variableOf = (flag: string): string | undefined =>
  hasVariable(flag) ? FLAG_VARIABLES[flag] : undefined

const withEnv =
  <A>(flag: FlagWithVariable, config: (variable: string) => Config.Config<A>) =>
  (self: Flag.Flag<A>) =>
    self.pipe(Flag.withFallbackConfig(config(FLAG_VARIABLES[flag])))

const paths = Argument.String("paths").pipe(
  Argument.withDescription(
    "Runbook files or folders. End a folder with /... to include every runbook under it.",
  ),
  Argument.atLeast(1),
)

const verbose = Flag.Boolean("verbose").pipe(
  Flag.withAlias("v"),
  Flag.withDescription("Print every step's log, not only a failed one's"),
  withEnv("verbose", Config.Boolean),
  Flag.withDefault(false),
)

export const TestOutputFormat = Schema.Literals(["text", "junit", "json"])
export type TestOutputFormat = typeof TestOutputFormat.Type

const testOutput = Flag.Literals("output", TestOutputFormat.literals).pipe(
  Flag.withDescription("text for people, junit for CI test reports, json for scripts"),
  withEnv("output", (variable) => Config.Literals(TestOutputFormat.literals, variable)),
  Flag.withDefault("text"),
)

export const ValidateOutputFormat = Schema.Literals(["text", "json"])
export type ValidateOutputFormat = typeof ValidateOutputFormat.Type

const validateOutput = Flag.Literals("output", ValidateOutputFormat.literals).pipe(
  Flag.withDescription("text for people, json for scripts"),
  withEnv("output", (variable) =>
    Config.Literals(TestOutputFormat.literals, variable).pipe(
      Config.map((format): ValidateOutputFormat => (format === "junit" ? "text" : format)),
    ),
  ),
  Flag.withDefault("text"),
)

const outputFile = Flag.String("output-file").pipe(
  Flag.withDescription(
    "Write the report to this file instead of stdout. If it cannot be written, the report goes to stdout and the error to stderr.",
  ),
  Flag.optional,
)

const testCase = Flag.String("test").pipe(
  Flag.withDescription("Run only the test case with this name"),
  Flag.optional,
)

const maxParallel = Flag.Int("max-parallel").pipe(
  Flag.withDescription("Runbooks tested at once. Each runbook's tests still run in order."),
  withEnv("max-parallel", Config.Int),
  Flag.filter(
    (n) => n >= 1,
    (n) => `--max-parallel or RUNBOOKS_MAX_PARALLEL must be at least 1, got ${n}`,
  ),
  Flag.withDefault(1),
)

const fuzzSeed = Flag.String("fuzz-seed").pipe(
  Flag.withDescription(
    "Draw fuzz inputs from this seed: the seed a report names draws its values again. Each run draws its own when none is given.",
  ),
  Flag.filter(
    (seed) => seed !== "",
    () => "a seed a report named; leave --fuzz-seed out to draw a new one",
  ),
  withEnv("fuzz-seed", Config.String),
  Flag.optional,
)

export const testConfig = {
  paths,
  verbose,
  test: testCase,
  output: testOutput,
  outputFile,
  maxParallel,
  fuzzSeed,
}

export const validateConfig = { paths, output: validateOutput }

export const mcpConfig = {
  runbooks: Argument.String("runbooks").pipe(
    Argument.withDescription(
      "Runbook files to open and trust for the agent, headless. Not with --app.",
    ),
    Argument.variadic(),
  ),
  app: Flag.Boolean("app").pipe(
    Flag.withDescription(
      "Forward each call to the running app, and so to every session open in it, instead of starting a headless one. The same tools either way.",
    ),
    withEnv("app", Config.Boolean),
    Flag.withDefault(false),
  ),
  userDataDir: Flag.String("user-data-dir").pipe(
    Flag.withDescription(
      "With --app: the app's user data folder, when the app was started with --user-data-dir",
    ),
    withEnv("user-data-dir", Config.String),
    Flag.optional,
  ),
}

type Args<C extends Command.Command.Config> = Command.Command.Config.Infer<C>
export type TestArgs = Args<typeof testConfig>
export type ValidateArgs = Args<typeof validateConfig>
export type McpArgs = Args<typeof mcpConfig>

export interface Handlers<E, R> {
  readonly test: (args: TestArgs) => Effect.Effect<void, E, R>
  readonly validate: (args: ValidateArgs) => Effect.Effect<void, E, R>
  readonly mcp: (args: McpArgs) => Effect.Effect<void, E, R>
}

export const makeCli = <E, R>(handlers: Handlers<E, R>) =>
  Command.make(CLI_NAME).pipe(
    Command.withDescription("Gruntwork Runbooks"),
    Command.withSubcommands([
      Command.make("test", testConfig, handlers.test).pipe(
        Command.withDescription("Run each runbook's runbook_test.yml"),
      ),
      Command.make("validate", validateConfig, handlers.validate).pipe(
        Command.withDescription(
          "Print a runbook's configuration errors with their lines. Runs nothing.",
        ),
      ),
      Command.make("mcp", mcpConfig, handlers.mcp).pipe(
        Command.withDescription("Serve Model Context Protocol tools over stdio"),
      ),
    ]),
  )

export const CliFailure = Schema.Union([
  Schema.TaggedStruct("NoRunbooks", { patterns: Schema.Array(Schema.String) }),
  Schema.TaggedStruct("NoTestFiles", { runbooks: Schema.NonEmptyArray(Schema.String) }),
  Schema.TaggedStruct("PathNotFound", { path: Schema.String }),
  Schema.TaggedStruct("NotARunbook", { path: Schema.String }),
  Schema.TaggedStruct("Unreadable", { path: Schema.String, message: Schema.String }),
  Schema.TaggedStruct("TooManyFiles", { path: Schema.String, limit: Schema.Int }),
  Schema.TaggedStruct("TestCaseNotFound", { name: Schema.String, runbooks: Schema.Int }),
  Schema.TaggedStruct("BadFlag", { flag: Schema.String, message: Schema.String }),
  Schema.TaggedStruct("Cancelled", {}),
  Schema.TaggedStruct("NoTempFolder", { message: Schema.String }),
])
export type CliFailure = typeof CliFailure.Type

export { ExpectedStatus }

export const StepActual = Schema.Literals([
  ...ExpectedStatus.literals,
  "shown",
  "idle",
  "running",
  "cancelled",
  "timeout",
  "missing",
])
export type StepActual = typeof StepActual.Type

const AssertionType = Schema.Literals(Assertion.members.map((member) => member.fields.type.literal))
export type AssertionType = typeof AssertionType.Type

const Millis = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const AssertionReport = Schema.Struct({
  type: AssertionType,
  passed: Schema.Boolean,
  message: Schema.optionalKey(Schema.String),
})

export const StepReport = Schema.Struct({
  block: Schema.String,
  expected: ExpectedStatus,
  /** What the block did. A later version may write a value `StepActual` lacks, so decoding takes any string. */
  actual: Schema.Union([StepActual, Schema.String]),
  passed: Schema.Boolean,
  exitCode: Schema.optionalKey(Schema.Int),
  neverStarted: Schema.optionalKey(NeverStarted),
  durationMillis: Millis,
  message: Schema.optionalKey(Schema.String),
  outputs: Schema.Record(Schema.String, OutputView),
  log: Schema.optionalKey(Schema.String),
  assertions: Schema.Array(AssertionReport),
})
export type StepReport = typeof StepReport.Type

export const TestCaseReport = Schema.Struct({
  name: Schema.String,
  outcome: Schema.Literals(["passed", "failed", "skipped"]),
  durationMillis: Millis,
  message: Schema.optionalKey(Schema.String),
  steps: Schema.Array(StepReport),
  assertions: Schema.Array(AssertionReport),
})
export type TestCaseReport = typeof TestCaseReport.Type

/** One more counts the parser's unlisted errors, and one the engine's. */
const ReportedErrors = Schema.Array(ConfigError).check(Schema.isMaxLength(MAX_ERRORS + 2))

export const RunbookTestReport = Schema.Struct({
  path: Schema.String,
  durationMillis: Millis,
  errors: ReportedErrors,
  warnings: Schema.Array(ConfigWarning),
  tests: Schema.Array(TestCaseReport),
})
export type RunbookTestReport = typeof RunbookTestReport.Type

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const TestReport = Schema.Struct({
  version: Schema.Literal(1),
  outcome: Schema.Literals(["passed", "failed"]),
  runbooks: Schema.Array(RunbookTestReport),
  summary: Schema.Struct({
    runbooks: Count,
    passed: Count,
    failed: Count,
    skipped: Count,
    warnings: Count,
  }),
  fuzzSeed: Schema.optionalKey(Schema.String),
  failure: Schema.optionalKey(CliFailure),
})
export type TestReport = typeof TestReport.Type

export const ValidateReport = Schema.Struct({
  version: Schema.Literal(1),
  outcome: Schema.Literals(["valid", "invalid"]),
  runbooks: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      errorCount: Count,
      warningCount: Count,
      errors: ReportedErrors,
      warnings: Schema.Array(ConfigWarning),
    }),
  ),
  failure: Schema.optionalKey(CliFailure),
})
export type ValidateReport = typeof ValidateReport.Type
