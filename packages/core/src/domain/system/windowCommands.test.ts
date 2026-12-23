import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Scope, Stream } from "effect"
import {
  APP_COMMANDS,
  APP_COMMANDS_HELD,
  type AppCommand,
  WINDOW_COMMANDS,
  WINDOW_COMMANDS_HELD,
  type WindowCommand,
} from "../../engine/protocol.ts"
import { type CommandRelay, makeAppCommandRelay, makeWindowCommandRelay } from "./windowCommands.ts"

const settle = Effect.gen(function* () {
  for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow
})

const watching = (relay: CommandRelay<WindowCommand>, reading?: Deferred.Deferred<void>) =>
  Effect.gen(function* () {
    const heard: WindowCommand[] = []
    const fiber = yield* Stream.runForEach(relay.watch, ({ command }) =>
      Effect.suspend(() => {
        heard.push(command)
        return heard.length === 1 && reading !== undefined ? Deferred.await(reading) : Effect.void
      }),
    ).pipe(Effect.forkScoped)
    return { heard, fiber }
  })

const untilHeard = (
  relay: CommandRelay<WindowCommand>,
  heard: ReadonlyArray<WindowCommand>,
  probe: WindowCommand,
) =>
  Effect.gen(function* () {
    while (heard.length === 0) {
      yield* relay.send(probe)
      yield* settle
    }
  })

describe("the window command relay", () => {
  it("gives every watch each command a person sends, once and in order", async () => {
    const heard = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const relay = yield* makeWindowCommandRelay
          const one = yield* watching(relay)
          const two = yield* watching(relay)
          yield* untilHeard(relay, one.heard, "find")
          yield* untilHeard(relay, two.heard, "find")
          one.heard.length = 0
          two.heard.length = 0
          for (const command of WINDOW_COMMANDS) yield* relay.send(command)
          yield* settle
          return [one.heard, two.heard]
        }),
      ),
    )
    expect(heard).toEqual([[...WINDOW_COMMANDS], [...WINDOW_COMMANDS]])
  })

  it("keeps, for a watch that falls behind, the latest it holds, in the order sent", async () => {
    const sent = Array.from(
      { length: WINDOW_COMMANDS_HELD + 4 },
      (_, at) => WINDOW_COMMANDS[at % WINDOW_COMMANDS.length]!,
    )
    const heard = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const relay = yield* makeWindowCommandRelay
          const reading = yield* Deferred.make<void>()
          const watch = yield* watching(relay, reading)
          yield* untilHeard(relay, watch.heard, "preferences")
          for (const command of sent) yield* relay.send(command)
          yield* Deferred.succeed(reading, undefined)
          while (watch.heard.length < 1 + WINDOW_COMMANDS_HELD) yield* Effect.yieldNow
          yield* settle
          return watch.heard
        }),
      ),
    )
    expect(heard).toEqual(["preferences", ...sent.slice(-WINDOW_COMMANDS_HELD)])
  })

  it("keeps nothing for a watch opened after it was sent", async () => {
    const heard = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const relay = yield* makeWindowCommandRelay
          yield* relay.send("find")
          const watch = yield* watching(relay)
          yield* untilHeard(relay, watch.heard, "commandPalette")
          return watch.heard[0]
        }),
      ),
    )
    expect(heard).toBe("commandPalette")
  })

  it("ends every watch when its scope closes", async () => {
    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make()
        const relay = yield* makeWindowCommandRelay.pipe(Scope.provide(scope))
        const watch = yield* watching(relay).pipe(Scope.provide(yield* Scope.make()))
        yield* untilHeard(relay, watch.heard, "find")
        yield* Scope.close(scope, Exit.void)
        return yield* Fiber.await(watch.fiber)
      }),
    )
    expect(exit).toEqual(Exit.void)
  })
})

describe("the app command relay", () => {
  it("gives a watch each command sent", async () => {
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const relay = yield* makeAppCommandRelay
          const heard: string[] = []
          yield* Stream.runForEach(relay.watch, ({ command }) =>
            Effect.sync(() => heard.push(command)),
          ).pipe(Effect.forkScoped)
          while (heard.length === 0) {
            yield* relay.send("openRunbook")
            yield* settle
          }
          heard.length = 0
          for (const command of APP_COMMANDS) yield* relay.send(command)
          yield* settle
          return heard
        }),
      ),
    )
    expect(result).toEqual([...APP_COMMANDS])
  })

  it("keeps, for a watch that falls behind, the latest APP_COMMANDS_HELD it holds, in the order sent", async () => {
    const sent = Array.from(
      { length: APP_COMMANDS_HELD + 4 },
      (_, at) => APP_COMMANDS[at % APP_COMMANDS.length]!,
    )
    const heard = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const relay = yield* makeAppCommandRelay
          const reading = yield* Deferred.make<void>()
          const watched: AppCommand[] = []
          yield* Stream.runForEach(relay.watch, ({ command }) =>
            Effect.suspend(() => {
              watched.push(command)
              return watched.length === 1 ? Deferred.await(reading) : Effect.void
            }),
          ).pipe(Effect.forkScoped)
          while (watched.length === 0) {
            yield* relay.send("openRunbook")
            yield* settle
          }
          for (const command of sent) yield* relay.send(command)
          yield* Deferred.succeed(reading, undefined)
          for (let turn = 0; turn < 1_000 && watched.length < 1 + APP_COMMANDS_HELD; turn++)
            yield* Effect.yieldNow
          yield* settle
          return watched
        }),
      ),
    )
    expect(APP_COMMANDS_HELD).toBe(16)
    expect(heard).toEqual(["openRunbook", ...sent.slice(-APP_COMMANDS_HELD)])
  })
})
