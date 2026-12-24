import { Clock, Duration, Effect, Queue } from "effect"
import { TestClock } from "effect/testing"

export interface NotingClock {
  readonly clock: TestClock.TestClock
  /** Ends once a wait of `millis` has begun, so the clock is moved only after. */
  readonly waitBegins: (millis: number) => Effect.Effect<void>
}

/** Runs `use` on a clock that stands still until it is moved, and says when each wait on it begins: for a program that waits for a real process too. */
export const onNotingClock = <A, E, R>(use: (noting: NotingClock) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const clock = yield* TestClock.testClockWith(Effect.succeed)
    const begun = yield* Queue.unbounded<number>()
    const noting: Clock.Clock = {
      currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
      currentTimeMillis: clock.currentTimeMillis,
      currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
      currentTimeNanos: clock.currentTimeNanos,
      monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
      monotonicTimeNanos: clock.monotonicTimeNanos,
      sleep: (duration) =>
        Effect.andThen(Queue.offer(begun, Duration.toMillis(duration)), clock.sleep(duration)),
    }
    const waitBegins = (millis: number) =>
      Effect.gen(function* () {
        while ((yield* Queue.take(begun)) !== millis) {}
      })
    return yield* use({ clock, waitBegins }).pipe(Effect.provideService(Clock.Clock, noting))
  }).pipe(Effect.provide(TestClock.layer()))
