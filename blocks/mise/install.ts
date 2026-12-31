import { Effect, Option, Predicate, Redacted, Schema, Stream } from "effect"
import {
  endWithExitCode,
  type Question,
  type QuestionInput,
  type RepositoryRef,
  type RunEnv,
  type TaskEvent,
  TaskFailed,
  type TaskInput,
} from "@runbooks/blocks-core/contract"
import type { SpawnError } from "@runbooks/core/errors"
import { LIMITS } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { collectOutput, linesCut, ProcessSpawner } from "@runbooks/core/services/ProcessSpawner"

export const READ_TIMEOUT_MS = 60_000
export const INSTALL_DEADLINE_MS = 60 * 60_000

const NOT_STARTED =
  "Runbooks couldn't start mise. Install it (https://mise.jdx.dev/getting-started.html), then try again."

const LocalTools = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Array(Schema.Struct({ version: Schema.String }))),
)
const MiseEnv = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String))

const revealed = (env: RunEnv): Record<string, string> =>
  Object.fromEntries(Object.entries(env).map(([name, value]) => [name, Redacted.value(value)]))

const failed = (message: string) => () => new TaskFailed({ message })

const codeOf = (cause: unknown): string | undefined =>
  Predicate.isObjectOrArray(cause) && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined

const notStarted = (folder: string, { _tag, cause, reason }: SpawnError) =>
  Effect.gen(function* () {
    const code = codeOf(cause)
    if (code !== "ENOENT")
      return yield* new TaskFailed({
        message: `Runbooks couldn't start mise: ${reason ?? code ?? _tag}.`,
      })
    const fs = yield* FileSystem
    return yield* new TaskFailed({
      message: (yield* fs.exists(folder))
        ? NOT_STARTED
        : `The folder ${folder} is no longer there.`,
    })
  })

const startMise = (folder: string, args: ReadonlyArray<string>, env?: Record<string, string>) =>
  Effect.gen(function* () {
    const spawner = yield* ProcessSpawner
    return yield* spawner
      .spawn("mise", [...args], { cwd: folder, ...(env && { env }) })
      .pipe(Effect.catch((error) => notStarted(folder, error)))
  })

const readMise = (folder: string, args: ReadonlyArray<string>, env?: Record<string, string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const running = yield* startMise(folder, args, env)
      const what = `mise ${args.join(" ")}`
      const { stdout, stderr, exitCode } = yield* collectOutput(running, READ_TIMEOUT_MS).pipe(
        Effect.mapError(failed(`\`${what}\` gave no answer that Runbooks could read.`)),
      )
      if (exitCode !== 0)
        return yield* new TaskFailed({ message: `\`${what}\` failed: ${stderr.join("\n").trim()}` })
      return stdout.join("\n")
    }),
  )

const untrustedIn = (folder: string, env?: Record<string, string>) =>
  Effect.map(readMise(folder, ["trust", "--show"], env), (shown): ReadonlyArray<string> =>
    shown.split("\n").flatMap((line) => {
      const path = /^(.*): untrusted$/.exec(line.trim())?.[1]
      return path === undefined ? [] : [path]
    }),
  )

/** mise shows a folder under the home folder as `~/…`, and takes no such path back. */
const fullPath = (shown: string, env: Record<string, string>): string => {
  const home = env["HOME"] ?? env["USERPROFILE"]
  return home === undefined ? shown : shown.replace(/^~(?=$|[\\/])/, () => home)
}

export const askToTrust = (
  _p: unknown,
  { repository, roots }: QuestionInput<string>,
): Effect.Effect<Option.Option<Question<"trust">>, never, FileSystem | ProcessSpawner> => {
  const folder = Option.match(repository, {
    onNone: () => roots.runbook,
    onSome: ({ path }) => path,
  })
  return untrustedIn(folder).pipe(
    Effect.map((untrusted) =>
      untrusted.length === 0
        ? Option.none()
        : Option.some({
            subject: untrusted.join(", "),
            heading: "mise doesn't trust this configuration yet",
            message:
              "If you go on, mise trusts it: the hooks and commands it holds can then run, now and each time you use mise there.",
            choices: ["trust"] as const,
          }),
    ),
    Effect.orElseSucceed(() => Option.none()),
  )
}

