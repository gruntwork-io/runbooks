import { Effect, Layer, Stream } from "effect"
import { LIST_CONFIG, LIST_INDEX, MINIMUM_GIT_VERSION } from "../domain/git/env.ts"
import { ProcessSpawner, scopedSpawner } from "../services/ProcessSpawner.ts"
import type {
  OutputLine,
  ProcessSpawnerShape,
  SpawnedProcess,
  SpawnOptions,
} from "../services/ProcessSpawner.ts"
import { SpawnError, type StartFailure } from "../errors/index.ts"

export const KILLED_EXIT_CODE = 128 + 15

export interface SpawnExpectation {
  readonly command: string
  readonly args?: string[]
  readonly outputLines: string[]
  readonly exitCode: number
  readonly source?: "stdout" | "stderr"
}

export interface SpawnResponse {
  readonly lines: OutputLine[]
  readonly exitCode: number
}

export interface RecordedSpawn {
  readonly command: string
  readonly args: string[]
  readonly cwd?: string | undefined
  readonly env?: Record<string, string | undefined> | undefined
  readonly stdin?: string | undefined
}

const GIT_VERSION_LINE = `git version ${MINIMUM_GIT_VERSION}.0`

const GIT = /(?:^|[\\/])git(?:\.com|\.exe)?$/u

export const isGit = (command: string) => GIT.test(command)

const asksGitVersion = (command: string, args: ReadonlyArray<string>) =>
  isGit(command) && args.length === 1 && args[0] === "--version"

const answeredGitVersion: SpawnedProcess = {
  output: Stream.make({ line: GIT_VERSION_LINE, source: "stdout" }),
  exitCode: Effect.succeed(0),
  overMemoryLimit: Effect.succeed(false),
  kill: Effect.void,
}

export const answeringGitVersion = (spawner: ProcessSpawnerShape): ProcessSpawnerShape => ({
  spawn: (command, args, options) =>
    asksGitVersion(command, args)
      ? Effect.succeed(answeredGitVersion)
      : spawner.spawn(command, args, options),
})

const startErrno = (failure: StartFailure): string => {
  switch (failure.why) {
    case "programMissing":
      return "ENOENT"
    case "folderMissing":
      return failure.fileInItsPlace ? "ENOTDIR" : "ENOENT"
    case "notPermitted":
      return "EACCES"
    case "other":
      return "EAGAIN"
  }
}

const startCause = (command: string, failure: StartFailure): Error => {
  const code = startErrno(failure)
  return Object.assign(new Error(`spawn ${command} ${code}`), { code })
}

export const refusedStart = (
  command: string,
  failure: StartFailure,
  cause: Error = startCause(command, failure),
): SpawnError => new SpawnError({ command, cause, failure })

/** `answersGitVersion` answers `git --version` with a version that passes, and leaves it out of what the spawner records. */
export const makeRecordingSpawner = (
  respond: (
    command: string,
    args: string[],
    cwd: string | undefined,
  ) => SpawnResponse | "ENOENT" | StartFailure,
  opts: {
    delayMs?: number | ((args: string[], cwd: string | undefined) => number)
    answersGitVersion?: true
  } = {},
) => {
  const calls: RecordedSpawn[] = []
  let active = 0
  let maxConcurrent = 0

  const layer = Layer.succeed(
    ProcessSpawner,
    scopedSpawner((command, args, options) =>
      Effect.suspend(() => {
        if (opts.answersGitVersion && asksGitVersion(command, args))
          return Effect.succeed(answeredGitVersion)
        calls.push({ command, args, cwd: options?.cwd, env: options?.env, stdin: options?.stdin })
        const response = respond(command, args, options?.cwd)
        if (response === "ENOENT")
          return Effect.fail(refusedStart(command, { why: "programMissing" }))
        if ("why" in response) return Effect.fail(refusedStart(command, response))
        active++
        maxConcurrent = Math.max(maxConcurrent, active)
        const delayMs =
          typeof opts.delayMs === "function" ? opts.delayMs(args, options?.cwd) : opts.delayMs
        return Effect.succeed({
          output: Stream.fromIterable(response.lines),
          exitCode: Effect.gen(function* () {
            if (delayMs) yield* Effect.sleep(delayMs)
            active--
            return response.exitCode
          }),
          overMemoryLimit: Effect.succeed(false),
          kill: Effect.void,
        })
      }),
    ),
  )

  return { layer, calls, maxConcurrent: () => maxConcurrent }
}

