/**
 * A read of a block's view data lands only if the block still asks for the
 * ask it was started for (`ViewDataAsk.token`), not merely for the same
 * read (`ViewDataAsk.key`): a reset asks again for the same key, and a read
 * that ends between that step and the interruption of the read it replaces
 * must not show what the block read before the reset.
 *
 * The step that asks again takes the session's `persist` before it starts
 * the new read, and the old read's own step needs no lock: so a read that
 * ends while that save runs lands first, unless its token is checked.
 */
import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { BoilerplateRenderer } from "../services/BoilerplateRenderer.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestGitClient } from "../test-utils/TestLayer.ts"
import { makeHold, memorySessionDatabase } from "../test-utils/TestSessionDatabase.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { Engine } from "./engine.ts"
import { Caller, type ViewDataView } from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const RENDER = ['<Render id="r" file="out.txt">', "```hcl", "hello", "```", "</Render>"].join("\n")

/** The text a toy render's view data holds, if it is a `Read`. */
const textOf = (got: ViewDataView | undefined): unknown =>
  got?._tag === "Read" && typeof got.data === "object" && got.data !== null && "text" in got.data
    ? got.data["text"]
    : got?._tag

describe("a read of a block's view data that ends while a reset persists", () => {
  it("is never shown, and the reset's own read runs: the block asks again for the same read, so only its token tells the two apart", async () => {
    const database = memorySessionDatabase()
    /** Each render waits for its own latch: the first until the test says, the second too. */
    const first = Deferred.makeUnsafe<void>()
    const second = Deferred.makeUnsafe<void>()
    const latches = [first, second]
    let renders = 0
    const shown = await Effect.runPromise(
      Effect.gen(function* () {
        const engine = yield* Engine
        const opened = yield* engine.openSession({ path: RUNBOOK })
        if (opened._tag !== "Opened") throw new Error("The runbook did not open.")
        const { session, trust } = opened.session
        const block = { session, block: Schema.decodeSync(BlockId)("r") }
        const viewData = Effect.map(
          engine.getSession({ session }),
          (got) => got.shown.find((one) => one.index === 0)?.viewData,
        )
        const until = (done: () => boolean) =>
          Effect.gen(function* () {
            for (let tries = 0; !done(); tries++) {
              if (tries === 5_000) return yield* Effect.die(new Error("It never came."))
              yield* Effect.sleep("1 millis")
            }
          })
        yield* engine.trustSession({ session, hash: trust.hash })
        // The first read is under way, and the block has a done run for the reset to delete.
        yield* until(() => renders === 1)
        expect((yield* engine.runBlock(block))._tag).toBe("Started")
        yield* engine.waitForBlock({ ...block, timeoutMillis: 5_000 })
        // The reset's step has asked again, and its save, which comes before it starts the read, waits.
        const saving = makeHold()
        database.holding.set("deleteEvent", saving)
        const resetting = yield* Effect.forkChild(engine.resetBlock(block))
        yield* Deferred.await(saving.reached)
        // The first read ends now: it is for the ask the reset replaced.
        yield* Deferred.succeed(first, undefined)
        yield* Effect.sleep("100 millis")
        // What it read before the reset is not shown while the reset still saves.
        const during = yield* viewData
        // The save goes on before this asserts, so a failure ends the test at once, not at its timeout.
        yield* Deferred.succeed(saving.release, undefined)
        expect(textOf(during)).toBe("Reading")
        yield* Fiber.join(resetting)
        // The reset's read starts, and is the one the block shows.
        yield* until(() => renders === 2)
        yield* Deferred.succeed(second, undefined)
        let after = yield* viewData
        for (let tries = 0; textOf(after) !== "render #2" && tries < 2_000; tries++) {
          yield* Effect.sleep("1 millis")
          after = yield* viewData
        }
        return { during: textOf(during), after: textOf(after), renders }
      }).pipe(
        Effect.provide(
          Engine.layer({
            registry: TOY_REGISTRY,
            appVersion: "0.31.0",
            workingFolders: "/work",
            stateFolders: "/state",
            processEnvironment: {},
          }),
        ),
        Effect.provide(testCredentialProviders({}, [])),
        Effect.provide(testSettingsStore({})),
        Effect.provide(testSessionStore({ database })),
        Effect.provide(makeTestGitClient()),
        Effect.provide(
          Layer.succeed(BoilerplateRenderer, {
            renderFile: () => Effect.die("a read renders within its bounds"),
            renderFileStrict: () => Effect.die("a read renders within its bounds"),
            renderPreview: () =>
              Effect.gen(function* () {
                const mine = renders++
                yield* Deferred.await(latches[mine] ?? Deferred.makeUnsafe<void>())
                const text = `render #${mine + 1}`
                return { text, length: text.length }
              }),
            renderTemplate: () => Effect.die("a read renders no folder"),
          }),
        ),
        Effect.provide(Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: RENDER }))),
        Effect.provideService(Caller, { origin: "person" }),
      ),
    )
    // What it read before the reset is not shown after it, and it reads again.
    expect(shown).toEqual({ during: "Reading", after: "render #2", renders: 2 })
  })
})
