/**
 * A script task's spawner, for tests that run one through the engine: a
 * spawned "script" does what its test says. It writes lines to the run
 * files Runbooks named in its environment (`$RUNBOOK_OUTPUT`,
 * `$RUNBOOK_ENV`), prints, and exits, or runs until it is stopped.
 */
import { Deferred, Effect, Stream } from "effect"
import { SpawnError } from "../errors/index.ts"
import { scopedSpawner } from "../services/ProcessSpawner.ts"
import type { OutputLine, ProcessSpawnerShape } from "../services/ProcessSpawner.ts"
import type { testFileSystem } from "./TestFileSystem.ts"

/** One spawn: what it was asked to run, where, with what, and the script file's text. */
export interface BashSpawn {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string | undefined
  readonly env: Readonly<Record<string, string | undefined>>
  readonly script: string
  readonly killed: () => boolean
}

/** What a spawned script does. */
export interface BashDoes {
  readonly outputs?: ReadonlyArray<string>
  readonly exports?: ReadonlyArray<string>
  readonly prints?: ReadonlyArray<OutputLine>
  /** Unset, it exits 0; "never", it runs until it is stopped. */
  readonly exit?: number | "never"
  /** Set, the spawn fails with it, as Node's does. */
  readonly spawnFails?: Error
}

/**
 * A spawner that stands in for bash, over `files`: it reads the script file
 * it is asked to run, and does what `does` says of it. Each spawn is in
 * `spawns`, in order.
 */
export const testBash = (
  files: ReturnType<typeof testFileSystem>,
  does: (spawn: BashSpawn) => BashDoes,
) => {
  const spawns: BashSpawn[] = []
  const spawner: ProcessSpawnerShape = scopedSpawner((program, args, options) =>
    Effect.gen(function* () {
      const script = yield* Effect.orDie(files.readFile(args.at(-1)!))
      const env = options?.env ?? {}
      let exited = false
      let killed = false
      const spawn: BashSpawn = {
        command: program,
        args,
        cwd: options?.cwd,
        env,
        script,
        killed: () => killed,
      }
      spawns.push(spawn)
      const plan = does(spawn)
      if (plan.spawnFails !== undefined)
        return yield* new SpawnError({ command: program, cause: plan.spawnFails })
      const write = (name: string, lines: ReadonlyArray<string> | undefined) =>
        lines === undefined
          ? Effect.void
          : Effect.orDie(files.appendFile(env[name]!, lines.map((l) => `${l}\n`).join("")))
      yield* write("RUNBOOK_OUTPUT", plan.outputs)
      yield* write("RUNBOOK_ENV", plan.exports)
      const ended = yield* Deferred.make<number>()
      if (plan.exit !== "never") yield* Deferred.succeed(ended, plan.exit ?? 0)
      return {
        output: Stream.fromIterable(plan.prints ?? []),
        exitCode: Effect.tap(Deferred.await(ended), () => Effect.sync(() => (exited = true))),
        overMemoryLimit: Effect.succeed(false),
        // As the real spawner: a no-op once the script has ended.
        kill: Effect.suspend(() => {
          if (exited) return Effect.void
          killed = true
          return Deferred.succeed(ended, 1)
        }),
      }
    }),
  )
  return { spawner, spawns }
}
