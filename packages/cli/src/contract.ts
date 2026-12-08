/**
 * The `runbooks` command line, as scripts and CI call it: its commands,
 * flags, environment variables, machine output and exit codes. The commands
 * are built here by `makeCli`; the CLI passes its handlers, so the parser,
 * `--help` and this contract cannot drift apart.
 *
 * - Data goes to stdout, everything else to stderr.
 * - `--output json` is the machine format. A failed command still writes its
 *   report, with the failure in it.
 * - A flag that configures behaviour has a `RUNBOOKS_` variable. A flag wins
 *   over its variable, which wins over the default.
 * - Nothing prompts.
 */
import type { Effect } from "effect"
import { Config, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { ConfigError, ConfigWarning } from "@runbooks/core/document/configError"
import { OutputView } from "@runbooks/core/protocol"

/**
 * The CLI is `runbooks`. `runbooks-test`, the name of 0.34.0's compiled
 * test runner, is meant to stay as an alias, so a script that calls it by
 * that name keeps running. Nothing reads this list yet: no build makes or
 * installs the alias.
 */
export const CLI_NAME = "runbooks"
export const CLI_ALIASES = ["runbooks-test"] as const

/**
 * Documented. A script may rely on them.
 *
 * A second Ctrl-C or SIGTERM during `runbooks test`'s stop ends it at once,
 * and kills the processes its scripts started. It exits with the code below
 * if the report was written; if not, with 128 plus the signal's number (130
 * for Ctrl-C, 143 for SIGTERM) and no report.
 */
export const EXIT = {
  /** Every test passed; every runbook is valid; the app opened; the MCP client closed stdin. */
  success: 0,
  /**
   * A test failed or a runbook is invalid; a `runbook_test.yml` that could
   * not be loaded is a failed test, `config`, whose message says why. Or no
   * runbook matched, `--test` named no test case, or a flag was wrong:
   * `--output json` says which, in `failure`. For `runbooks mcp`, a runbook
   * it was given did not open, or runbooks were given with `--app`.
   */
  failure: 1,
  /**
   * `runbooks mcp` closed the connection on a message over 4 MiB
   * (`MCP_LIMITS.maxRequestBytes`), which it refuses, and served no more.
   * The cap is on what it holds unread at once, a message not yet ended
   * and the chunk read after it, so it is approximate at the edge.
   */
  messageTooLarge: 2,
} as const

// ---------------------------------------------------------------------------
// Flags and arguments
// ---------------------------------------------------------------------------

/** The variable each flag falls back to, by the flag's name. A flag that sets no behavior has none. */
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

/** The variable the flag `--flag` falls back to, if it has one. */
export const variableOf = (flag: string): string | undefined =>
  hasVariable(flag) ? FLAG_VARIABLES[flag] : undefined

/** The flag `--flag` falls back to its variable, which `config` reads. */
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

/**
 * `RUNBOOKS_OUTPUT` is one variable for both commands, so a CI that sets
 * `junit` for `runbooks test` runs `runbooks validate` too: `validate`
 * writes no JUnit, and reads `junit` as `text`. A value neither command
 * writes is refused; `--output junit` is refused too, as it names a format
 * this command does not write.
 */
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
  // After the variable, so it is held to the bound too: below 1, the
  // runbooks would be tested one at a time, whatever it said.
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
  // Empty, it names no seed: most likely a shell variable meant to replay a
  // run was empty. An empty RUNBOOKS_FUZZ_SEED reads as unset.
  Flag.filter(
    (seed) => seed !== "",
    // After the parser's "Missing value for flag --fuzz-seed. Expected: ".
    () => "a seed a report named; leave --fuzz-seed out to draw a new one",
  ),
  withEnv("fuzz-seed", Config.String),
  Flag.optional,
)

const source = Argument.String("source").pipe(
  Argument.withDescription(
    "A runbook file or folder, or a git URL such as github.com/org/repo//path",
  ),
  Argument.optional,
)