const envLines = (values: Readonly<Record<string, string>>): string =>
  Object.entries(values)
    .map(([name, value], at) => {
      const lines = new Set(value.split("\n").map((line) => line.trim()))
      let end = `RUNBOOKS_MISE_END_${at}`
      while (lines.has(end)) end += "_"
      return `${name}<<${end}\n${value}\n${end}\n`
    })
    .join("")

type InstallInput = Pick<TaskInput, "cwd" | "env" | "roots"> & {
  readonly answer: Option.Option<"trust">
  readonly repository?: RepositoryRef
}

const log = (line: string): TaskEvent<never> => ({ _tag: "Log", stream: "stdout", line })

const toolsNamedIn = (folder: string, env: Record<string, string>) =>
  Effect.gen(function* () {
    const text = yield* readMise(folder, ["ls", "--local", "--json"], env)
    const listed = yield* Schema.decodeEffect(LocalTools)(text).pipe(
      Effect.mapError(failed("Runbooks couldn't read the tools that mise lists.")),
    )
    const names = Object.keys(listed)
    if (names.length === 0)
      return yield* new TaskFailed({
        message: `No mise configuration in ${folder}, or in a folder above it, names a tool for this computer.`,
      })
    return { names, listed }
  })

const passOnEnvironment = (folder: string, env: Record<string, string>) =>
  Effect.gen(function* () {
    const text = yield* readMise(folder, ["env", "--json"], env)
    const values = yield* Schema.decodeEffect(MiseEnv)(text).pipe(
      Effect.mapError(failed("Runbooks couldn't read the environment that mise gives.")),
    )
    const file = env["RUNBOOK_ENV"]
    if (file === undefined)
      return yield* new TaskFailed({ message: "The run has no file for its environment." })
    const fs = yield* FileSystem
    yield* fs
      .appendFile(file, envLines(values))
      .pipe(Effect.mapError(failed("Runbooks couldn't pass on the environment.")))
  })

export const installTools = (
  input: InstallInput,
): Stream.Stream<TaskEvent<never>, TaskFailed, FileSystem | ProcessSpawner> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const folder = input.repository === undefined ? input.roots.runbook : input.cwd
      const env = revealed(input.env)
      // A question can't read the block's environment, which can add a folder that it didn't name.
      const named = yield* untrustedIn(folder)
      const untrusted = yield* untrustedIn(folder, env)
      const unnamed = untrusted.filter((shown) => !named.includes(shown))
      if (unnamed.length > 0) {
        const folders = unnamed.map((shown) => fullPath(shown, env))
        return yield* new TaskFailed({
          message: `With this block's environment, mise also reads the configuration in ${folders.join(", ")}, which it doesn't trust yet, so nothing was installed. Run ${folders.map((path) => `\`mise trust "${path}"\``).join(" and ")} in a terminal, then try again.`,
        })
      }
      // The engine drops a question that takes too long.
      if (untrusted.length > 0 && Option.isNone(input.answer))
        return yield* new TaskFailed({
          message: `mise doesn't trust the configuration in ${untrusted.join(", ")} yet, so nothing was installed. Try again to be asked about it, or run \`mise trust\` there.`,
        })
      yield* Effect.forEach(
        untrusted,
        (shown) => readMise(folder, ["trust", fullPath(shown, env)], env),
        { discard: true },
      )
      const { names, listed } = yield* toolsNamedIn(folder, env)
      // With no names, mise also installs what the person's own global configuration lacks.
      const running = yield* startMise(folder, ["install", "--", ...names], env)
      const after = Effect.as(
        passOnEnvironment(folder, env),
        Stream.fromIterable(
          Object.entries(listed).flatMap(([name, versions]) =>
            versions.map(({ version }) => log(`${name} ${version}`)),
          ),
        ),
      )
      return linesCut(running.output, LIMITS.maxLogLineLength).pipe(
        Stream.map(({ line, source, cut }): TaskEvent<never> => ({
          _tag: "Log",
          stream: source === "stderr" ? "stderr" : "stdout",
          line,
          ...(cut > 0 && { cut }),
        })),
        Stream.concat(Stream.unwrap(Effect.map(running.exitCode, endWithExitCode))),
        Stream.concat(Stream.unwrap(after)),
      )
    }),
  )
