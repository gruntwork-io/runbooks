import { describe, expect, it } from "bun:test"
import { Context, Effect, Exit, Fiber, Layer, Option, Queue, Scope, Stream } from "effect"
import { Engine } from "../../engine/engine.ts"
import { EngineHandlers } from "../../engine/handlers.ts"
import { makeInProcessClient } from "../../engine/inProcess.ts"
import type { AgentAccessState, AgentListenerView } from "../../engine/protocol.ts"
import { testCredentialProviders } from "../../test-utils/TestCredentialProviders.ts"
import { makeTestFileSystem } from "../../test-utils/TestFileSystem.ts"
import { makeTestBoilerplate } from "../../test-utils/TestLayer.ts"
import { testSessionStore } from "../../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY } from "../../test-utils/toyRegistry.ts"
import { AgentListener, NOT_LISTENING } from "./listener.ts"

// Where agents reach the app: the store the app's listener sets, and a
// person's client of the engine following it (WatchAgentListener), with
// the store and without one, as the CLI's engine is.

const LISTENING: AgentListenerView = {
  _tag: "Listening",
  url: "http://127.0.0.1:47821/mcp",
  headersFile: "/data/agent-mcp-headers.json",
}
const CANNOT_LISTEN: AgentListenerView = {
  _tag: "CannotListen",
  reason: "listen EADDRINUSE: address already in use 127.0.0.1:47821",
}

/** Agent access with the listener at `listener`, and no agent acting. */
const quiet = (listener: AgentListenerView): AgentAccessState => ({ listener, agent: null })

/** The engine, served by `EngineHandlers` as an entry point serves it, with no listener of its own. */
const served = EngineHandlers.pipe(
  Layer.provideMerge(
    Engine.layer({
      registry: TOY_REGISTRY,
      appVersion: "0.31.0",
      workingFolders: "/work",
      stateFolders: "/state",
      processEnvironment: {},
    }),
  ),
  Layer.provideMerge(testSettingsStore()),
  Layer.provideMerge(makeTestBoilerplate()),
  Layer.provide(testCredentialProviders({}, [])),
  Layer.provide(testSessionStore()),
  Layer.provide(makeTestFileSystem({})),
)

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | AgentListener>) =>
  Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide(AgentListener.layer)))

describe("the agent listener's store", () => {
  it("shows a watcher where agents reach the app now, then the latest after each change", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const listener = yield* AgentListener
        const pull = yield* Stream.toPull(listener.watch)
        const views: AgentAccessState[] = [...(yield* pull)]
        yield* listener.set(LISTENING)
        views.push(...(yield* pull))
        // Two changes before the watcher reads again: it gets the latest once.
        yield* listener.set(NOT_LISTENING)
        yield* listener.set(CANNOT_LISTEN)
        views.push(...(yield* pull))
        // And no more until the next change: it holds one wake, not one for each.
        expect(Option.isNone(yield* Effect.timeoutOption(pull, "50 millis"))).toBe(true)
        return views
      }),
    )
    expect(seen).toEqual([NOT_LISTENING, LISTENING, CANNOT_LISTEN].map(quiet))
  })

  it("ends each watch when the store closes, so a watcher does not wait forever", async () => {
    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        const storeScope = yield* Scope.make()
        const context = yield* Layer.buildWithScope(AgentListener.layer, storeScope)
        const watcher = yield* Effect.forkChild(
          Stream.runCollect(Context.get(context, AgentListener).watch),
          { startImmediately: true },
        )
        yield* Scope.close(storeScope, Exit.void)
        return yield* Fiber.join(watcher).pipe(Effect.timeout("1 second"))
      }),
    )
    expect(seen).toEqual([quiet(NOT_LISTENING)])
  })
})

describe("following where agents reach the app through the engine", () => {
  it("gives what the app's listener sets, in order", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const listener = yield* AgentListener
        const person = yield* makeInProcessClient("person")
        const watched = yield* person.WatchAgentListener(undefined, { asQueue: true })
        const views = [yield* Queue.take(watched)]
        yield* listener.set(LISTENING)
        views.push(yield* Queue.take(watched))
        yield* listener.set(CANNOT_LISTEN)
        views.push(yield* Queue.take(watched))
        return views
      }).pipe(Effect.provide(served)),
    )
    expect(seen).toEqual([NOT_LISTENING, LISTENING, CANNOT_LISTEN].map(quiet))
  })

  it("is never listening on an engine with no listener, as the CLI's, and the watch stays open", async () => {
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const person = yield* makeInProcessClient("person")
          const watched = yield* person.WatchAgentListener(undefined, { asQueue: true })
          const first = yield* Queue.take(watched)
          const next = yield* Effect.timeoutOption(Queue.take(watched), "50 millis")
          return { first, next }
        }),
      ).pipe(Effect.provide(served)),
    )
    expect(seen.first).toEqual(quiet(NOT_LISTENING))
    // Neither a second view nor the stream's end.
    expect(Option.isNone(seen.next)).toBe(true)
  })
})
