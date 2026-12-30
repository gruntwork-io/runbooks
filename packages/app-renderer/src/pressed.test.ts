import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Fiber, Schema, type Scope } from "effect"
import { BlockView, type EngineClient, SessionId } from "@runbooks/core/protocol"
import { makeEngineClient } from "./engine.ts"
import { fakeMain } from "./fakeMain.ts"
import { makeLiveStore } from "./live.ts"
import { keepPressed, makePressed, type Pressed } from "./pressed.ts"
import { makeListeners, type Store } from "./store.ts"
import { withCanRun } from "./test-utils/canRun.ts"
import { blockId, SESSION } from "./test-utils/heldMain.ts"

const OTHER = Schema.decodeSync(SessionId)("2b9d6bcd-bbfd-7b2d-9b5d-ab8dfbbd4bed")
const DEPLOY = blockId("deploy")
const AZURE = blockId("azure")

const viewFields = (status: "Idle" | "Running", sequence: number) =>
  withCanRun({
    block: "deploy",
    tag: "Example",
    class: "task",
    status: { _tag: status },
    actions: ["run"],
    outputs: {},
    sequence,
  })
const view = (status: "Idle" | "Running", sequence: number) =>
  Schema.decodeUnknownSync(BlockView)(viewFields(status, sequence))

type Body = Effect.Effect<void, never, Scope.Scope>

const until = <A>(store: Store<A>, done: (value: A) => boolean) =>
  Effect.callback<void>((resume) => {
    const check = () => {
      if (done(store.get())) resume(Effect.void)
    }
    const unsubscribe = store.subscribe(check)
    check()
    return Effect.sync(unsubscribe)
  })

/** An entry and a sign-in's action that stay unanswered, and a run of `deploy` behind them. */
const pressBehindSignIn = Effect.fnUntraced(function* (pressed: Pressed) {
  const answered = yield* Deferred.make<string | undefined>()
  const press = <A>(request: Effect.Effect<A>) =>
    Effect.forkScoped(request, { startImmediately: true })
  yield* press(pressed.held.listed(blockId("config"), "entry", Effect.never))
  yield* press(pressed.held.listed(AZURE, "signIn", Effect.never))
  const run = yield* press(
    pressed.during(DEPLOY, pressed.held.listed(DEPLOY, "run", Deferred.await(answered))),
  )
  return {
    answerRun: Effect.andThen(Deferred.succeed(answered, undefined), Fiber.join(run)),
  }
})

interface Reads {
  readonly asked: (count: number) => Effect.Effect<void>
  /** Waits for that many reads of a block, then answers each. */
  readonly answer: (count: number) => Effect.Effect<void>
}

const withEngine = (body: (engine: EngineClient, reads: Reads) => Body) => {
  const asked: Array<(value: unknown) => void> = []
  const askedMore = makeListeners()
  const main = fakeMain(
    () =>
      new Promise((answer) => {
        asked.push(answer)
        askedMore.notify()
      }),
  )
  const waitFor = (count: number) =>
    until({ get: () => asked.length, subscribe: askedMore.add }, (length) => length >= count)
  const reads: Reads = {
    asked: waitFor,
    answer: (count) =>
      Effect.andThen(
        waitFor(count),
        Effect.sync(() => {
          for (const answer of asked) answer(viewFields("Running", 2))
        }),
      ),
  }
  return Effect.runPromise(
    Effect.scoped(Effect.flatMap(makeEngineClient(main.bridge), (engine) => body(engine, reads))),
  )
}

/** A live view older than what the read gives, which says when it is first listened to. */
const olderView = () => {
  const store = makeLiveStore()
  store.set({ blocks: new Map([["deploy", view("Idle", 1)]]) })
  const listened = Deferred.makeUnsafe<void>()
  const live = {
    ...store,
    subscribe: (listener: () => void) => {
      Deferred.doneUnsafe(listened, Effect.void)
      return store.subscribe(listener)
    },
  }
  return { live, listened: Deferred.await(listened) }
}

