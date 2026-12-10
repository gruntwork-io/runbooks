import { describe, expect, it } from "bun:test"
import { Effect, Stream } from "effect"
import type { Scope } from "effect"
import type { SpawnError } from "../errors/index.ts"
import type { SpawnedProcess } from "../services/ProcessSpawner.ts"

type Started = Effect.Effect<SpawnedProcess, SpawnError, Scope.Scope>

export interface SpawnerSubject {
  readonly running: Started
  readonly printed: Started
  readonly ended: Started
}

const KILLED_BY_SIGTERM = 128 + 15

const linesOf = (process: SpawnedProcess) =>
  Effect.map(Stream.runCollect(process.output), (lines) => lines.map(({ line }) => line))

export function processSpawnerContract(name: string, make: () => SpawnerSubject): void {
  describe(`${name}: the process spawner`, () => {
    it("exits a killed process with 128 plus SIGTERM's number, as a shell reports it", async () => {
      const { running } = make()
      const code = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const process = yield* running
            yield* process.kill
            return yield* process.exitCode
          }),
        ),
      )
      expect(code).toBe(KILLED_BY_SIGTERM)
    })

    it("leaves no output of a killed process, not even a line it had printed", async () => {
      const { printed } = make()
      const lines = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const process = yield* printed
            yield* process.kill
            yield* process.exitCode
            return yield* linesOf(process)
          }),
        ),
      )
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
