/**
 * `runbooks mcp [<runbook>...]`, headless: an engine of its own, and the
 * MCP tools served on stdio, each call sent as an agent. With `--app`, the
 * same tools, each call forwarded to the running app (`serveAppOnStdio`),
 * found by its user data folder: `--user-data-dir`, or the folder the app
 * keeps when started without one.
 *
 * Headless:
 *
 * - The runbooks named are opened and trusted as the person who ran the
 *   command: the command line is their approval, so the agent may run their
 *   scripts. A runbook the agent opens itself is not trusted, and runs
 *   nothing.
 * - Agent access is on and `confirmAgentRuns` off: no window is there to
 *   ask.
 * - Each session's working folder is under a new temporary folder, named
 *   on stderr and kept, as today's is. Credential state is removed when the
 *   command ends.
 * - Nothing but the protocol goes to stdout.
 * - It ends when the agent closes stdin, or at the first Ctrl-C or SIGTERM,
 *   which stops what still runs. A message over 4 MiB closes the
 *   connection, and it ends with `messageTooLarge`.
 */
import path from "node:path"
import { Cause, Console, Data, Effect, Layer, type Scope } from "effect"
import type { Registry, ServicesOf } from "@runbooks/blocks-core/registry"
import type { CredentialProviders } from "@runbooks/core/credential/provider"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { BoilerplateRenderer } from "@runbooks/core/services/BoilerplateRenderer"
import type { GitClient } from "@runbooks/core/services/GitClient"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { NoSavedSessions } from "@runbooks/core/sessionStore"
import { defaultAppUserData, serveAppOnStdio } from "@runbooks/platform-node/mcp/forward"
import { serveOnStdio, type StdioEnd, type StdioStreams } from "@runbooks/platform-node/mcp/stdio"
import { describeFailure } from "./cliFailure.ts"
import { problemLines, shownPath } from "./configProblems.ts"
import type { McpArgs } from "./contract.ts"
import { findRunbooks } from "./runbookPaths.ts"
import { DefaultSettings } from "./testIsolation.ts"

export interface McpOptions<R extends Registry> {
  readonly registry: R
  readonly appVersion: string
  /** Where relative paths resolve. */
  readonly cwd: string
  /** The environment every run starts from. */
  readonly env: Readonly<Record<string, string>>
  /** Completes on the first Ctrl-C or SIGTERM. */
  readonly interrupted: Effect.Effect<void>
  /** What credential blocks sign in with. */
  readonly credentialProviders: Layer.Layer<CredentialProviders, never, FileSystem>
  /** The agent's requests and the tools' answers: the process's stdin and stdout. */
  readonly stdio: StdioStreams
}

type Services<R extends Registry> =
  | FileSystem
  | BoilerplateRenderer
  | GitClient
  | Exclude<ServicesOf<R>, Scope.Scope>

/** Why the command could not start: the lines it writes to stderr. */
class NotStarted extends Data.TaggedError("NotStarted")<{
  readonly lines: ReadonlyArray<string>
}> {}

const notStarted = (...lines: ReadonlyArray<string>) => Effect.fail(new NotStarted({ lines }))

/**
 * How `runbooks mcp` ended: `served` until the agent closed stdin or
 * Ctrl-C; `messageTooLarge`, its connection closed on a message over
 * 4 MiB; `failed`, with why on stderr, when it could not start or the
 * engine failed.
 */
export type McpEnd = "served" | "messageTooLarge" | "failed"

/** Serves until `serving` ends or the first Ctrl-C, and gives how it ended. */
const servedUntil = (
  serving: Effect.Effect<StdioEnd>,
  interrupted: Effect.Effect<void>,
): Effect.Effect<McpEnd> =>
  Effect.raceFirst(
    Effect.map(serving, (end) => (end === "inputClosed" ? "served" : end)),
    Effect.as(interrupted, "served" as const),
  )

/** The engine, over `folder`, with no settings file and no saved sessions. */
const engineFor = <R extends Registry>(options: McpOptions<R>, folder: string) =>
  serveEngine({
    registry: options.registry,
    appVersion: options.appVersion,
    workingFolders: path.join(folder, "working"),
    stateFolders: path.join(folder, "state"),
    processEnvironment: options.env,
    // As today's runner: a service principal's tenants are not checked.
    servicePrincipalTenants: "ignore",
  }).pipe(
    Layer.provideMerge(DefaultSettings),
    Layer.provide(options.credentialProviders),
    Layer.provide(NoSavedSessions),
  )

