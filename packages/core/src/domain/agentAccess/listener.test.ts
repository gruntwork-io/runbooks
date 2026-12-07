import { describe, expect, it } from "bun:test"
import {
  Context,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Queue,
  Schema,
  Scope,
  Stream,
} from "effect"
import { TestClock } from "effect/testing"
import { BlockId } from "@runbooks/blocks-core/contract"
import { Engine } from "../../engine/engine.ts"
import { EngineHandlers } from "../../engine/handlers.ts"
import { makeInProcessClient } from "../../engine/inProcess.ts"
import {
  type AgentAccessState,
  type AgentAction,
  type AgentListenerView,
  Forbidden,
  type SettingsChange,
  UnknownBlock,
} from "../../engine/protocol.ts"
import { testCredentialProviders } from "../../test-utils/TestCredentialProviders.ts"
import { makeTestFileSystem } from "../../test-utils/TestFileSystem.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../../test-utils/TestLayer.ts"
import { testSessionStore } from "../../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY } from "../../test-utils/toyRegistry.ts"
import { ACTIVE_FOR, AgentListener, NOT_LISTENING } from "./listener.ts"

// Agent access: the store the app's listener sets and the engine's agent
// access check tells of each agent command, and a person's client of the
// engine following it (WatchAgentListener), with the store and without
// one, as the CLI's engine is.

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

const RUNBOOK = "/rb/runbook.mdx"
const RUNBOOK_TEXT = [
  '<Form id="config">',
  "```yaml",
  "- name: region",
  "  type: string",
  "```",
  "</Form>",
  '<Run id="greet" command="greet" />',
].join("\n\n")
const blockId = Schema.decodeSync(BlockId)
const RAN_GREET: AgentAction = { command: "RunBlock", block: blockId("greet") }

/**
 * The engine, served by `EngineHandlers` as an entry point serves it, with
 * no listener of its own, for a folder that holds the runbook above, with
 * the settings a person set.
 */
const servedWith = (settings: SettingsChange) =>
  EngineHandlers.pipe(
    Layer.provideMerge(
      Engine.layer({
        registry: TOY_REGISTRY,
        appVersion: "0.31.0",
        workingFolders: "/work",
        stateFolders: "/state",
        processEnvironment: {},
      }),
    ),
    Layer.provideMerge(testSettingsStore(settings)),
    Layer.provideMerge(makeTestBoilerplate()),
    Layer.provideMerge(makeTestGitClient()),
    Layer.provide(testCredentialProviders({}, [])),
    Layer.provide(testSessionStore()),
    Layer.provide(makeTestFileSystem({ [RUNBOOK]: RUNBOOK_TEXT })),
  )
const served = servedWith({})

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

  it("says an agent is acting for two minutes after its last command, keeping what it last did", async () => {
    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* AgentListener
        const pull = yield* Stream.toPull(store.watch)
        const next = Effect.map(pull, (states) => [...states].at(-1))
        const states = [yield* next]
        yield* store.seen(undefined)
        states.push(yield* next)
        yield* store.seen(RAN_GREET)
        states.push(yield* next)
        // A moment before two minutes pass, it is still acting.
        yield* TestClock.adjust(Duration.toMillis(ACTIVE_FOR) - 1)
        yield* store.set(LISTENING)
        states.push(yield* next)
        yield* TestClock.adjust(1)
        states.push(yield* next)
        // A later command: acting again, with what it last did kept.
        yield* TestClock.adjust(Duration.minutes(1))
        yield* store.seen(undefined)
        states.push(yield* next)
        // Each command starts the two minutes again.
        yield* TestClock.adjust(Duration.minutes(1))
        yield* store.seen(undefined)
        states.push(yield* next)
        yield* TestClock.adjust(Duration.seconds(90))
        yield* store.set(CANNOT_LISTEN)
        states.push(yield* next)
        yield* TestClock.adjust(Duration.seconds(30))
        states.push(yield* next)
        return states
      }).pipe(
        Effect.scoped,
        Effect.provide(AgentListener.layer),
        Effect.provide(TestClock.layer()),
      ),
    )
    const ran = { lastAction: RAN_GREET }
    expect(seen).toEqual([
      quiet(NOT_LISTENING),
      { listener: NOT_LISTENING, agent: { lastAction: null } },
      { listener: NOT_LISTENING, agent: ran },
      { listener: LISTENING, agent: ran },
      quiet(LISTENING),
      { listener: LISTENING, agent: ran },
      { listener: LISTENING, agent: ran },
      { listener: CANNOT_LISTEN, agent: ran },
      quiet(CANNOT_LISTEN),
    ])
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

describe("an agent's commands, as the engine tells the store", () => {
  /** Agent access as the store has it now. */
  const now = Effect.gen(function* () {
    const { watch } = yield* AgentListener
    return Option.getOrThrow(yield* Stream.runHead(watch))
  })

  it("says an agent is acting, and what it last did: a command and a block, nothing else it sent", async () => {
    const SECRET = "eu-hunter2-value"
    const states = await run(
      Effect.gen(function* () {
        const person = yield* makeInProcessClient("person")
        const agent = yield* makeInProcessClient("agent")
        const opened = yield* person.OpenSession({ path: RUNBOOK })
        if (opened._tag !== "Opened") throw new Error("the runbook did not open")
        const session = opened.session.session
        // A person's commands are not an agent's.
        const taken = [yield* now]
        yield* agent.ListSessions()
        taken.push(yield* now)
        yield* agent.SetValues({ session, block: blockId("config"), values: { region: SECRET } })
        taken.push(yield* now)
        // A command the engine does not take is not what the agent did.
        const unknown = yield* Effect.flip(
          agent.RunBlock({ session, block: blockId("not-a-block-7f3") }),
        )
        expect(unknown).toBeInstanceOf(UnknownBlock)
        taken.push(yield* now)
        yield* agent.GetBlock({ session, block: blockId("greet") })
        taken.push(yield* now)
        yield* agent.OpenSession({ path: RUNBOOK })
        taken.push(yield* now)
        return taken
      }).pipe(Effect.provide(servedWith({ agentAccess: true }))),
    )
    const filledIn = { lastAction: { command: "SetValues", block: blockId("config") } } as const
    expect(states.map(({ agent }) => agent)).toEqual([
      null,
      { lastAction: null },
      filledIn,
      filledIn,
      filledIn,
      { lastAction: { command: "OpenSession", block: null } },
    ])
    // Not the value, the block it doesn't have, or the path.
    const said = JSON.stringify(states)
    for (const sent of [SECRET, "not-a-block-7f3", RUNBOOK]) expect(said).not.toContain(sent)
  })

  it("refuses an agent that follows agent access, as personOnly, even with access on", async () => {
    const refused = await run(
      Effect.gen(function* () {
        const agent = yield* makeInProcessClient("agent")
        return yield* Effect.flip(Stream.runHead(agent.WatchAgentListener()))
      }).pipe(Effect.provide(servedWith({ agentAccess: true }))),
    )
    expect(refused).toEqual(
      new Forbidden({ command: "WatchAgentListener", origin: "agent", reason: "personOnly" }),
    )
  })

  it("hears nothing of an agent's command while access is off", async () => {
    const state = await run(
      Effect.gen(function* () {
        const agent = yield* makeInProcessClient("agent")
        expect(yield* Effect.flip(agent.ListSessions())).toBeInstanceOf(Forbidden)
        return yield* now
      }).pipe(Effect.provide(served)),
    )
    expect(state).toEqual(quiet(NOT_LISTENING))
  })
})
