import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import { Caller } from "@runbooks/core/protocol"
import { DEFAULT_SETTINGS, SettingsStore } from "@runbooks/core/settings"
import { DefaultSettings } from "./testIsolation.ts"

// `runbooks test` and `runbooks mcp` run with these settings (`testRun.ts`, `mcp.ts`):
// a person's instruction mode in the app refuses every run, so it must never reach them.

/** One start of the CLI: what `use` gives, with its settings. */
const started = <A>(use: Effect.Effect<A, unknown, SettingsStore | Caller>) =>
  Effect.runPromise(
    use.pipe(Effect.provide(DefaultSettings), Effect.provideService(Caller, { origin: "person" })),
  )

const settingsNow = Effect.gen(function* () {
  return yield* (yield* SettingsStore).get
})

describe("the settings runbooks test and runbooks mcp run with", () => {
  it("are the defaults, instruction mode off among them, read from no file, and a change stays in memory", async () => {
    const seen = await started(
      Effect.gen(function* () {
        const before = yield* settingsNow
        yield* (yield* SettingsStore).change({ instructionMode: true })
        return { before, after: yield* settingsNow }
      }),
    )
    expect(seen.before.settings).toEqual(DEFAULT_SETTINGS)
    expect(seen.before.settings.instructionMode).toBe(false)
    expect(seen.after.settings.instructionMode).toBe(true)
    // The next start reads no file the change could have gone to.
    expect((await started(settingsNow)).settings.instructionMode).toBe(false)
  })
})