/** What `open` and the bare `runbooks <source>` take. */
export const openConfig = {
  source,
  runbook: Flag.String("runbook").pipe(
    Flag.withDescription("The runbook to open, as a flag. Same as the positional source."),
    Flag.optional,
  ),
  watch: Flag.Boolean("watch").pipe(
    Flag.withDescription("Reload the runbook each time it is saved"),
    Flag.withDefault(false),
  ),
  disableLiveFileReload: Flag.Boolean("disable-live-file-reload").pipe(
    Flag.withDescription("With --watch, reload the runbook but not the scripts it names"),
    Flag.withDefault(false),
  ),
  /** Accepted so existing launch commands keep working. Runbooks sends no usage data. */
  noTelemetry: Flag.Boolean("no-telemetry").pipe(
    Flag.withDescription("No effect: Runbooks sends no usage data"),
    Flag.withDefault(false),
  ),
  /** The old Go CLI's flags. Accepted, warned about on stderr, ignored. */
  workingDir: Flag.String("working-dir").pipe(Flag.withHidden, Flag.optional),
  outputPath: Flag.String("output-path").pipe(Flag.withHidden, Flag.optional),
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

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

/**
 * `runbooks mcp` serves the MCP tools on stdio until stdin closes, then
 * exits 0; a message over 4 MiB closes the connection, and it exits
 * `EXIT.messageTooLarge`. Headless, it opens and trusts each runbook it is
 * given, as the person who started it, before it serves anything: one that
 * does not open is a failure, on stderr, and nothing is served. With
 * `--app`, it serves the same tools, each call forwarded to the app;
 * runbooks are refused there, as the app opens its own.
 */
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
export type OpenArgs = Args<typeof openConfig>
export type TestArgs = Args<typeof testConfig>
export type ValidateArgs = Args<typeof validateConfig>
export type McpArgs = Args<typeof mcpConfig>

/** What the CLI does for each command. The contract fixes what each one is given. */
export interface Handlers<E, R> {
  readonly open: (args: OpenArgs) => Effect.Effect<void, E, R>
  readonly test: (args: TestArgs) => Effect.Effect<void, E, R>
  readonly validate: (args: ValidateArgs) => Effect.Effect<void, E, R>
  readonly mcp: (args: McpArgs) => Effect.Effect<void, E, R>
}

/** The `runbooks` command. A bare `runbooks <source>` opens it, as `runbooks open <source>` does. */
export const makeCli = <E, R>(handlers: Handlers<E, R>) =>
  Command.make(CLI_NAME, openConfig, handlers.open).pipe(
    Command.withDescription("Gruntwork Runbooks"),
    Command.withSubcommands([
      Command.make("open", openConfig, handlers.open).pipe(
        Command.withDescription("Open a runbook in the Runbooks app"),
      ),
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

// ---------------------------------------------------------------------------
// Machine output: --output json
// ---------------------------------------------------------------------------

/** Why a command could not do what it was asked, beyond a test failing. A closed set. */
export const CliFailure = Schema.Union([
  Schema.TaggedStruct("NoRunbooks", { patterns: Schema.Array(Schema.String) }),
  Schema.TaggedStruct("PathNotFound", { path: Schema.String }),
  /** A runbook that exists but could not be read. */
  Schema.TaggedStruct("Unreadable", { path: Schema.String, message: Schema.String }),
  /** A folder given with `/...` holds more files and folders than the CLI looks through. */
  Schema.TaggedStruct("TooManyFiles", { path: Schema.String, limit: Schema.Int }),
  Schema.TaggedStruct("TestCaseNotFound", { name: Schema.String, runbooks: Schema.Int }),
  Schema.TaggedStruct("BadFlag", { flag: Schema.String, message: Schema.String }),
  /** Ctrl-C or SIGTERM stopped `runbooks test`: the block running then was cancelled, and nothing after it ran. */
  Schema.TaggedStruct("Cancelled", {}),
])
export type CliFailure = typeof CliFailure.Type

/** What a step expects of its block: `expect:` in `runbook_test.yml`. */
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

const Millis = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const AssertionReport = Schema.Struct({
  /** `file_exists`, `output_equals`, ... as written in `runbook_test.yml`. */
  type: Schema.String,
  passed: Schema.Boolean,
  message: Schema.optionalKey(Schema.String),
})

export const StepReport = Schema.Struct({
  block: Schema.String,
  expected: ExpectedStatus,
  /** What the block did: success, fail, warn, blocked, ready, skip, hidden, config_error. */
  actual: Schema.String,
  passed: Schema.Boolean,
  exitCode: Schema.optionalKey(Schema.Int),
  durationMillis: Millis,
  message: Schema.optionalKey(Schema.String),
  /** Sensitive outputs are `Hidden`. */
  outputs: Schema.Record(Schema.String, OutputView),
  /** The step's log, when it failed or with --verbose. */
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

export const RunbookTestReport = Schema.Struct({
  path: Schema.String,
  durationMillis: Millis,
  /**
   * Its configuration errors as the session's document lists them, the
   * engine's among the parser's, or the parser's alone if no test opened a
   * session: at most `MAX_ERRORS`, then one that counts the parser's rest
   * and one the engine's, each only if some are left out. A runbook that does not open, for an error that refuses it,
   * fails every test before any block runs. An error in one block stops
   * only that block, and fails each test with no `config_error` step for it.
   */
  errors: Schema.Array(ConfigError),
  warnings: Schema.Array(ConfigWarning),
  /**
   * Its test cases, as `runbook_test.yml` names them. A test file that can't
   * be loaded gives one failed test, `config`, whose message names the file,
   * line and column; the other runbooks are still tested.
   */
  tests: Schema.Array(TestCaseReport),
})
export type RunbookTestReport = typeof RunbookTestReport.Type

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** `runbooks test --output json`. */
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
  /**
   * The seed the fuzz inputs were drawn from, when a test case chosen has
   * one: `--fuzz-seed` with it draws the same values again.
   */
  fuzzSeed: Schema.optionalKey(Schema.String),
  failure: Schema.optionalKey(CliFailure),
})
export type TestReport = typeof TestReport.Type

/** `runbooks validate --output json`. */
export const ValidateReport = Schema.Struct({
  version: Schema.Literal(1),
  outcome: Schema.Literals(["valid", "invalid"]),
  runbooks: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      errors: Schema.Array(ConfigError),
      warnings: Schema.Array(ConfigWarning),
    }),
  ),
  failure: Schema.optionalKey(CliFailure),
})
export type ValidateReport = typeof ValidateReport.Type
