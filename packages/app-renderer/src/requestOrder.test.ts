import { describe, expect, it } from "bun:test"
import { Effect, Fiber, Schema, type Scope } from "effect"
import { NextFilesVersion, TickKey } from "@runbooks/core/protocol"
import { fails } from "./fakeMain.ts"
import type { Following } from "./following.ts"
import {
  APPROVAL,
  blockId,
  type Engine,
  heldEngine,
  SESSION,
  SETTLE,
} from "./test-utils/heldMain.ts"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const withEngine = (body: (engine: Engine) => Effect.Effect<void, never, Scope.Scope>) =>
  Effect.runPromise(heldEngine(body))

const run = (following: Following, block: string) =>
  following.act(blockId(block), { _tag: "RunBlock" })
const stop = (following: Following, block: string) =>
  following.act(blockId(block), { _tag: "CancelBlock" })
const enter = (following: Following, block: string) =>
  following.enter(blockId(block), { region: "eu" })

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
        yield* ask(following.suggest(blockId("config"), { field: "z", query: "", refresh: false }))
        yield* ask(run(following, "config"))
        yield* ask(run(following, "a"))
        yield* SETTLE
        expect(sent()).toEqual(["SetValues size"])
        yield* answer("SetValues size")
        expect(sent().slice(1)).toEqual(["Suggest config", "RunBlock config", "RunBlock a"])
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