/** Opens each runbook and trusts it at the hash it opened with, as the person. */
const openTrusted = <R extends Registry>(runbooks: ReadonlyArray<string>, options: McpOptions<R>) =>
  Effect.gen(function* () {
    const person = yield* makeInProcessClient("person")
    const changed = yield* person.ChangeSettings({
      changes: { agentAccess: true, confirmAgentRuns: false },
    })
    if (changed._tag !== "Changed")
      return yield* notStarted("runbooks mcp could not turn agent access on.")
    for (const runbook of runbooks) {
      const shown = shownPath(runbook, options.cwd)
      const opened = yield* person
        .OpenSession({ path: runbook })
        .pipe(
          Effect.catchTag("RunbookUnreadable", ({ message }) =>
            notStarted(`${shown} could not be read: ${message}`),
          ),
        )
      if (opened._tag === "Invalid")
        return yield* notStarted(
          `${shown} did not open:`,
          ...opened.errors.flatMap((error) => problemLines(error, options.cwd)),
        )
      const { session, trust } = opened.session
      const trusted = yield* person.TrustSession({ session, hash: trust.hash })
      if (trusted._tag !== "Trusted")
        return yield* notStarted(`${shown} changed while it opened. Nothing was trusted.`)
      yield* Console.error(`Opened and trusted, as you: ${shown}`)
    }
  })

/**
 * `runbooks mcp --app`: forwards to the app until the agent closes stdin
 * or Ctrl-C. With the app not running, or agent access off, it serves all
 * the same, and each call says so.
 */
const forwardToApp = <R extends Registry>(args: McpArgs, options: McpOptions<R>) =>
  Effect.gen(function* () {
    const userData =
      args.userDataDir._tag === "Some"
        ? path.resolve(options.cwd, args.userDataDir.value)
        : defaultAppUserData(options.env)
    yield* Console.error(`Serving the Runbooks MCP tools on stdio, for the app in ${userData}.`)
    return yield* servedUntil(
      serveAppOnStdio(userData, options.appVersion, options.stdio),
      options.interrupted,
    )
  })

/** Runs `runbooks mcp`, and gives how it ended. */
export const mcp = <R extends Registry>(
  args: McpArgs,
  options: McpOptions<R>,
): Effect.Effect<McpEnd, never, Services<R>> =>
  Effect.gen(function* () {
    if (args.app)
      return args.runbooks.length > 0
        ? yield* notStarted(
            "runbooks mcp --app serves the app's own sessions and opens no runbook: open these in the app.",
          )
        : yield* forwardToApp(args, options)
    if (args.userDataDir._tag === "Some")
      return yield* notStarted(
        "runbooks mcp --user-data-dir names the app's folder, so it goes with --app.",
      )
    const runbooks =
      args.runbooks.length === 0
        ? []
        : yield* findRunbooks(args.runbooks, options.cwd).pipe(
            Effect.catch((failure) => notStarted(describeFailure(failure, "mcp"))),
          )
    const fs = yield* FileSystem
    const folder = yield* fs.mkdtemp("runbooks-mcp-")
    // Until it serves, nothing has run: a runbook that does not open leaves no folder.
    let serving = false
    yield* Effect.addFinalizer(() =>
      Effect.ignore(
        fs.rm(serving ? path.join(folder, "state") : folder, { recursive: true, force: true }),
      ),
    )
    return yield* Effect.gen(function* () {
      yield* openTrusted(runbooks, options)
      const agent = yield* makeInProcessClient("agent")
      serving = true
      yield* Console.error(`Working folders, kept: ${path.join(folder, "working")}`)
      yield* Console.error("Serving the Runbooks MCP tools on stdio.")
      return yield* servedUntil(
        serveOnStdio(agent, options.appVersion, "headless", options.stdio),
        options.interrupted,
      )
    }).pipe(Effect.provide(engineFor(options, folder)))
  }).pipe(
    Effect.scoped,
    Effect.catchCause((cause) => {
      const failure = Cause.findErrorOption(cause)
      const lines =
        failure._tag === "Some" && failure.value instanceof NotStarted
          ? failure.value.lines
          : [`runbooks mcp stopped: ${Cause.pretty(cause)}`]
      return Effect.as(
        Effect.forEach(lines, (line) => Console.error(line)),
        "failed" as const,
      )
    }),
  )
