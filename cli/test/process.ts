/**
 * Running a command to the end with the app's spawner.
 */
import { Effect, Option, Stream } from "effect"
import {
  ProcessSpawner,
  type OutputLine,
  type SpawnLogChannel,
} from "../../src/services/ProcessSpawner.ts"

export interface ProcessOptions {
  readonly cwd?: string | undefined
  /** The child's whole environment. Without it, the child gets this process's. */
  readonly env?: Record<string, string | undefined> | undefined
  readonly timeoutMs: number
  readonly logChannels?: ReadonlyArray<SpawnLogChannel>
}

/** How a command ended, and what it wrote. */
export interface ProcessRun {
  /** stdout, stderr and the log channels' lines, in the order they arrived. */
  readonly lines: readonly OutputLine[]
  readonly exitCode: number
  /** It was still running at the timeout, so it was killed. */
  readonly timedOut: boolean
}

/**
 * Run `command` until it exits. A command still running after
 * `options.timeoutMs`, or when the effect is interrupted, is killed with its
 * process group.
 *
 * Fails with a SpawnError when the command can't start.
 */
export const runProcess = Effect.fnUntraced(function* (
  command: string,
  args: readonly string[],
  options: ProcessOptions,
) {
  const spawner = yield* ProcessSpawner
  const child = yield* spawner.spawn(command, [...args], {
    cwd: options.cwd,
    ...(options.env && { env: options.env }),
    ...(options.logChannels && { logChannels: options.logChannels }),
  })
  yield* Effect.addFinalizer(() => child.kill.pipe(Effect.ignore))

  // The kill ends `output`, which ends the drain below
  let timedOut = false
  yield* child.exitCode.pipe(
    Effect.timeoutOption(options.timeoutMs),
    Effect.flatMap((exited) =>
      Option.isSome(exited)
        ? Effect.void
        : Effect.sync(() => {
            timedOut = true
          }).pipe(Effect.andThen(child.kill)),
    ),
    Effect.forkScoped,
  )

  const lines: OutputLine[] = []
  yield* Stream.runForEach(child.output, (line) => Effect.sync(() => lines.push(line)))
  const exitCode = yield* child.exitCode
  const run: ProcessRun = { lines, exitCode, timedOut }
  return run
}, Effect.scoped)

/** The lines `run` wrote to `source`, joined with newlines. */
export function outputText(run: ProcessRun, source: OutputLine["source"]): string {
  return run.lines
    .filter((line) => line.source === source)
    .map(({ line }) => line)
    .join("\n")
}

/**
 * Why `run` failed, or null when it exited 0: "timed out after <n>s", or
 * "exit code <n>", followed by its stderr when it wrote any.
 */
export function runFailure(run: ProcessRun, timeoutMs: number): string | null {
  if (run.timedOut) return `timed out after ${Math.round(timeoutMs / 1000)}s`
  if (run.exitCode === 0) return null
  const stderr = outputText(run, "stderr").trim()
  return stderr ? `exit code ${run.exitCode}: ${stderr}` : `exit code ${run.exitCode}`
}
