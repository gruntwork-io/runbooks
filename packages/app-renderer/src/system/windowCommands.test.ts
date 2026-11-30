import { describe, expect, it } from "bun:test"
import { Effect, Exit, Fiber } from "effect"
import { makeEngineClient } from "../engine.ts"
import { type FakeMain, fails, fakeMain } from "../fakeMain.ts"
import { followWindowCommands } from "./windowCommands.ts"

const WATCH = "WatchWindowCommands"

/** Waits a turn at a time until `done`, as main's answers arrive on later turns. */
const until = (done: () => boolean) =>
  Effect.gen(function* () {
    while (!done()) yield* Effect.sleep(1)
  })

/**
 * Follows the window commands `main` sends, with a `run` that records
 * each, until `act` is done, which `following` is given; gives what it ran.
 */
const following = (
  act: (
    main: FakeMain,
    ran: ReadonlyArray<string>,
    following: Fiber.Fiber<void>,
  ) => Effect.Effect<void>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const main = fakeMain(() => undefined, new Set([WATCH]))
        const client = yield* makeEngineClient(main.bridge)
        const ran: string[] = []
        const fiber = yield* Effect.forkScoped(
          followWindowCommands(client, (command) => ran.push(command)),
        )
        yield* until(() => main.asked.some(({ tag }) => tag === WATCH))
        yield* act(main, ran, fiber)
        return ran
      }),
    ).pipe(Effect.timeout("2 seconds")),
  )

describe("following the window commands main sends", () => {
  it("runs each, in the order main sent them", async () => {
    const ran = await following((main, running) =>
      Effect.gen(function* () {
        main.stream(WATCH, [{ command: "find" }, { command: "customCa" }])
        main.stream(WATCH, [{ command: "commandPalette" }])
        yield* until(() => running.length === 3)
      }),
    )
    expect(ran).toEqual(["find", "customCa", "commandPalette"])
  })

  it("ends, running nothing, when main fails the watch, as a refusal does", async () => {
    let ended: Exit.Exit<void> | undefined
    const ran = await following((main, _ran, fiber) =>
      Effect.gen(function* () {
        main.end(
          WATCH,
          fails({ _tag: "Forbidden", command: WATCH, origin: "agent", reason: "personOnly" }),
        )
        ended = yield* Fiber.await(fiber)
      }),
    )
    expect(ended).toEqual(Exit.void)
    expect(ran).toEqual([])
  })

  it("ends when main ends the watch, as the engine stopping does", async () => {
    let ended: Exit.Exit<void> | undefined
    await following((main, _ran, fiber) =>
      Effect.gen(function* () {
        main.end(WATCH)
        ended = yield* Fiber.await(fiber)
      }),
    )
    expect(ended).toEqual(Exit.void)
  })

  it("runs nothing main sends once unmounting interrupts it", async () => {
    const ran = await following((main, running, fiber) =>
      Effect.gen(function* () {
        main.stream(WATCH, [{ command: "find" }])
        yield* until(() => running.length === 1)
        yield* Fiber.interrupt(fiber)
        main.stream(WATCH, [{ command: "customCa" }])
        yield* Effect.sleep(20)
      }),
    )
    expect(ran).toEqual(["find"])
  })
})
