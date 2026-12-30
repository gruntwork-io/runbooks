import { describe, expect, it } from "bun:test"
import { Effect, Fiber, Schema, type Scope } from "effect"
import { BlockView, NextFilesVersion, TickKey } from "@runbooks/core/protocol"
import { fails } from "./fakeMain.ts"
import { type Following, STOPPED_LINE } from "./following.ts"
import type { makeLiveStore } from "./live.ts"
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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const withEngine = (body: (engine: Engine) => Effect.Effect<void, never, Scope.Scope>) =>
  Effect.runPromise(heldEngine(body))

const run = (following: Following, block: string) =>
  following.act(blockId(block), { _tag: "RunBlock" })
const stop = (following: Following, block: string) =>
  following.act(blockId(block), { _tag: "CancelBlock" })
const enter = (following: Following, block: string) =>
  following.enter(blockId(block), { region: "eu" })
const reset = (following: Following, block: string) =>
  following.act(blockId(block), { _tag: "ResetBlock" })

type Action = Extract<
  Parameters<Following["act"]>[1],
  { readonly _tag: "ActOnCredential" }
>["action"]
const signIn = (following: Following, block: string, action: Action = { _tag: "SignOut" }) =>
  following.act(blockId(block), { _tag: "ActOnCredential", action })

const ACTIONS: ReadonlyArray<readonly [string, Action]> = [
  ["a sign-out", { _tag: "SignOut" }],
  ["another target", { _tag: "ChangeTarget", level: "tenant" }],
  ["a new sign-in", { _tag: "SignIn", method: "sso", fields: {} }],
]

const accept = (following: Following, block: string) =>
  following.act(blockId(block), {
    _tag: "AcceptNextFiles",
    nextFilesVersion: Schema.decodeSync(NextFilesVersion)("0".repeat(32)),
    files: ["out.txt"],
  })

type Press = (
  following: Following,
  told: (line: string | undefined) => void,
) => Effect.Effect<string | undefined>

const RUNS: ReadonlyArray<readonly [string, string, Press]> = [
  ["a Run", "RunBlock a", (following) => run(following, "a")],
  [
    "an approval",
    "ResolveApproval",
    (following, told) => following.resolve(blockId("a"), APPROVAL, true, told),
  ],
  ["accepted changes", "AcceptNextFiles a", (following) => accept(following, "a")],
]

const heldSignIns = (following: Following) => Array.from(following.pressed.held.get())

/** Puts an agent's request into the window's view of a block. */
const asks = (following: Following, block: string, action: string) => {
  const credential = action !== "run" && action !== "cancel" && action !== "reset"
  const view = Schema.decodeUnknownSync(BlockView)(
    withCanRun({
      block,
      tag: "Example",
      class: credential ? "credential" : "task",
      status: { _tag: "Idle" },
      actions: [],
      outputs: {},
      approval: { approval: APPROVAL, block, action },
    }),
  )
  const live = following.live as ReturnType<typeof makeLiveStore>
  live.set({ blocks: new Map([[view.block, view]]) })
}

