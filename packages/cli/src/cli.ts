/**
 * The `runbooks` command line: the contract's commands (`makeCli`) with
 * their handlers, run over an argument list, ending in an exit code from
 * `EXIT`. The entry point reads the process and passes it in, so a test runs
 * the whole command line in process.
 *
 * - Help a person asks for goes to stdout; help and errors for a command
 *   line that is refused go to stderr, so stdout holds only a report.
 * - With `--output json`, a refused command line still writes its report,
 *   with the failure `BadFlag`.
 * - Logs go to stderr.
 */
import {
  ConfigProvider,
  Console,
  Data,
  Deferred,
  Effect,
  Layer,
  Logger,
  Schema,
  type Scope,
} from "effect"
import {
  CliConfig,
  CliError,
  CliOutput,
  Command,
  GlobalFlag,
  TerminalCapabilities,
} from "effect/cli"
import type { Registry, ServicesOf } from "@runbooks/blocks-core/registry"
import type { CredentialProviders } from "@runbooks/core/credential/provider"
import type { BoilerplateRenderer } from "@runbooks/core/services/BoilerplateRenderer"
import type { GitClient } from "@runbooks/core/services/GitClient"
import type { FileSystem } from "@runbooks/core/services/FileSystem"
import type { StdioStreams } from "@runbooks/platform-node/mcp/stdio"
import { markedOneLine } from "@runbooks/core/document/invisible"
import type { AtOnce } from "./atOnce.ts"
import { describeFailure } from "./cliFailure.ts"
import {
  type CliFailure,
  type CommandName,
  EXIT,
  makeCli,
  TestReport,
  ValidateReport,
  variableOf,
} from "./contract.ts"
import { mcp, type McpEnd } from "./mcp.ts"
import { test } from "./testCommand.ts"
import { validate } from "./validate.ts"

export interface CliOptions<R extends Registry = Registry> {
  readonly registry: R
  /** This build's version: `--version`, and what a runbook's `runbooks:` requirement is checked against. */
  readonly appVersion: string
  /** Where relative paths resolve. */
  readonly cwd: string
  /** The process's environment. The `RUNBOOKS_` variables are read from it. */
  readonly env: Readonly<Record<string, string>>
  /**
   * Completes on the first Ctrl-C or SIGTERM. `runbooks test` then cancels
   * what is running and ends with its report; `runbooks validate` checks no
   * more runbooks and ends with its report; `runbooks mcp` stops serving
   * and stops what runs. The entry point stops the process at once on the
   * next one.
   */
  readonly interrupted: Effect.Effect<void>
  /** What the entry point needs of the command that runs, to stop the process at once. */
  readonly atOnce?: AtOnce
  /**
   * What each command signs its credential blocks in with. GitAuth's `git`
   * provider is served in process: `runbooks test` takes a token at face
   * value, opens no browser and asks no host, as today's test runner;
   * `runbooks mcp` signs in as the app does. The others are the plugins,
   * or the fakes behind `fakeCredentialsOn` (`credentialProviders.ts`).
   */
  readonly credentialProviders: {
    readonly test: Layer.Layer<CredentialProviders, never, FileSystem>
    readonly mcp: Layer.Layer<CredentialProviders, never, FileSystem>
  }
  /** The process's stdin and stdout: `runbooks mcp` serves the agent on them. */
  readonly stdio: StdioStreams
}

export type ExitCode = (typeof EXIT)[keyof typeof EXIT]

/** The command ran, wrote its report, and the report says it failed. */
class CommandFailed extends Data.TaggedError("CommandFailed")<{}> {}

const failUnless = (passed: boolean) => (passed ? Effect.void : Effect.fail(new CommandFailed()))

/** `runbooks mcp` closed its connection on a message over 4 MiB. */
class McpMessageTooLarge extends Data.TaggedError("McpMessageTooLarge")<{}> {}

/** How `runbooks mcp` ended, as the failure that gives its exit code. */
const mcpEnded = (end: McpEnd): Effect.Effect<void, CommandFailed | McpMessageTooLarge> => {
  switch (end) {
    case "served":
      return Effect.void
    case "failed":
      return Effect.fail(new CommandFailed())
    case "messageTooLarge":
      return Effect.fail(new McpMessageTooLarge())
  }
}

/** The arguments before `--`, where the parser reads flags. */
const flagsIn = (argv: ReadonlyArray<string>): ReadonlyArray<string> => {
  const end = argv.indexOf("--")
  return end === -1 ? argv : argv.slice(0, end)
}

