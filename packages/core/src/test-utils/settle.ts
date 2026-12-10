import { Effect } from "effect"

const SETTLE_TURNS = 50

export const settle = Effect.gen(function* () {
  for (let turn = 0; turn < SETTLE_TURNS; turn++) yield* Effect.yieldNow
})