describe("what a request of the window waits for", () => {
  it("sends nothing on another step behind a run that isn't answered", () =>
    withEngine(({ following, sent, ask }) =>
      Effect.gen(function* () {
        for (const request of [
          run(following, "a"),
          stop(following, "a"),
          following.act(blockId("b"), { _tag: "ResetBlock" }),
          stop(following, "c"),
          following.resolve(blockId("g"), APPROVAL, true),
          run(following, "h"),
          enter(following, "d"),
          following.enterOutput(blockId("e"), { block: blockId("a"), key: "region" }, "eu"),
          following.markDone(blockId("f"), true),
          following.tick(Schema.decodeSync(TickKey)("0123456789abcdef"), true),
        ] as ReadonlyArray<Effect.Effect<unknown>>)
          yield* ask(request)
        yield* SETTLE
        expect(sent()).toEqual([
          "RunBlock a",
          "CancelBlock a",
          "ResetBlock b",
          "CancelBlock c",
          "ResolveApproval",
          "RunBlock h",
          "SetValues d",
          "EnterOutputs e",
          "MarkDone f",
          "TickItem",
        ])
      }),
    ))

  it("sends a run on another step behind what was entered before it, without its answer", () =>
    withEngine(({ following, sent, ask }) =>
      Effect.gen(function* () {
        yield* ask(enter(following, "config"))
        yield* ask(run(following, "a"))
        yield* ask(stop(following, "a"))
        yield* ask(stop(following, "b"))
        yield* ask(enter(following, "c"))
        yield* SETTLE
        expect(sent()).toEqual([
          "SetValues config",
          "RunBlock a",
          "CancelBlock a",
          "CancelBlock b",
          "SetValues c",
        ])
      }),
    ))

  it("sends a run, a Submit and an approval behind a Submit on another step without its answer, naming it", () =>
    withEngine(({ following, sent, payloads, answer, ask }) =>
      Effect.gen(function* () {
        yield* ask(run(following, "config"))
        yield* ask(run(following, "a"))
        yield* ask(run(following, "size"))
        yield* ask(following.resolve(blockId("b"), APPROVAL, true))
        yield* ask(stop(following, "c"))
        yield* ask(enter(following, "config"))
        yield* SETTLE
        expect(sent()).toEqual([
          "RunBlock config",
          "RunBlock a",
          "RunBlock size",
          "ResolveApproval",
          "CancelBlock c",
          "SetValues config",
        ])
        const [config, a, size, approval] = payloads()
        expect(config!.submit).toMatch(UUID)
        expect(size!.submit).toMatch(UUID)
        expect(size!.submit).not.toBe(config!.submit)
        const first = { form: "config", submit: config!.submit! }
        expect(config!.follows).toBeUndefined()
        expect(a!.submit).toBeUndefined()
        expect(a!.follows).toEqual([first])
        expect(size!.follows).toEqual([first])
        expect(approval!.follows).toEqual([first, { form: "size", submit: size!.submit! }])
        yield* answer("RunBlock config")
      }),
    ))

  it("names the last unanswered Submit of each other form in accepted files, and none of the request's own", () =>
    withEngine(({ following, sent, payloads, ask }) =>
      Effect.gen(function* () {
        yield* ask(run(following, "config"))
        yield* ask(run(following, "config"))
        yield* ask(
          following.act(blockId("b"), {
            _tag: "AcceptNextFiles",
            nextFilesVersion: Schema.decodeSync(NextFilesVersion)("0".repeat(32)),
            files: ["out.txt"],
          }),
        )
        yield* SETTLE
        expect(sent()).toEqual(["RunBlock config", "RunBlock config", "AcceptNextFiles b"])
        const [first, second, accepted] = payloads()
        expect(second!.follows).toBeUndefined()
        expect(second!.submit).not.toBe(first!.submit)
        expect(accepted!.follows).toEqual([{ form: "config", submit: second!.submit! }])
      }),
    ))

  it("names no Submit in a run pressed after the Submit was answered", () =>
    withEngine(({ following, payloads, answer, ask }) =>
      Effect.gen(function* () {
        yield* ask(run(following, "config"))
        yield* SETTLE
        yield* answer("RunBlock config", { _tag: "Submitted" })
        yield* ask(run(following, "a"))
        yield* SETTLE
        expect(payloads().map((payload) => payload.follows)).toEqual([undefined, undefined])
      }),
    ))

  it("shows no run as held for a sign-in's action that nothing entered is ahead of", () =>
    withEngine(({ following, sent, ask }) =>
      Effect.gen(function* () {
        yield* ask(signIn(following, "c"))
        yield* ask(enter(following, "config"))
        yield* ask(run(following, "a"))
        yield* SETTLE
        expect(sent()).toEqual(["ActOnCredential c", "SetValues config", "RunBlock a"])
        expect(heldSignIns(following)).toEqual([])
      }),
    ))

  it("sends an entry in another form while a Submit and a run behind it are both unanswered", () =>
    withEngine(({ following, sent, ask }) =>
      Effect.gen(function* () {
        yield* ask(run(following, "config"))
        yield* ask(run(following, "a"))
        yield* ask(enter(following, "size"))
        yield* SETTLE
        expect(sent()).toEqual(["RunBlock config", "RunBlock a", "SetValues size"])
      }),
    ))

  it("sends a run behind a Submit only once that Submit is sent, also while the Submit is held", () =>
    withEngine(({ following, sent, answer, ask }) =>
      Effect.gen(function* () {
        yield* ask(enter(following, "size"))
        yield* ask(signIn(following, "config", { _tag: "Cancel" }))
        yield* ask(run(following, "config"))
        yield* ask(run(following, "a"))
        yield* SETTLE
        expect(sent()).toEqual(["SetValues size"])
        yield* answer("SetValues size")
        expect(sent().slice(1)).toEqual(["ActOnCredential config", "RunBlock config", "RunBlock a"])
      }),
    ))

  it("sends a sign-in's action on another step only once a Submit before it is answered", () =>
    withEngine(({ following, sent, answer, ask }) =>
      Effect.gen(function* () {
        yield* ask(run(following, "config"))
        yield* ask(
          following.act(blockId("a"), { _tag: "ActOnCredential", action: { _tag: "Cancel" } }),
        )
        yield* SETTLE
        expect(sent()).toEqual(["RunBlock config"])
        yield* answer("RunBlock config")
        expect(sent()).toEqual(["RunBlock config", "ActOnCredential a"])
      }),
    ))

  it("sends a Stop and a Reset behind what was entered on their step, without its answer", () =>
    withEngine(({ following, sent, ask }) =>
      Effect.gen(function* () {
        yield* ask(enter(following, "a"))
        yield* ask(stop(following, "a"))
        yield* ask(enter(following, "b"))
        yield* ask(following.act(blockId("b"), { _tag: "ResetBlock" }))
        yield* SETTLE
        expect(sent()).toEqual(["SetValues a", "CancelBlock a", "SetValues b", "ResetBlock b"])
      }),
    ))

  it("asks for a field's list only once what was entered before it, on any step, is answered, and holds nothing up behind it", () =>
    withEngine(({ following, sent, answer, ask }) =>
      Effect.gen(function* () {
        const list = { field: "zone", query: "", refresh: false }
        yield* ask(enter(following, "size"))
        yield* ask(following.suggest(blockId("config"), list))
        yield* SETTLE
        expect(sent()).toEqual(["SetValues size"])
        yield* answer("SetValues size")
        yield* ask(enter(following, "config"))
        yield* ask(stop(following, "config"))
        yield* ask(run(following, "a"))
        yield* SETTLE
        expect(sent().slice(1)).toEqual([
          "Suggest config",
          "SetValues config",
          "CancelBlock config",
          "RunBlock a",
        ])
      }),
    ))

  it("sends a run, a Submit, accepted files and an approval behind an entry, without its answer", () =>
    withEngine(({ following, sent, ask }) =>
      Effect.gen(function* () {
        yield* ask(enter(following, "a"))
        yield* ask(run(following, "a"))
        yield* ask(
          following.act(blockId("b"), {
            _tag: "AcceptNextFiles",
            nextFilesVersion: Schema.decodeSync(NextFilesVersion)("0".repeat(32)),
            files: ["out.txt"],
          }),
        )
        yield* ask(run(following, "config"))
        yield* SETTLE
        expect(sent()).toEqual([
          "SetValues a",
          "RunBlock a",
          "AcceptNextFiles b",
          "RunBlock config",
        ])
      }),
    ))

  it("sends an entry on another step behind each run and approval before it, without their answers", () =>
    withEngine(({ following, sent, ask }) =>
      Effect.gen(function* () {
        yield* ask(run(following, "config"))
        yield* ask(following.resolve(blockId("a"), APPROVAL, true))
        yield* ask(enter(following, "b"))
        yield* SETTLE
        expect(sent()).toEqual(["RunBlock config", "ResolveApproval", "SetValues b"])
      }),
    ))

  it("sends what is neither a run nor a Submit on an entry's step only once the entry is answered", () =>
    withEngine(({ following, sent, answer, ask }) =>
      Effect.gen(function* () {
        yield* ask(enter(following, "a"))
        yield* ask(
          following.act(blockId("a"), { _tag: "ActOnCredential", action: { _tag: "Cancel" } }),
        )
        yield* SETTLE
        expect(sent()).toEqual(["SetValues a"])
        yield* answer("SetValues a")
        expect(sent()).toEqual(["SetValues a", "ActOnCredential a"])
      }),
    ))

  it("holds nothing up for a request that failed or was interrupted", () =>
    withEngine(({ following, sent, answer, ask }) =>
      Effect.gen(function* () {
        yield* ask(enter(following, "a"))
        yield* ask(run(following, "b"))
        yield* SETTLE
        yield* answer("SetValues a", fails({ _tag: "UnknownBlock", session: SESSION, block: "a" }))
        expect(sent()).toEqual(["SetValues a", "RunBlock b"])
        const entering = yield* ask(enter(following, "c"))
        yield* ask(run(following, "d"))
        yield* Fiber.interrupt(entering)
        yield* SETTLE
        expect(sent().slice(2)).toEqual(["SetValues c", "RunBlock d"])
      }),
    ))
})