/** What effect writes of a schema's refusal, as its `expected`: `SchemaError(<what it expected> at ["VARIABLE"])`. */
const SCHEMA_REFUSAL = /^SchemaError\(([\s\S]*?)\s+at \[[^\]]*\]\)$/u

/**
 * A refused variable, said of the variable. effect reads a flag's variable
 * only when the flag is not on the command line, and when the variable's
 * value is refused it words that as `Invalid value for flag --output:
 * "config"`, with "config" for the value and "flag" for what it is, and not
 * the value. `undefined` for any other refusal.
 */
function ofVariable(
  error: CliError.CliError,
  argv: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
): { readonly variable: string; readonly refusal: CliError.CliError } | undefined {
  if (error._tag !== "InvalidValue" || error.kind !== "flag" || error.value !== "config")
    return undefined
  const variable = variableOf(error.option)
  const value = variable === undefined ? undefined : env[variable]
  const given = flagsIn(argv).some(
    (arg) => arg === `--${error.option}` || arg.startsWith(`--${error.option}=`),
  )
  if (variable === undefined || value === undefined || given) return undefined
  const expected = SCHEMA_REFUSAL.exec(error.expected)?.[1] ?? error.expected
  const wanted = expected.startsWith("Expected") ? expected : `Expected: ${expected}`
  return {
    variable,
    refusal: new CliError.ValidationError({
      message: `Invalid value for ${variable}: "${markedOneLine(value)}". ${wanted}`,
    }),
  }
}

/** Help a person asked for on stdout, anything else the parser presents on stderr. */
const presenterFor = (
  argv: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
): CliOutput.Presenter => ({
  present: (event) =>
    Effect.gen(function* () {
      if (event._tag === "Version" || (event._tag === "Help" && event.reason === "Requested"))
        return yield* CliOutput.defaultPresenter.present(event)
      const { canColor } = yield* TerminalCapabilities.TerminalCapabilities
      const formatter = CliOutput.defaultFormatter({ colors: canColor })
      yield* Console.error(formatter.formatHelpDoc(event.helpDoc))
      if (event._tag === "InvalidInvocation")
        yield* Console.error(
          formatter.formatErrors(
            event.errors.map((error) => ofVariable(error, argv, env)?.refusal ?? error),
          ),
        )
    }),
})

/**
 * The machine-format command a refused command line asked for: the command
 * the parser read, when it is `test` or `validate`, and `json` from
 * `--output` or `RUNBOOKS_OUTPUT`. The parser gives no flag's value on a line
 * it refused, so `--output` is read from the arguments before `--`, where the
 * parser reads flags.
 */
function jsonCommand(
  commandPath: ReadonlyArray<string>,
  argv: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
): "test" | "validate" | undefined {
  const command = commandPath[1]
  if (command !== "test" && command !== "validate") return undefined
  const flags = flagsIn(argv)
  let output = env.RUNBOOKS_OUTPUT
  flags.forEach((arg, i) => {
    if (arg === "--output") output = flags[i + 1]
    else if (arg.startsWith("--output=")) output = arg.slice("--output=".length)
  })
  return output === "json" ? command : undefined
}

/** The flag or argument a parse error is about, as the command line writes it. */
export function refusedName(error: CliError.CliError): string {
  switch (error._tag) {
    case "UnrecognizedOption":
      return error.option
    case "MissingOption":
    case "DuplicateOption":
      return `--${error.option}`
    case "InvalidValue":
      return error.kind === "flag" ? `--${error.option}` : `<${error.option}>`
    case "MissingArgument":
      return `<${error.argument}>`
    case "UnexpectedArgument":
      return error.arguments.join(" ")
    case "UnknownSubcommand":
      return error.subcommand
    case "ValidationError":
    case "ShowHelp":
    case "UserError":
      return ""
  }
}

function badFlag(
  errors: ReadonlyArray<CliError.CliError>,
  argv: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
): CliFailure {
  const first = errors[0]
  const variable = first === undefined ? undefined : ofVariable(first, argv, env)
  return {
    _tag: "BadFlag",
    flag: variable?.variable ?? (first === undefined ? "" : refusedName(first)),
    message: (variable?.refusal ?? first)?.message ?? "The command line was refused.",
  }
}

const refusedReport = (command: "test" | "validate", failure: CliFailure): unknown =>
  command === "validate"
    ? Schema.encodeSync(ValidateReport)({ version: 1, outcome: "invalid", runbooks: [], failure })
    : Schema.encodeSync(TestReport)({
        version: 1,
        outcome: "failed",
        runbooks: [],
        summary: { runbooks: 0, passed: 0, failed: 0, skipped: 0, warnings: 0 },
        failure,
      })