const allLetGo = (pressed: Pressed) =>
  Effect.andThen(
    until(pressed.held, (held) => held.size === 0),
    until(pressed, (counts) => counts.size === 0),
  )

describe("the list of presses", () => {
  it.each(["cancel", "reset"] as const)(
    "names the sign-in a run waits for still, once a %s of the run is answered",
    (kind) =>
      withEngine((engine) =>
        Effect.gen(function* () {
          const pressed = makePressed(engine, SESSION)
          yield* pressBehindSignIn(pressed)
          yield* pressed.held.listed(DEPLOY, kind, Effect.void)
          expect([...pressed.held.get()]).toEqual([[DEPLOY, [AZURE]]])
        }),
      ),
  )

  it("holds an answered run until the drawn view shows what the engine holds", () =>
    withEngine((engine, reads) =>
      Effect.gen(function* () {
        const pressed = makePressed(engine, SESSION)
        const { live, listened } = olderView()
        pressed.drawnFrom(live)
        const { answerRun } = yield* pressBehindSignIn(pressed)
        yield* answerRun
        yield* reads.answer(2)
        yield* listened
        yield* Effect.yieldNow
        expect(pressed.held.get().has(DEPLOY)).toBe(true)
        expect(pressed.get().get(DEPLOY)).toBe(1)
        live.set({ blocks: new Map([["deploy", view("Running", 2)]]) })
        yield* allLetGo(pressed)
      }),
    ))

  it("lets go of a run answered while its session isn't drawn", () =>
    withEngine((engine, reads) =>
      Effect.gen(function* () {
        const pressed = makePressed(engine, SESSION)
        const leave = pressed.drawnFrom(olderView().live)
        const { answerRun } = yield* pressBehindSignIn(pressed)
        leave()
        yield* answerRun
        yield* reads.answer(1)
        yield* allLetGo(pressed)
      }),
    ))

  it.each(["its read", "its wait for the view"])(
    "lets go of a run whose session is left during %s",
    (during) =>
      withEngine((engine, reads) =>
        Effect.gen(function* () {
          const pressed = makePressed(engine, SESSION)
          const { live, listened } = olderView()
          const leave = pressed.drawnFrom(live)
          const { answerRun } = yield* pressBehindSignIn(pressed)
          yield* answerRun
          if (during === "its read") {
            yield* reads.asked(2)
            leave()
            yield* reads.answer(2)
          } else {
            yield* reads.answer(2)
            yield* listened
            yield* Effect.yieldNow
            leave()
          }
          yield* allLetGo(pressed)
        }),
      ),
  )

  it("is the same for a session while a press of it is unanswered, and new once none is", () =>
    withEngine((engine) =>
      Effect.gen(function* () {
        const pressedIn = keepPressed(engine)
        const first = pressedIn(SESSION)
        const answered = yield* Deferred.make<void>()
        const entry = yield* Effect.forkScoped(
          first.held.listed(DEPLOY, "entry", Deferred.await(answered)),
          { startImmediately: true },
        )
        pressedIn(OTHER)
        expect(pressedIn(SESSION)).toBe(first)
        yield* Deferred.succeed(answered, undefined)
        yield* Fiber.join(entry)
        pressedIn(OTHER)
        expect(pressedIn(SESSION)).not.toBe(first)
      }),
    ))

  it("knows a Stop that isn't answered when its session is drawn again", () =>
    withEngine((engine) =>
      Effect.gen(function* () {
        const pressedIn = keepPressed(engine)
        const first = pressedIn(SESSION)
        const answered = yield* Deferred.make<void>()
        const stop = yield* Effect.forkScoped(
          first.held.listed(DEPLOY, "cancel", Deferred.await(answered)),
          { startImmediately: true },
        )
        pressedIn(OTHER)
        expect(pressedIn(SESSION).held.stopping(DEPLOY)).toBe(true)
        yield* Deferred.succeed(answered, undefined)
        yield* Fiber.join(stop)
        expect(first.held.stopping(DEPLOY)).toBe(false)
      }),
    ))
})