describe("what is pressed behind a sign-in's action that the window still holds", () => {
  const LATER: ReadonlyArray<readonly [string, string, Press]> = [
    ...RUNS,
    ["a Submit", "RunBlock size", (following) => run(following, "size")],
  ]
  for (const [change, action] of ACTIONS)
    for (const [later, name, press] of LATER)
      it(`goes right behind it, without its answer: ${change}, then ${later}`, () =>
        withEngine(({ following, sent, answer, ask }) =>
          Effect.gen(function* () {
            yield* ask(run(following, "config"))
            yield* ask(signIn(following, "c", action))
            yield* ask(press(following, () => {}))
            yield* SETTLE
            expect(sent()).toEqual(["RunBlock config"])
            yield* answer("RunBlock config")
            expect(sent()).toEqual(["RunBlock config", "ActOnCredential c", name])
          }),
        ))

  it("keeps a run on another step ahead of the action pressed after it", () =>
    withEngine(({ following, sent, answer, ask }) =>
      Effect.gen(function* () {
        yield* ask(run(following, "config"))
        yield* ask(signIn(following, "c"))
        yield* ask(run(following, "a"))
        yield* ask(signIn(following, "d"))
        yield* SETTLE
        yield* answer("RunBlock config")
        expect(sent().slice(1)).toEqual(["ActOnCredential c", "RunBlock a", "ActOnCredential d"])
      }),
    ))

  it("keeps an entry behind it", () =>
    withEngine(({ following, sent, answer, ask }) =>
      Effect.gen(function* () {
        yield* ask(run(following, "config"))
        yield* ask(signIn(following, "c"))
        yield* ask(enter(following, "d"))
        yield* SETTLE
        expect(sent()).toEqual(["RunBlock config"])
        yield* answer("RunBlock config")
        expect(sent().slice(1)).toEqual(["ActOnCredential c", "SetValues d"])
      }),
    ))
})

