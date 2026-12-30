import { describe, expect, it, spyOn } from "bun:test"
import { Effect, Fiber, Schema, type Scope } from "effect"
import { BlockView } from "@runbooks/core/protocol"
import { dies, fails } from "./fakeMain.ts"
import type { Following } from "./following.ts"
import {
  APPROVAL,
  blockId,
  type Engine,
  heldEngine,
  SESSION,
  SETTLE,
} from "./test-utils/heldMain.ts"
import { quickTimers } from "./test-utils/quickTimers.ts"
import { withCanRun } from "./test-utils/canRun.ts"
quickTimers()

const withEngine = (body: (engine: Engine) => Effect.Effect<void, never, Scope.Scope>) =>
  Effect.runPromise(heldEngine(body))

const run = (following: Following, block: string) =>
  following.act(blockId(block), { _tag: "RunBlock" })
const enter = (following: Following, block: string) =>
  following.enter(blockId(block), { region: "eu" })
const signOut = (following: Following, block: string) =>
  following.act(blockId(block), { _tag: "ActOnCredential", action: { _tag: "SignOut" } })
const stop = (following: Following, block: string) =>
  following.act(blockId(block), { _tag: "CancelBlock" })

const heldSignIns = (following: Following) => Array.from(following.pressed.held.get())

/** Puts an agent's request to change a sign-in's target into the window's view of its block. */
const asksToChangeTarget = (following: Following, block: string) => {
  const view = Schema.decodeUnknownSync(BlockView)(
    withCanRun({
      block,
      tag: "Example",
      class: "credential",
      status: { _tag: "Idle" },
      actions: [],
      outputs: {},
      approval: { approval: APPROVAL, block, action: "ChangeTarget" },
    }),
  )
  spyOn(following.live, "get").mockReturnValue({ blocks: new Map([[view.block, view]]) })
}

describe("the runs the window shows as held by a sign-in", () => {
  it("shows none for a sign-in's action that nothing entered is ahead of", () =>
    withEngine(({ following, sent, ask }) =>
      Effect.gen(function* () {
        yield* ask(signOut(following, "c"))
        yield* ask(enter(following, "config"))
        yield* ask(run(following, "a"))
        yield* SETTLE
        expect(sent()).toEqual(["ActOnCredential c", "SetValues config", "RunBlock a"])
        expect(heldSignIns(following)).toEqual([])
      }),
    ))

  it("shows a Run pressed after an approved sign-in change as held by it", () =>
    withEngine(({ following, sent, ask }) =>
      Effect.gen(function* () {
        asksToChangeTarget(following, "c")
        yield* ask(run(following, "config"))
        yield* ask(following.resolve(blockId("c"), APPROVAL, true))
        yield* ask(run(following, "a"))
        yield* SETTLE
        expect(sent()).toEqual(["RunBlock config", "ResolveApproval", "RunBlock a"])
        expect(heldSignIns(following)).toEqual([[blockId("a"), [blockId("c")]]])
      }),
    ))

  it("shows none for a denied sign-in change", () =>
    withEngine(({ following, sent, ask }) =>
      Effect.gen(function* () {
        asksToChangeTarget(following, "c")
        yield* ask(enter(following, "config"))
        yield* ask(following.resolve(blockId("c"), APPROVAL, false))
        yield* ask(run(following, "a"))
        yield* SETTLE
        expect(sent()).toEqual(["SetValues config", "ResolveApproval", "RunBlock a"])
        expect(heldSignIns(following)).toEqual([])
      }),
    ))

  it("forgets a sign-in's action and a held run once interrupted", () =>
    withEngine(({ following, ask }) =>
      Effect.gen(function* () {
        yield* ask(enter(following, "config"))
        const signingOut = yield* ask(signOut(following, "c"))
        yield* SETTLE
        yield* Fiber.interrupt(signingOut)
        yield* ask(run(following, "a"))
        yield* SETTLE
        expect(heldSignIns(following)).toEqual([])

        yield* ask(signOut(following, "d"))
        const running = yield* ask(run(following, "b"))
        yield* SETTLE
        expect(heldSignIns(following)).toEqual([[blockId("b"), [blockId("d")]]])
        yield* Fiber.interrupt(running)
        expect(heldSignIns(following)).toEqual([])
        expect(following.pressed.get().has(blockId("b"))).toBe(false)
      }),
    ))
})

describe("a Stop that isn't answered yet", () => {
  it("is sent once, and a second press says nothing", () =>
    withEngine(({ following, sent, answer, ask }) =>
      Effect.gen(function* () {
        const first = yield* ask(stop(following, "a"))
        const second = yield* ask(stop(following, "a"))
        yield* ask(stop(following, "b"))
        expect(yield* Fiber.join(second)).toBeUndefined()
        yield* SETTLE
        expect(sent()).toEqual(["CancelBlock a", "CancelBlock b"])

        yield* answer("CancelBlock a", "notRunning")
        expect(yield* Fiber.join(first)).toBe("It wasn't running, so nothing was stopped.")
      }),
    ))

  it("leaves a question's Cancel alone", () =>
    withEngine(({ following, sent, ask }) =>
      Effect.gen(function* () {
        yield* ask(stop(following, "c"))
        yield* ask(following.act(blockId("c"), { _tag: "CancelBlock", subject: "/work/s/infra" }))
        yield* SETTLE
        expect(sent()).toEqual(["CancelBlock c", "CancelBlock c"])
      }),
    ))

  const answeredWith =
    (value: unknown) => (engine: Engine, first: Fiber.Fiber<string | undefined>) =>
      Effect.andThen(engine.answer("CancelBlock a", value), Fiber.join(first))

  it.each([
    ["is answered", answeredWith("cancelled")],
    ["fails", answeredWith(fails({ _tag: "UnknownBlock", session: SESSION, block: "a" }))],
    ["dies", answeredWith(dies({ name: "Error", message: "boom" }))],
    [
      "is interrupted",
      (_: Engine, first: Fiber.Fiber<string | undefined>) => Fiber.interrupt(first),
    ],
  ] as const)("can be sent again once the first %s", (_, end) =>
    withEngine((engine) =>
      Effect.gen(function* () {
        const first = yield* engine.ask(stop(engine.following, "a"))
        yield* SETTLE
        yield* end(engine, first)
        yield* engine.ask(stop(engine.following, "a"))
        yield* SETTLE
        expect(engine.sent()).toEqual(["CancelBlock a", "CancelBlock a"])
      }),
    ),
  )
})
