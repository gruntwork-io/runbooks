import { Deferred, Effect, Stream } from "effect"
import type { StartFailure } from "../errors/index.ts"
import { scopedSpawner } from "../services/ProcessSpawner.ts"
import type { OutputLine, ProcessSpawnerShape } from "../services/ProcessSpawner.ts"
import type { testFileSystem } from "./TestFileSystem.ts"
import { KILLED_EXIT_CODE, refusedStart } from "./TestSpawner.ts"

export interface BashSpawn {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string | undefined
  readonly env: Readonly<Record<string, string | undefined>>
  readonly script: string
  readonly killed: () => boolean
}

export const writtenScript = (spawn: BashSpawn | undefined) => spawn?.script.split("; ").at(-1)

export interface BashDoes {
  readonly outputs?: ReadonlyArray<string>
  readonly exports?: ReadonlyArray<string>
  readonly prints?: ReadonlyArray<OutputLine>
  readonly exit?: number | "never"
  readonly spawnFails?: StartFailure & { readonly cause?: Error }
}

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
      if (plan.spawnFails !== undefined) {
        const { cause, ...failure } = plan.spawnFails
        return yield* refusedStart(program, failure, cause)
      }
      const write = (name: string, lines: ReadonlyArray<string> | undefined) =>
        lines === undefined
          ? Effect.void
          : Effect.orDie(files.appendFile(env[name]!, lines.map((l) => `${l}\n`).join("")))
      yield* write("RUNBOOK_OUTPUT", plan.outputs)
      yield* write("RUNBOOK_ENV", plan.exports)
      const ended = yield* Deferred.make<number>()
      if (plan.exit !== "never") yield* Deferred.succeed(ended, plan.exit ?? 0)
      return {
        output: Stream.suspend(() => Stream.fromIterable(killed ? [] : (plan.prints ?? []))),
        exitCode: Effect.tap(Deferred.await(ended), () => Effect.sync(() => (exited = true))),
        overMemoryLimit: Effect.succeed(false),
        kill: Effect.suspend(() => {
          if (exited) return Effect.void
          killed = true
          return Deferred.succeed(ended, KILLED_EXIT_CODE)
        }),
      }
    }),
  )
  return { spawner, spawns }
}