describe("a list of suggestions", () => {
  it("holds neither its step's Run nor its Stop nor its Reset", () =>
    withEngine(({ following, sent, ask }) =>
      Effect.gen(function* () {
        const list = { field: "zone", query: "", refresh: false }
        yield* ask(run(following, "config"))
        yield* ask(following.suggest(blockId("a"), list))
        yield* ask(run(following, "a"))
        yield* ask(following.suggest(blockId("b"), list))
        yield* ask(stop(following, "b"))
        yield* ask(following.suggest(blockId("c"), list))
        yield* ask(reset(following, "c"))
        yield* SETTLE
        expect(sent()).toEqual(["RunBlock config", "RunBlock a", "CancelBlock b", "ResetBlock c"])
      }),
    ))
})

describe("a Stop or a Reset of a step whose run the window still holds", () => {
  const STOPS = [
    ["Stop", "CancelBlock a", stop, STOPPED_LINE, "notRunning"],
    ["Reset", "ResetBlock a", reset, undefined, "reset"],
  ] as const
  for (const [button, asked, press, line, answered] of STOPS)
    for (const [later, , held] of RUNS)
      it(`goes at once, and ${later} is never sent: ${button}`, () =>
        withEngine(({ following, sent, answer, ask }) =>
          Effect.gen(function* () {
            const told: Array<string | undefined> = []
            yield* ask(run(following, "config"))
            yield* ask(signIn(following, "c"))
            const running = yield* ask(held(following, (one) => told.push(one)))
            yield* SETTLE
            expect(following.pressed.get().has(blockId("a"))).toBe(later !== "an approval")
            expect(heldSignIns(following)).toEqual([[blockId("a"), [blockId("c")]]])
            const stopping = yield* ask(press(following, "a"))
            expect(sent()).toEqual(["RunBlock config", asked])
            expect(heldSignIns(following)).toEqual([])
            yield* SETTLE
            expect(running.pollUnsafe()).toBeDefined()
            const said = yield* Fiber.join(running)
            expect(later === "an approval" ? told : [said]).toEqual([line])
            expect(following.pressed.get().has(blockId("a"))).toBe(false)
            yield* answer(asked, answered)
            expect(yield* Fiber.join(stopping)).toBeUndefined()
            yield* answer("RunBlock config")
            expect(sent()).toEqual(["RunBlock config", asked, "ActOnCredential c"])
          }),
        ))

  it("goes on with a run behind the Submit it dropped, which still names it", () =>
    withEngine(({ following, sent, payloads, answer, ask }) =>
      Effect.gen(function* () {
        yield* ask(run(following, "config"))
        yield* ask(signIn(following, "c"))
        const submitting = yield* ask(run(following, "size"))
        yield* ask(run(following, "a"))
        yield* ask(reset(following, "size"))
        yield* SETTLE
        expect(sent()).toEqual(["RunBlock config", "ResetBlock size"])
        expect(yield* Fiber.join(submitting)).toBeUndefined()
        yield* answer("RunBlock config")
        expect(sent().slice(2)).toEqual(["ActOnCredential c", "RunBlock a"])
        expect(
          payloads()
            .at(-1)!
            .follows?.map(({ form }) => form),
        ).toEqual(["config", "size"])
      }),
    ))

  it("says that nothing was running, when the run had been sent", () =>
    withEngine(({ following, answer, ask }) =>
      Effect.gen(function* () {
        yield* ask(run(following, "a"))
        const stopping = yield* ask(stop(following, "a"))
        yield* SETTLE
        yield* answer("CancelBlock a", "notRunning")
        expect(yield* Fiber.join(stopping)).toBe("It wasn't running, so nothing was cancelled.")
      }),
    ))

  it("sends the run or drops it, never both, however close the Stop is to the end of the wait", () =>
    Promise.all(
      Array.from({ length: 40 }, (_, turns) => turns).map((turns) =>
        withEngine(({ following, sent, answer, ask }) =>
          Effect.gen(function* () {
            yield* ask(run(following, "config"))
            yield* ask(signIn(following, "c"))
            const running = yield* ask(run(following, "a"))
            yield* SETTLE
            yield* ask(answer("RunBlock config"))
            for (let turn = 0; turn < turns; turn++) yield* Effect.yieldNow
            yield* ask(stop(following, "a"))
            yield* SETTLE
            const went = sent().indexOf("RunBlock a")
            if (went === -1) expect(yield* Fiber.join(running)).toBe(STOPPED_LINE)
            else {
              expect(went).toBeLessThan(sent().indexOf("CancelBlock a"))
              expect(running.pollUnsafe()).toBeUndefined()
            }
          }),
        ),
      ),
    ))
})

