import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Scope, Stream } from "effect"
import {
  APP_COMMANDS,
  APP_COMMANDS_HELD,
  type AppCommand,
  Caller,
  Forbidden,
  type Origin,
  WINDOW_COMMANDS,
  WINDOW_COMMANDS_HELD,
  type WindowCommand,
} from "../../engine/protocol.ts"
import {
  makeAppCommandRelay,
  makeWindowCommandRelay,
  type WindowCommandRelay,
} from "./windowCommands.ts"

const as = (origin: Origin) => Effect.provideService(Caller, { origin })

/** Lets every fiber that can go on run. */
const settle = Effect.gen(function* () {
  for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow
})

/**
 * A person's watch of `relay`, which records each command it hears in
 * `heard`. Once it hears its first, it stops reading until `reading` is
 * done, when one is given.
 */
const watching = (relay: WindowCommandRelay, reading?: Deferred.Deferred<void>) =>
  Effect.gen(function* () {
    const heard: WindowCommand[] = []
    const fiber = yield* Stream.runForEach(relay.watch, ({ command }) =>
      Effect.suspend(() => {
        heard.push(command)
        return heard.length === 1 && reading !== undefined ? Deferred.await(reading) : Effect.void
      }),
    ).pipe(as("person"), Effect.forkScoped)
    return { heard, fiber }
  })

/** Sends `probe` until the watch hears it: the watch is then open. */
const untilHeard = (
  relay: WindowCommandRelay,
  heard: ReadonlyArray<WindowCommand>,
  probe: WindowCommand,
) =>
  Effect.gen(function* () {
    while (heard.length === 0) {
      yield* relay.send(probe).pipe(as("person"))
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
          for (const command of WINDOW_COMMANDS) yield* relay.send(command).pipe(as("person"))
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
          for (const command of sent) yield* relay.send(command).pipe(as("person"))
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
          yield* relay.send("find").pipe(as("person"))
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

  it("refuses an agent both, as personOnly", async () => {
    const refused = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const relay = yield* makeWindowCommandRelay
          return [
            yield* Effect.flip(relay.send("find").pipe(as("agent"))),
            yield* Effect.flip(Stream.runCollect(relay.watch).pipe(as("agent"))),
          ]
        }),
      ),
    )
    expect(refused).toEqual([
      new Forbidden({ command: "SendWindowCommand", origin: "agent", reason: "personOnly" }),
      new Forbidden({ command: "WatchWindowCommands", origin: "agent", reason: "personOnly" }),
    ])
  })
})

describe("the app command relay", () => {
  it("gives a watch each command a person sends, and refuses an agent both, as personOnly", async () => {
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const relay = yield* makeAppCommandRelay
          const heard: string[] = []
          yield* Stream.runForEach(relay.watch, ({ command }) =>
            Effect.sync(() => heard.push(command)),
          ).pipe(as("person"), Effect.forkScoped)
          while (heard.length === 0) {
            yield* relay.send("openRunbook").pipe(as("person"))
            yield* settle
          }
          heard.length = 0
          for (const command of APP_COMMANDS) yield* relay.send(command).pipe(as("person"))
          yield* settle
          return {
            heard,
            refused: [
              yield* Effect.flip(relay.send("installCli").pipe(as("agent"))),
              yield* Effect.flip(Stream.runCollect(relay.watch).pipe(as("agent"))),
            ],
          }
        }),
      ),
    )
    expect(result.heard).toEqual([...APP_COMMANDS])
    expect(result.refused).toEqual([
      new Forbidden({ command: "SendAppCommand", origin: "agent", reason: "personOnly" }),
      new Forbidden({ command: "WatchAppCommands", origin: "agent", reason: "personOnly" }),
    ])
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
          // Once it hears its first, it stops reading until `reading` is done.
          yield* Stream.runForEach(relay.watch, ({ command }) =>
            Effect.suspend(() => {
              watched.push(command)
              return watched.length === 1 ? Deferred.await(reading) : Effect.void
            }),
          ).pipe(as("person"), Effect.forkScoped)
          while (watched.length === 0) {
            yield* relay.send("openRunbook").pipe(as("person"))
            yield* settle
          }
          for (const command of sent) yield* relay.send(command).pipe(as("person"))
          yield* Deferred.succeed(reading, undefined)
          // A bounded wait: a relay that holds fewer fails below, not by timing out.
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