/**
 * effect/cli's built-in flags, less `--wizard`: it builds a command by reading
 * the keyboard, which the CLI never reads, so it is a flag the CLI does not
 * have until it is built.
 */
const BUILT_IN_FLAGS = GlobalFlag.BuiltIns.filter((flag) => flag !== GlobalFlag.Wizard)

/**
 * What the first Ctrl-C or SIGTERM completes, after saying on stderr that
 * the command is `stopping`, as a clause. It lasts as long as the scope.
 */
const stopOnInterrupt = <R extends Registry>(options: CliOptions<R>, stopping: string) =>
  Effect.gen(function* () {
    const stop = yield* Deferred.make<void>()
    yield* options.interrupted.pipe(
      Effect.andThen(Console.error(`Stopping: ${stopping}. Press Ctrl-C again to stop at once.`)),
      Effect.andThen(Deferred.succeed(stop, undefined)),
      Effect.forkScoped,
    )
    return stop
  })

/** Tells the entry point which command runs, for what it says if a second Ctrl-C or SIGTERM stops the process at once. */
const running = (atOnce: AtOnce | undefined, command: CommandName) =>
  Effect.sync(() => {
    if (atOnce !== undefined) atOnce.command = command
  })

/** `runbooks test`, stopped by the first Ctrl-C or SIGTERM. */
const testUntilInterrupted = <R extends Registry>(
  args: Parameters<typeof test>[0],
  options: CliOptions<R>,
) =>
  Effect.gen(function* () {
    yield* running(options.atOnce, "test")
    const stop = yield* stopOnInterrupt(options, "cancelling the running blocks")
    return yield* test(args, {
      ...options,
      credentialProviders: options.credentialProviders.test,
      stop,
    })
  }).pipe(Effect.scoped)

/** `runbooks validate`, stopped by the first Ctrl-C or SIGTERM. */
const validateUntilInterrupted = <R extends Registry>(
  args: Parameters<typeof validate>[0],
  options: CliOptions<R>,
) =>
  Effect.gen(function* () {
    yield* running(options.atOnce, "validate")
    const stop = yield* stopOnInterrupt(options, "checking no more runbooks")
    return yield* validate(args, { ...options, stop })
  }).pipe(Effect.scoped)

/** Runs `runbooks <argv>`, writes what it reports, and gives the exit code. */
export const runCli = <R extends Registry>(
  argv: ReadonlyArray<string>,
  options: CliOptions<R>,
): Effect.Effect<
  ExitCode,
  never,
  | Command.Environment
  | FileSystem
  | BoilerplateRenderer
  | GitClient
  | Exclude<ServicesOf<R>, Scope.Scope>
> => {
  const cli = makeCli<
    CommandFailed | McpMessageTooLarge,
    FileSystem | BoilerplateRenderer | GitClient | Exclude<ServicesOf<R>, Scope.Scope>
  >({
    mcp: (args) =>
      Effect.flatMap(
        Effect.andThen(
          running(options.atOnce, "mcp"),
          mcp(args, { ...options, credentialProviders: options.credentialProviders.mcp }),
        ),
        mcpEnded,
      ),
    test: (args) => Effect.flatMap(testUntilInterrupted(args, options), failUnless),
    validate: (args) => Effect.flatMap(validateUntilInterrupted(args, options), failUnless),
  })
  return Command.runWith(cli, { version: options.appVersion })(argv).pipe(
    Effect.as<ExitCode>(EXIT.success),
    Effect.catchTags({
      CommandFailed: () => Effect.succeed(EXIT.failure),
      McpMessageTooLarge: () => Effect.succeed(EXIT.messageTooLarge),
      // The parser has presented the help and the errors. A refused command
      // line that asked for json still gets its report.
      ShowHelp: ({ commandPath, errors }) =>
        Effect.gen(function* () {
          const command = jsonCommand(commandPath, argv, options.env)
          if (command !== undefined && errors.length > 0) {
            const failure = badFlag(errors, argv, options.env)
            yield* Console.error(describeFailure(failure, command))
            yield* Console.log(JSON.stringify(refusedReport(command, failure), null, 2))
          }
          return EXIT.failure
        }),
    }),
    Effect.catch((error) => Console.error(error.message).pipe(Effect.as(EXIT.failure))),
    Effect.provide(
      Layer.mergeAll(
        CliOutput.layerPresenter(presenterFor(argv, options.env)),
        CliConfig.layer({ builtIns: BUILT_IN_FLAGS }),
        ConfigProvider.layer(ConfigProvider.fromEnvRecord(options.env)),
        Logger.layer([Logger.withConsoleError(Logger.formatSimple)]),
      ),
    ),
  )
}
