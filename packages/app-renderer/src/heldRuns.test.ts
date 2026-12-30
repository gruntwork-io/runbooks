import { describe, expect, it, spyOn } from "bun:test"
import { Effect, Fiber, Schema, type Scope } from "effect"
import { BlockView } from "@runbooks/core/protocol"
import type { Following } from "./following.ts"
import { APPROVAL, blockId, type Engine, heldEngine, SETTLE } from "./test-utils/heldMain.ts"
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
