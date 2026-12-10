import { Effect } from "effect"
import { ProcessSpawner } from "../services/ProcessSpawner.ts"
import { makeControlledSpawner } from "./TestSpawner.ts"
import { testBash } from "./TestBash.ts"
import { testFileSystem } from "./TestFileSystem.ts"
import { processSpawnerContract } from "./processSpawnerContract.ts"

processSpawnerContract("the controlled spawner", () => {
  const { layer, processes } = makeControlledSpawner()
  const spawn = Effect.flatMap(Effect.provide(ProcessSpawner, layer), (spawner) =>
    spawner.spawn("sleep", ["30"]),
  )
  return {
    running: spawn,
    printed: Effect.tap(spawn, () =>
      Effect.sync(() => processes.at(-1)?.print({ line: "started", source: "stdout" })),
    ),
    ended: Effect.tap(spawn, () =>
      Effect.sync(() => processes.at(-1)?.finish(0, [{ line: "done", source: "stdout" }])),
    ),
  }
})

processSpawnerContract("the bash spawner", () => {
  let next: Parameters<typeof testBash>[1] = () => ({ exit: "never" })
  const { spawner } = testBash(testFileSystem({ "/script.sh": "true" }), (spawn) => next(spawn))
  const spawn = spawner.spawn("bash", ["/script.sh"])
  return {
    running: Effect.suspend(() => {
      next = () => ({ exit: "never" })
      return spawn
    }),
    printed: Effect.suspend(() => {
      next = () => ({ exit: "never", prints: [{ line: "started", source: "stdout" }] })
      return spawn
    }),
    ended: Effect.suspend(() => {
      next = () => ({ exit: 0, prints: [{ line: "done", source: "stdout" }] })
      return spawn
    }),
  }
})