export interface ControlledProcess {
  readonly command: string
  readonly args: string[]
  readonly options: SpawnOptions | undefined
  readonly print: (line: OutputLine) => void
  readonly finish: (exitCode: number, lines?: OutputLine[], overMemory?: true) => void
  readonly completeSpawn: () => void
  readonly killed: () => boolean
}

export const makeControlledSpawner = (
  opts: { deferSpawn?: boolean; answersGitVersion?: true } = {},
) => {
  const processes: ControlledProcess[] = []
  let kills = 0

  const layer = Layer.succeed(
    ProcessSpawner,
    scopedSpawner((command, args, options) =>
      Effect.callback<SpawnedProcess>((resume) => {
        if (opts.answersGitVersion && asksGitVersion(command, args)) {
          resume(Effect.succeed(answeredGitVersion))
          return
        }
        let killed = false
        let ended = false
        let overMemory = false
        const printed: OutputLine[] = []
        let finish!: (result: { exitCode: number; lines: OutputLine[] }) => void
        const exited = new Promise<{ exitCode: number; lines: OutputLine[] }>((resolve) => {
          finish = (result) => {
            ended = true
            resolve(result)
          }
        })
        const result = Effect.promise(() => exited)
        const spawned: SpawnedProcess = {
          output: Stream.unwrap(Effect.map(result, (r) => Stream.fromIterable(r.lines))),
          exitCode: Effect.map(result, (r) => r.exitCode),
          overMemoryLimit: Effect.sync(() => overMemory),
          kill: Effect.sync(() => {
            if (ended) return
            kills++
            killed = true
            finish({ exitCode: KILLED_EXIT_CODE, lines: [] })
          }),
        }
        const completeSpawn = () => resume(Effect.succeed(spawned))
        processes.push({
          command,
          args,
          options,
          print: (line) => {
            if (!ended) printed.push(line)
          },
          finish: (exitCode, lines = [], over) => {
            overMemory = over === true
            finish({ exitCode, lines: [...printed, ...lines] })
          },
          completeSpawn,
          killed: () => killed,
        })
        if (!opts.deferSpawn) completeSpawn()
      }),
    ),
  )

  return { layer, processes, kills: () => kills }
}

export const NO_GIT_CONFIG: SpawnExpectation = {
  command: "git",
  args: LIST_CONFIG,
  outputLines: [],
  exitCode: 0,
}

export const NO_GITLINKS: SpawnExpectation = {
  command: "git",
  args: LIST_INDEX,
  outputLines: [],
  exitCode: 0,
}

export const makeTestSpawner = (expectations: SpawnExpectation[] = []) =>
  Layer.succeed(
    ProcessSpawner,
    scopedSpawner((command, args) => {
      const match = expectations.find((e) => {
        if (e.command !== command && !(e.command === "git" && isGit(command))) return false
        if (e.args && JSON.stringify(e.args) !== JSON.stringify(args)) return false
        return true
      })

      if (!match && asksGitVersion(command, args)) return Effect.succeed(answeredGitVersion)
      if (!match) {
        return Effect.fail(
          new SpawnError({
            command,
            cause: `unexpected command: ${command} ${(args ?? []).join(" ")}`,
            failure: { why: "other" },
          }),
        )
      }

      return Effect.succeed({
        output: Stream.fromIterable(
          match.outputLines.map((line) => ({
            line,
            source: (match.source ?? "stdout") as "stdout" | "stderr",
          })),
        ),
        exitCode: Effect.succeed(match.exitCode),
        overMemoryLimit: Effect.succeed(false),
        kill: Effect.void,
      })
    }),
  )
