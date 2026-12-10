import { describe, expect, it } from "bun:test"
import { Effect, Stream } from "effect"
import type { Scope } from "effect"
import type { SpawnError } from "../errors/index.ts"
import type { SpawnedProcess } from "../services/ProcessSpawner.ts"
import { KILLED_EXIT_CODE } from "./TestSpawner.ts"

type Started = Effect.Effect<SpawnedProcess, SpawnError, Scope.Scope>

export interface SpawnerSubject {
  readonly running: Started
  readonly ended: Started
}

const linesOf = (process: SpawnedProcess) =>
  Effect.map(Stream.runCollect(process.output), (lines) => lines.map(({ line }) => line))

export function processSpawnerContract(name: string, make: () => SpawnerSubject): void {
  describe(`${name}: the process spawner`, () => {
    it("exits a killed process with 128 plus SIGTERM's number, as a shell reports it, and leaves no output of it", async () => {
      const { running } = make()
      const { code, lines } = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const process = yield* running
            yield* process.kill
            return { code: yield* process.exitCode, lines: yield* linesOf(process) }
          }),
        ),
      )
      expect(code).toBe(KILLED_EXIT_CODE)
      expect(lines).toEqual([])
    })

    it("does nothing to a process that has ended when it kills it: its code and output stay", async () => {
      const { ended } = make()
      const read = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const process = yield* ended
            const first = yield* process.exitCode
            yield* process.kill
            return {
              first,
              second: yield* process.exitCode,
              lines: yield* linesOf(process),
            }
          }),
        ),
      )
      expect(read).toEqual({ first: 0, second: 0, lines: ["done"] })
    })
  })
}
