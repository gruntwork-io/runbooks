import { Effect } from "effect"

export const POLL_MILLIS = 1
export const MOST_POLLS = 2_000

export function eventually<A, B extends A, E, R>(
  get: Effect.Effect<A, E, R>,
  done: (got: A) => got is B,
  polls?: number,
): Effect.Effect<B, E, R>
export function eventually<A, E, R>(
  get: Effect.Effect<A, E, R>,
  done: (got: A) => boolean,
  polls?: number,
): Effect.Effect<A, E, R>
export function eventually<A, E, R>(
  get: Effect.Effect<A, E, R>,
  done: (got: A) => boolean,
  polls = MOST_POLLS,
): Effect.Effect<A, E, R> {
  return Effect.gen(function* () {
    let got = yield* get
    for (let poll = 1; !done(got); poll++) {
      if (poll >= polls)
        return yield* Effect.die(new Error(`It never came: ${JSON.stringify(got)}`))
      yield* Effect.sleep(`${POLL_MILLIS} millis`)
      got = yield* get
    }
    return got
  })
}
