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
import { type AtOnce, removeIfUnused } from "./atOnce.ts"
import { describeFailure } from "./cliFailure.ts"
import { problemLines, shownPath } from "./configProblems.ts"
import type { McpArgs } from "./contract.ts"
import { findRunbooks } from "./runbookPaths.ts"
import { DefaultSettings } from "./testIsolation.ts"

export interface McpOptions<R extends Registry> {
  readonly registry: R
  readonly appVersion: string
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly interrupted: Effect.Effect<void>
  readonly atOnce: AtOnce
  readonly credentialProviders: Layer.Layer<CredentialProviders, never, FileSystem>
  readonly stdio: StdioStreams
}

type Services<R extends Registry> =
  | FileSystem
  | BoilerplateRenderer
  | GitClient
  | Exclude<ServicesOf<R>, Scope.Scope>

class NotStarted extends Data.TaggedError("NotStarted")<{
  readonly lines: ReadonlyArray<string>
}> {}

const notStarted = (...lines: ReadonlyArray<string>) => Effect.fail(new NotStarted({ lines }))

export type McpEnd = "served" | "messageTooLarge" | "failed"

const servedUntil = (
  serving: Effect.Effect<StdioEnd>,
  interrupted: Effect.Effect<void>,
): Effect.Effect<McpEnd> =>
  Effect.raceFirst(
    Effect.map(serving, (end) => (end === "inputClosed" ? "served" : end)),
    Effect.as(interrupted, "served" as const),
  )

const engineFor = <R extends Registry>(options: McpOptions<R>, folder: string) =>
  serveEngine({
    registry: options.registry,
    appVersion: options.appVersion,
    workingFolders: path.join(folder, "working"),
    stateFolders: path.join(folder, "state"),
    processEnvironment: options.env,
    machineLoginTargets: "ignore",
    agentOpens: "shared",
  }).pipe(
    Layer.provideMerge(DefaultSettings),
    Layer.provide(options.credentialProviders),
    Layer.provide(NoSavedSessions),
  )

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
            Effect.catch((failure) => notStarted(describeFailure(failure, "mcp", options.cwd))),
          )
    const fs = yield* FileSystem
    let serving = false
    const folder = yield* Effect.acquireRelease(fs.mkdtemp("runbooks-mcp-"), (made) =>
      Effect.andThen(
        Effect.ignore(
          fs.rm(serving ? path.join(made, "state") : made, {
            recursive: true,
            force: true,
            evenReadOnly: true,
          }),
        ),
        Effect.sync(() => {
          if (serving) removeIfUnused(made)
        }),
      ),
    )
    return yield* Effect.gen(function* () {
      yield* openTrusted(runbooks, options)
      const agent = yield* makeInProcessClient("agent")
      serving = true
      options.atOnce.folders.add(path.join(folder, "state"))
      options.atOnce.folders.delete(folder)
      options.atOnce.mcpFolder = folder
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
