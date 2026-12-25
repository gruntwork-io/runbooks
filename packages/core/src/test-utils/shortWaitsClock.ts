import { Clock, Duration, Effect } from "effect"

/** `clock`, but a wait of 5 seconds or more never ends on it, so no such limit of the app can end what a test waits for. */
export const endingShortWaitsOnly = (clock: Clock.Clock): Clock.Clock => ({
  currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
  currentTimeMillis: clock.currentTimeMillis,
  currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
  currentTimeNanos: clock.currentTimeNanos,
  monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
  monotonicTimeNanos: clock.monotonicTimeNanos,
  sleep: (duration) =>
    Duration.toMillis(duration) >= 5_000 ? Effect.never : clock.sleep(duration),
})
