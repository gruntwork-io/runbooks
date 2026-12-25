import { describe, expect, it } from "bun:test"
import { Duration } from "effect"
import { WATCH_DEBOUNCE } from "../engine/watcher.ts"
import { RELOADED_WITHIN } from "./saveRunbook.ts"

const BUN_TEST_TIMEOUT_MS = 30_000

describe("how long saveRunbook waits for the reload", () => {
  it("is well past the watcher's debounce", () => {
    expect(Duration.toMillis(RELOADED_WITHIN)).toBeGreaterThanOrEqual(
      10 * Duration.toMillis(WATCH_DEBOUNCE),
    )
  })

  it("leaves half the time bun gives a test", () => {
    expect(Duration.toMillis(RELOADED_WITHIN)).toBeLessThan(BUN_TEST_TIMEOUT_MS / 2)
  })
})
