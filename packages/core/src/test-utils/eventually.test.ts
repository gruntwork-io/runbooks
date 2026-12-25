import { describe, expect, it } from "bun:test"
import { Cause, Effect, Exit } from "effect"
import { eventually, MOST_POLLS, POLL_MILLIS } from "./eventually.ts"

const BUN_TEST_TIMEOUT_MS = 30_000

describe("eventually", () => {
  it("gives what its read gives once the condition holds of it", async () => {
    let reads = 0
    const got = await Effect.runPromise(
      eventually(
        Effect.sync(() => ++reads),
        (count) => count === 3,
      ),
    )
    expect([got, reads]).toEqual([3, 3])
  })

  it("dies with the last value it read when the condition never holds", async () => {
    const exit = await Effect.runPromiseExit(
      eventually(Effect.succeed({ state: "waiting" }), (got) => got.state === "done", 3),
    )
    expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).toContain(
      'It never came: {"state":"waiting"}',
    )
  })

  it("gives up in half the time bun gives a test, so its message is the failure shown", () => {
    expect(MOST_POLLS * POLL_MILLIS).toBeLessThanOrEqual(BUN_TEST_TIMEOUT_MS / 2)
  })
})
