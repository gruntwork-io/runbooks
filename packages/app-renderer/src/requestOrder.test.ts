import { describe, expect, it } from "bun:test"
import { Effect, Fiber, Schema, type Scope } from "effect"
import {
  ApprovalId,
  BlockId,
  DocumentView,
  NextFilesVersion,
  SessionId,
  Settings,
  TickKey,
} from "@runbooks/core/protocol"
import { makeEngineClient } from "./engine.ts"
import { fails, fakeMain } from "./fakeMain.ts"
import { type Following, followingOf } from "./following.ts"
import { SETTINGS } from "./test-utils/settings.ts"

const SESSION = Schema.decodeSync(SessionId)("1b9d6bcd-bbfd-7b2d-9b5d-ab8dfbbd4bed")
const blockId = Schema.decodeSync(BlockId)
const APPROVAL = Schema.decodeSync(ApprovalId)("a-1")

const OPENED = Schema.decodeUnknownSync(DocumentView)({
  hash: `sha256:${"0".repeat(64)}`,
  tree: { type: "root", children: [] },
  blocks: ["config", "size", "a", "b", "c", "d", "e", "f", "g", "h"].map((id, index) => ({
    _tag: "Configured",
    index,
    id,
    tag: "Example",
    block: "Example",
    class: id === "config" || id === "size" ? "form" : "task",
    span: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
    step: true,
    effects: [],
  })),
  warnings: [],
})

const answerTo = (tag: string): unknown => {
  switch (tag) {
    case "RunBlock":
      return { _tag: "Started", run: "r-1" }
    case "CancelBlock":
      return "cancelled"
    case "ResetBlock":
      return "reset"
    case "SetValues":
      return { errors: {}, rejected: {}, unreviewed: [] }
    case "EnterOutputs":
      return { rejected: [] }
    default:
      return null
  }
}

interface Engine {
  readonly following: Following
  /** Each request that has left the window, as its tag and block. */
  readonly sent: () => ReadonlyArray<string>
  /** Answers the oldest unanswered request of that name. */
  readonly answer: (name: string, value?: unknown) => Effect.Effect<void>
  readonly ask: <A>(request: Effect.Effect<A>) => Effect.Effect<Fiber.Fiber<A>, never, Scope.Scope>
}

const SETTLE = Effect.sleep("30 millis")

const withEngine = (body: (engine: Engine) => Effect.Effect<void, never, Scope.Scope>) => {
  const sent: Array<string> = []
  const held: Array<{ name: string; tag: string; done: (value: unknown) => void }> = []
  const main = fakeMain((tag, payload) => {
    const { block } = Schema.decodeUnknownSync(
      Schema.Struct({ block: Schema.optionalKey(Schema.String) }),
    )(payload)
    const name = block === undefined ? tag : `${tag} ${block}`
    sent.push(name)
    return new Promise((done) => {
      held.push({ name, tag, done })
    })
  })
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makeEngineClient(main.bridge)
        yield* body({
          following: followingOf(client, SESSION, {
            document: OPENED,
            settings: Schema.decodeUnknownSync(Settings)(SETTINGS),
          }),
          sent: () => sent,
          answer: (name, value) =>
            Effect.suspend(() => {
              const at = held.findIndex((request) => request.name === name)
              const request = held[at]
              if (request === undefined) return Effect.die(new Error(`nothing asked ${name}`))
              held.splice(at, 1)
              request.done(value === undefined ? answerTo(request.tag) : value)
              return SETTLE
            }),
          ask: (request) => Effect.forkScoped(request, { startImmediately: true }),
        })
      }),
    ).pipe(Effect.timeout("3 seconds")),
  )
}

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

  it("sends a run and an approval on another step only once a Submit before them is answered", () =>
    withEngine(({ following, sent, answer, ask }) =>
      Effect.gen(function* () {
        yield* ask(run(following, "config"))
        yield* ask(run(following, "a"))
        yield* ask(following.resolve(blockId("b"), APPROVAL, true))
        yield* ask(stop(following, "c"))
        yield* ask(enter(following, "config"))
        yield* SETTLE
        expect(sent()).toEqual(["RunBlock config", "CancelBlock c"])
        yield* answer("RunBlock config")
        expect(sent().slice(2)).toEqual(["RunBlock a", "ResolveApproval", "SetValues config"])
      }),
    ))

  it("sends a Submit only once a Submit before it on another step is answered", () =>
    withEngine(({ following, sent, answer, ask }) =>
      Effect.gen(function* () {
        yield* ask(run(following, "config"))
        yield* ask(run(following, "size"))
        yield* SETTLE
        expect(sent()).toEqual(["RunBlock config"])
        yield* answer("RunBlock config")
        expect(sent()).toEqual(["RunBlock config", "RunBlock size"])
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

  it("sends an entry on another step only once each run and approval before it has been sent", () =>
    withEngine(({ following, sent, answer, ask }) =>
      Effect.gen(function* () {
        yield* ask(run(following, "config"))
        yield* ask(following.resolve(blockId("a"), APPROVAL, true))
        yield* ask(enter(following, "b"))
        yield* SETTLE
        expect(sent()).toEqual(["RunBlock config"])
        yield* answer("RunBlock config")
        expect(sent().slice(1)).toEqual(["ResolveApproval", "SetValues b"])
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