describe("an agent's request that a person answers", () => {
  const STOPS = [
    ["Stop", "cancel", STOPPED_LINE],
    ["Reset", "reset", undefined],
  ] as const
  for (const [button, action, line] of STOPS)
    it(`goes at once and drops the step's held run, for an approved ${button}`, () =>
      withEngine(({ following, sent, answer, ask }) =>
        Effect.gen(function* () {
          asks(following, "a", action)
          yield* ask(run(following, "config"))
          yield* ask(signIn(following, "c"))
          const running = yield* ask(run(following, "a"))
          yield* SETTLE
          yield* ask(following.resolve(blockId("a"), APPROVAL, true))
          // A dropped run's step is read again, as after any run that was stopped.
          const commands = sent().filter((name) => !name.startsWith("GetBlock"))
          expect(commands).toEqual(["RunBlock config", "ResolveApproval"])
          expect(heldSignIns(following)).toEqual([])
          expect(yield* Fiber.join(running)).toBe(line)
          yield* answer("RunBlock config")
          expect(sent()).not.toContain("RunBlock a")
        }),
      ))

  it("goes ahead of a Run pressed after it, for an approved sign-in change", () =>
    withEngine(({ following, sent, answer, ask }) =>
      Effect.gen(function* () {
        asks(following, "c", "ChangeTarget")
        yield* ask(run(following, "config"))
        yield* ask(following.resolve(blockId("c"), APPROVAL, true))
        yield* ask(run(following, "a"))
        yield* SETTLE
        expect(sent()).toEqual(["RunBlock config"])
        expect(heldSignIns(following)).toEqual([[blockId("a"), [blockId("c")]]])
        yield* answer("RunBlock config")
        expect(sent()).toEqual(["RunBlock config", "ResolveApproval", "RunBlock a"])
      }),
    ))

  it("sends a Deny at once behind a held sign-in's action, and drops no held run", () =>
    withEngine(({ following, sent, answer, ask }) =>
      Effect.gen(function* () {
        asks(following, "a", "cancel")
        yield* ask(run(following, "config"))
        yield* ask(signIn(following, "c"))
        const running = yield* ask(run(following, "a"))
        yield* SETTLE
        yield* ask(following.resolve(blockId("a"), APPROVAL, false))
        expect(sent()).toEqual(["RunBlock config", "ResolveApproval"])
        expect(heldSignIns(following)).toEqual([[blockId("a"), [blockId("c")]]])
        expect(running.pollUnsafe()).toBeUndefined()
        yield* answer("RunBlock config")
        expect(sent().slice(2)).toEqual(["ActOnCredential c", "RunBlock a"])
      }),
    ))
})

describe("a held request that is interrupted", () => {
  it("holds nobody", () =>
    withEngine(({ following, sent, answer, ask }) =>
      Effect.gen(function* () {
        yield* ask(run(following, "config"))
        const signingIn = yield* ask(signIn(following, "c"))
        yield* ask(run(following, "a"))
        yield* SETTLE
        yield* Fiber.interrupt(signingIn)
        yield* SETTLE
        expect(sent()).toEqual(["RunBlock config", "RunBlock a"])

        yield* ask(signIn(following, "d"))
        const running = yield* ask(run(following, "b"))
        yield* SETTLE
        yield* Fiber.interrupt(running)
        expect(following.pressed.held.get().has(blockId("b"))).toBe(false)
        expect(following.pressed.get().has(blockId("b"))).toBe(false)
        yield* ask(enter(following, "b"))
        yield* answer("RunBlock config")
        expect(sent().slice(2)).toEqual(["ActOnCredential d", "SetValues b"])
      }),
    ))
})
