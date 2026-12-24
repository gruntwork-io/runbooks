import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"

const START = 1_800_000_000_000
const MOST_MILLIS = 5_000
const TURNS = 20

/** Runs `program` on a clock of its own, which goes on by a millisecond every few turns, so a wait takes its turns, not its time. Not for a program that waits for a real file, process or digest. A test's layers go on the clock too: half on it, a test passes only until the real date passes the clock's start. */
export const onQuickClock = <A, E, R>(program: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START)
    const running = yield* Effect.forkChild(program)
    for (let millis = 0; ; millis++) {
      for (let turn = 0; turn < TURNS; turn++) yield* Effect.yieldNow
      if (running.pollUnsafe() !== undefined) return yield* Fiber.join(running)
      if (millis === MOST_MILLIS)
        return yield* Effect.die(new Error(`It didn't end in ${MOST_MILLIS} ms of its clock.`))
      yield* TestClock.adjust(1)
    }
  }).pipe(Effect.provide(TestClock.layer()))

export const runOnQuickClock = <A, E>(program: Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromise(onQuickClock(program))
