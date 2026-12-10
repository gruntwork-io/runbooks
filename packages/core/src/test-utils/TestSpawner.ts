import { Effect, Layer, Stream } from "effect"
import { ProcessSpawner, scopedSpawner } from "../services/ProcessSpawner.ts"
import type { OutputLine, SpawnedProcess, SpawnOptions } from "../services/ProcessSpawner.ts"
import { SpawnError } from "../errors/index.ts"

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
  readonly env?: Record<string, string | undefined> | undefined
  readonly stdin?: string | undefined
}

export const makeRecordingSpawner = (
  respond: (command: string, args: string[], cwd: string | undefined) => SpawnResponse | "ENOENT",
  opts: { delayMs?: number | ((args: string[], cwd: string | undefined) => number) } = {},
) => {
  const calls: RecordedSpawn[] = []
  let active = 0
  let maxConcurrent = 0

  const layer = Layer.succeed(
    ProcessSpawner,
    scopedSpawner((command, args, options) =>
      Effect.suspend(() => {
        calls.push({ command, args, env: options?.env, stdin: options?.stdin })
        const response = respond(command, args, options?.cwd)
        if (response === "ENOENT") {
          return Effect.fail(
            new SpawnError({
              command,
              cause: Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" }),
            }),
          )
        }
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
  readonly finish: (exitCode: number, lines?: OutputLine[], overMemory?: true) => void
  readonly completeSpawn: () => void
  readonly killed: () => boolean
}

export const makeControlledSpawner = (opts: { deferSpawn?: boolean } = {}) => {
  const processes: ControlledProcess[] = []
  let kills = 0

  const layer = Layer.succeed(
    ProcessSpawner,
    scopedSpawner((command, args, options) =>
      // Like ChildProcessSpawner, the spawn effect has no canceler: an
      // interrupted caller stops waiting, but the child is already running.
      Effect.callback<SpawnedProcess>((resume) => {
        let killed = false
        let ended = false
        let overMemory = false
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
          // A killed process exits as ChildProcessSpawner reports a signal death: no output left, exit code 1.
          kill: Effect.sync(() => {
            if (ended) return
            kills++
            killed = true
            finish({ exitCode: 1, lines: [] })
          }),
        }
        const completeSpawn = () => resume(Effect.succeed(spawned))
        processes.push({
          command,
          args,
          options,
          finish: (exitCode, lines = [], over) => {
            overMemory = over === true
            finish({ exitCode, lines })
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

/**
 * git reading its config and finding none: what gitSpawnEnvIn runs before
 * each git in a folder.
 */
export const NO_GIT_CONFIG: SpawnExpectation = {
  command: "git",
  args: ["config", "--list", "--show-scope", "-z"],
  outputLines: [],
  exitCode: 0,
}

export const NO_GITLINKS: SpawnExpectation = {
  command: "git",
  args: ["ls-files", "--stage", "--", ":/"],
  outputLines: [],
  exitCode: 0,
}

export const makeTestSpawner = (expectations: SpawnExpectation[] = []) =>
  Layer.succeed(
    ProcessSpawner,
    scopedSpawner((command, args) => {
      const match = expectations.find((e) => {
        if (e.command !== command) return false
        if (e.args && JSON.stringify(e.args) !== JSON.stringify(args)) return false
        return true
      })

      if (!match) {
        return Effect.fail(
          new SpawnError({
            command,
            cause: `unexpected command: ${command} ${(args ?? []).join(" ")}`,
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
