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
  ValidateReport,
  variableOf,
} from "./contract.ts"
import { mcp, type McpEnd } from "./mcp.ts"
import { test } from "./testCommand.ts"
import { renderTestReport } from "./testReport.ts"
import { validate } from "./validate.ts"

export interface CliOptions<R extends Registry = Registry> {
  readonly registry: R
  readonly appVersion: string
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly interrupted: Effect.Effect<void>
  readonly atOnce: AtOnce
  readonly credentialProviders: {
    readonly test: Layer.Layer<CredentialProviders, never, FileSystem>
    readonly mcp: Layer.Layer<CredentialProviders, never, FileSystem>
  }
  readonly stdio: StdioStreams
}

export type ExitCode = (typeof EXIT)[keyof typeof EXIT]

class CommandFailed extends Data.TaggedError("CommandFailed")<{}> {}

const failUnless = (passed: boolean) => (passed ? Effect.void : Effect.fail(new CommandFailed()))

class McpMessageTooLarge extends Data.TaggedError("McpMessageTooLarge")<{}> {}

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

const flagsIn = (argv: ReadonlyArray<string>): ReadonlyArray<string> => {
  const end = argv.indexOf("--")
  return end === -1 ? argv : argv.slice(0, end)
}

const SCHEMA_REFUSAL = /^SchemaError\(([\s\S]*?)\s+at \[[^\]]*\]\)$/u

/** effect reports a refused fallback variable as InvalidValue of the flag, its value "config". */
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

type AskedReport =
  | { readonly command: "test"; readonly output: "json" | "junit" }
  | { readonly command: "validate"; readonly output: "json" }

/** effect's parser gives no flag's value on a line it refused, so --output is read from argv. */
function askedReport(
  commandPath: ReadonlyArray<string>,
  argv: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
): AskedReport | undefined {
  const command = commandPath[1]
  if (command !== "test" && command !== "validate") return undefined
  const flags = flagsIn(argv)
  let output = env.RUNBOOKS_OUTPUT
  flags.forEach((arg, i) => {
    if (arg === "--output") output = flags[i + 1]
    else if (arg.startsWith("--output=")) output = arg.slice("--output=".length)
  })
  if (output === "json") return { command, output }
  return command === "test" && output === "junit" ? { command, output } : undefined
}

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

const refusedReport = (asked: AskedReport, failure: CliFailure, cwd: string): string =>
  asked.command === "validate"
    ? JSON.stringify(
        Schema.encodeSync(ValidateReport)({
          version: 1,
          outcome: "invalid",
          runbooks: [],
          failure,
        }),
        null,
        2,
      )
    : renderTestReport(
        {
          version: 1,
          outcome: "failed",
          runbooks: [],
          summary: { runbooks: 0, passed: 0, failed: 0, skipped: 0, warnings: 0 },
          failure,
        },
        asked.output,
        { cwd, verbose: false },
      ).trimEnd()

const BUILT_IN_FLAGS = GlobalFlag.BuiltIns.filter((flag) => flag !== GlobalFlag.Wizard)

const stopOnInterrupt = <R extends Registry>(options: CliOptions<R>, stopping: string) =>
  Effect.gen(function* () {
    const stop = yield* Deferred.make<void>()
    yield* options.interrupted.pipe(
      Effect.andThen(Console.error(`Stopping: ${stopping}. Press Ctrl-C again to stop at once.`)),
      Effect.andThen(Deferred.succeed(stop, undefined)),
      Effect.forkScoped({ startImmediately: true }),
    )
    return stop
  })

const running = (atOnce: AtOnce, command: CommandName) =>
  Effect.sync(() => {
    atOnce.command = command
  })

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

const validateUntilInterrupted = <R extends Registry>(
  args: Parameters<typeof validate>[0],
  options: CliOptions<R>,
) =>
  Effect.gen(function* () {
    yield* running(options.atOnce, "validate")
    const stop = yield* stopOnInterrupt(options, "checking no more runbooks")
    return yield* validate(args, { ...options, stop })
  }).pipe(Effect.scoped)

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
      ShowHelp: ({ commandPath, errors }) =>
        Effect.gen(function* () {
          const asked = askedReport(commandPath, argv, options.env)
          if (asked !== undefined && errors.length > 0) {
            const failure = badFlag(errors, argv, options.env)
            yield* Console.error(describeFailure(failure, asked.command, options.cwd))
            yield* Console.log(refusedReport(asked, failure, options.cwd))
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
