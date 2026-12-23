/** Reads a flood in a process of its own: a test's time limit can't fire in a starved one. */
import { writeSync } from "node:fs"
import { Effect, Option, Stream } from "effect"
import { ProcessSpawner } from "@runbooks/core/services/ProcessSpawner"
import { ChildProcessSpawnerLive } from "../layers/ChildProcessSpawner.ts"

let timerFires = 0
let lines = 0

const report = await Effect.runPromise(
  Effect.gen(function* () {
    const spawner = yield* ProcessSpawner
    const running = yield* spawner.spawn("sh", ["-c", "exec yes"])
    const timer = setInterval(() => timerFires++, 10)
    const ended = yield* Stream.runForEach(running.output, () => Effect.sync(() => lines++)).pipe(
      Effect.timeoutOption("1 second"),
    )
    clearInterval(timer)
    return { timedOut: Option.isNone(ended), printed: lines > 0, timerFires }
  }).pipe(Effect.scoped, Effect.provide(ChildProcessSpawnerLive)),
)
writeSync(1, `${JSON.stringify(report)}\n`)
