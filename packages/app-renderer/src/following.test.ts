import { describe, expect, it, spyOn } from "bun:test"
import { Effect, Fiber, Queue, Schema } from "effect"
import { BlockId, DocumentView, LIMITS, SessionId, TickKey } from "@runbooks/core/protocol"
import { makeEngineClient } from "./engine.ts"
import { dies, type FakeMain, fakeMain, fails } from "./fakeMain.ts"
import { followingOf } from "./following.ts"
import { SETTINGS } from "./test-utils/settings.ts"
import { CAP_SAID, overAsJson } from "./test-utils/valuesCap.ts"

const SESSION = "3fa85f64-5717-7562-b3fc-2c963f66afa6"
const DRAWN = `sha256:${"1".repeat(64)}`
const WORKING = "/work/sessions/3fa85f64"

const OPENED_JSON = { hash: DRAWN, tree: { type: "root", children: [] }, blocks: [], warnings: [] }
const OPENED = Schema.decodeUnknownSync(DocumentView)(OPENED_JSON)

const PREVIEW_TREE = {
  type: "root",
  children: [{ type: "paragraph", children: [{ type: "text", value: "Adds the VPC module" }] }],
}

const mainPicking = (picked: unknown, answers: Readonly<Record<string, unknown>> = {}) =>
  fakeMain((tag) => {
    if (tag in answers) return answers[tag]
    switch (tag) {
      case "GetSession":
        return {
          session: SESSION,
          name: "deploy",
          path: "/runbooks/deploy/runbook.mdx",
          trust: { trusted: true, hash: DRAWN },
          blocks: [],
          shown: [],
          warnings: [],
        }
      case "GetDocument":
        return OPENED_JSON
      case "GetSessionFolder":
        return { folder: WORKING }
      case "PickPath":
        return picked
      case "PreviewMarkdown":
        return PREVIEW_TREE
      default:
        return undefined
    }
  })

const following = <A>(
  main: FakeMain,
  use: (following: ReturnType<typeof followingOf>) => Effect.Effect<A>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const engine = yield* makeEngineClient(main.bridge)
        const followed = followingOf(engine, Schema.decodeSync(SessionId)(SESSION), {
          document: OPENED,
          settings: SETTINGS,
        })
        const folderRead = yield* Queue.unbounded<void>()
        followed.sessionFolder.subscribe(() => Queue.offerUnsafe(folderRead, undefined))
        yield* Effect.acquireRelease(Effect.sync(followed.start), (stop) => Effect.sync(stop))
        yield* Queue.take(folderRead)
        return yield* use(followed)
      }),
    ).pipe(Effect.timeout("2 seconds")),
  )

describe("the window following a session", () => {
  it("reads the session's folder as it starts, once, for its own session, and keeps it for the values shown from it", async () => {
    const main = mainPicking({ _tag: "Cancelled" })
    const folder = await following(main, (followed) =>
      Effect.sync(() => followed.sessionFolder.get()),
    )
    expect(folder).toBe(WORKING)
    expect(main.asked.filter(({ tag }) => tag === "GetSessionFolder")).toEqual([
      { tag: "GetSessionFolder", payload: { session: SESSION } },
    ])
  })

  it("asks the engine for the OS's dialog for a form's Browse…, starting in the session's folder, and gives the text its field takes", async () => {
    const main = mainPicking({ _tag: "Picked", path: `${WORKING}/infra-live` })
    const picked = await following(main, (followed) =>
      followed.pickPath({ kind: "folder", relativeTo: "working" }),
    )
    expect(picked).toEqual({ _tag: "Picked", text: "infra-live" })
    expect(main.asked.filter(({ tag }) => tag === "PickPath")).toEqual([
      { tag: "PickPath", payload: { kind: "folder", startIn: WORKING } },
    ])
  })

  it("asks the engine to preview the markdown a form's field holds, and gives the tree it answers", async () => {
    const main = mainPicking({ _tag: "Cancelled" })
    const previewed = await following(main, (followed) =>
      followed.previewMarkdown("Adds the VPC module"),
    )
    expect(previewed).toEqual({ _tag: "Previewed", tree: PREVIEW_TREE })
    expect(main.asked.filter(({ tag }) => tag === "PreviewMarkdown")).toEqual([
      { tag: "PreviewMarkdown", payload: { text: "Adds the VPC module" } },
    ])
  })
})

describe("entering a value in place of an output a task's env reads", () => {
  const USE = Schema.decodeSync(BlockId)("use")
  const FETCH = Schema.decodeSync(BlockId)("fetch")
  const enter = (answer: unknown, value: string | null) => {
    const main = mainPicking({ _tag: "Cancelled" }, { EnterOutputs: answer })
    return Effect.map(
      Effect.promise(() =>
        following(main, (followed) =>
          followed.enterOutput(USE, { block: FETCH, key: "title" }, value),
        ),
      ),
      (said) => ({ said, asked: main.asked.filter(({ tag }) => tag === "EnterOutputs") }),
    )
  }
  const run = (answer: unknown, value: string | null) => Effect.runPromise(enter(answer, value))

  it("sends the block, and the output's block and key with the value, and says nothing when the engine took it", async () => {
    const { said, asked } = await run({ rejected: [] }, "Typed by hand")
    expect(said).toBeUndefined()
    expect(asked).toEqual([
      {
        tag: "EnterOutputs",
        payload: {
          session: SESSION,
          block: "use",
          outputs: [{ block: "fetch", key: "title", value: "Typed by hand" }],
        },
      },
    ])
    const reset = await run({ rejected: [] }, null)
    expect(reset.asked.map(({ payload }) => payload)).toEqual([
      { session: SESSION, block: "use", outputs: [{ block: "fetch", key: "title", value: null }] },
    ])
  })

  it("says why the engine didn't take it: the env no longer reads the output, or the block's values would be too long", async () => {
    const notRead = await run(
      { rejected: [{ block: "fetch", key: "title", reason: "notRead" }] },
      "x",
    )
    expect(notRead.said).toBe("It wasn't entered: the block's env no longer reads fetch.title.")
    const tooLarge = await run(
      { rejected: [{ block: "fetch", key: "title", reason: "tooLarge" }] },
      "x",
    )
    expect(tooLarge.said).toBe(
      `It wasn't entered: the values entered in place of this block's outputs would come to more than ${CAP_SAID} characters as JSON, where a quote or a backslash counts as two.`,
    )
  })

  it("says what failed when the engine refuses the call or fails", async () => {
    const unknown = await run(fails({ _tag: "UnknownBlock", session: SESSION, block: "use" }), "x")
    expect(unknown.said).toBe("The engine has no block use in this runbook's session.")
    const died = await run(dies({ name: "Error", message: "boom" }), "x")
    expect(died.said).toStartWith("Something in Runbooks failed.")
    expect(died.said).toContain("boom")
  })

  it("sends no value that comes to more than the values cap as JSON, and says so, naming the cap", async () => {
    const quotes = overAsJson('"')
    const sent = JSON.stringify([{ block: "fetch", key: "title", value: quotes }]).length
    expect([quotes.length < LIMITS.maxValuesChars, sent > LIMITS.maxValuesChars]).toEqual([
      true,
      true,
    ])
    const { said, asked } = await run({ rejected: [] }, quotes)
    expect(asked).toEqual([])
    expect(said).toBe(
      `Too long to enter: it comes to ${sent.toLocaleString("en-US")} characters as JSON, more than the ${CAP_SAID} Runbooks takes at once. A quote or a backslash counts as two.`,
    )
  })
})

describe("marking a block done, as the person", () => {
  const DEPLOY = Schema.decodeSync(BlockId)("deploy")
  const mark = async (answer: unknown, done: boolean) => {
    const main = mainPicking({ _tag: "Cancelled" }, { MarkDone: answer })
    const said = await following(main, (followed) => followed.markDone(DEPLOY, done))
    return { said, asked: main.asked.filter(({ tag }) => tag === "MarkDone") }
  }

  it("sends the block with whether to mark it done or take the mark off, and says nothing when the engine took it", async () => {
    expect(await mark(null, true)).toEqual({
      said: undefined,
      asked: [{ tag: "MarkDone", payload: { session: SESSION, block: "deploy", done: true } }],
    })
    expect((await mark(null, false)).asked).toEqual([
      { tag: "MarkDone", payload: { session: SESSION, block: "deploy", done: false } },
    ])
  })

  it("says what failed when the engine refuses the call, or fails: a block it lacks, a session it closed, a command it takes from no window, and a defect", async () => {
    const said = async (answer: unknown) => (await mark(answer, true)).said
    expect(await said(fails({ _tag: "UnknownBlock", session: SESSION, block: "deploy" }))).toBe(
      "The engine has no block deploy in this runbook's session.",
    )
    expect(await said(fails({ _tag: "UnknownSession", session: SESSION }))).toBe(
      "This session is closed. Open it again with Switch Session.",
    )
    expect(
      await said(
        fails({ _tag: "Forbidden", command: "MarkDone", origin: "agent", reason: "personOnly" }),
      ),
    ).toBe(
      "Runbooks can't do that from this window. This is a fault in Runbooks: please report it. Details: MarkDone",
    )
    const died = await said(dies({ name: "Error", message: "boom" }))
    expect(died).toStartWith("Something in Runbooks failed.")
    expect(died).toContain("boom")
  })
})

describe("ticking a task-list item, as the person", () => {
  const TICK = Schema.decodeSync(TickKey)("0123456789abcdef")
  const ticking = async (answer: unknown, ticked: boolean) => {
    const main = mainPicking({ _tag: "Cancelled" }, { TickItem: answer })
    await following(main, (followed) => followed.tick(TICK, ticked))
    return main.asked.filter(({ tag }) => tag === "TickItem")
  }

  it("sends the item's key with whether to tick it or untick it", async () => {
    expect(await ticking(null, true)).toEqual([
      { tag: "TickItem", payload: { session: SESSION, tick: TICK, ticked: true } },
    ])
    expect(await ticking(null, false)).toEqual([
      { tag: "TickItem", payload: { session: SESSION, tick: TICK, ticked: false } },
    ])
  })

  it("says nothing when the engine refuses it, as for a session that closed or a command it takes from no window", async () => {
    const printed: unknown[] = []
    const methods = ["debug", "error", "info", "log", "warn"] as const
    const watched = methods.map((method) =>
      spyOn(console, method).mockImplementation((...given) => void printed.push(given)),
    )
    try {
      for (const refusal of [
        { _tag: "UnknownSession", session: SESSION },
        { _tag: "Forbidden", command: "TickItem", origin: "agent", reason: "personOnly" },
      ])
        expect(await ticking(fails(refusal), true)).toHaveLength(1)
    } finally {
      for (const each of watched) each.mockRestore()
    }
    expect(printed).toEqual([])
  })
})

describe("asking for a field's suggestions", () => {
  it("asks once the values typed before it are in, and holds up none typed after it", async () => {
    const entered = Promise.withResolvers<unknown>()
    const main = mainPicking(
      { _tag: "Cancelled" },
      { SetValues: entered.promise, Suggest: Promise.withResolvers().promise },
    )
    const block = Schema.decodeSync(BlockId)("cfg")
    const sent = () =>
      main.asked.flatMap(({ tag }) => (tag === "SetValues" || tag === "Suggest" ? [tag] : []))
    await following(main, (followed) =>
      Effect.gen(function* () {
        yield* Effect.forkChild(followed.enter(block, { region: "eu-west-1" }))
        yield* Effect.sleep("5 millis")
        yield* Effect.forkChild(
          followed.suggest(block, { field: "zone", query: "", refresh: false }),
        )
        yield* Effect.sleep("20 millis")
        expect(sent()).toEqual(["SetValues"])
        entered.resolve({ errors: {}, sequence: 1 })
        while (sent().length < 2) yield* Effect.sleep("5 millis")
        expect(sent()).toEqual(["SetValues", "Suggest"])
        yield* followed.enter(block, { region: "us-east-1" })
        expect(sent()).toEqual(["SetValues", "Suggest", "SetValues"])
      }),
    )
  })
})

describe("entering a form's values", () => {
  it("sends no values, parts or a view's values that come to more than the values cap as JSON, and says so, naming the cap", async () => {
    const main = mainPicking({ _tag: "Cancelled" }, { SetValues: { errors: {}, sequence: 1 } })
    const block = Schema.decodeSync(BlockId)("cfg")
    const long = "a".repeat(LIMITS.maxValuesChars)
    const said = await following(main, (followed) =>
      Effect.all([
        followed.enter(block, { name: long }),
        followed.enter(block, {}, { name: [{ key: "k", value: long }] }),
        Effect.map(followed.act(block, { _tag: "SetValues", values: { name: long } }), (line) => ({
          said: line,
        })),
      ]),
    )
    expect(main.asked.filter(({ tag }) => tag === "SetValues")).toEqual([])
    const tooLong = (sent: unknown) =>
      `Too long to enter: it comes to ${JSON.stringify(sent).length.toLocaleString("en-US")} characters as JSON, more than the ${CAP_SAID} Runbooks takes at once. A quote or a backslash counts as two.`
    expect(said.map((entered) => entered.said)).toEqual([
      tooLong({ name: long }),
      tooLong({ name: [{ key: "k", value: long }] }),
      tooLong({ name: long }),
    ])
  })

  const RUN = { _tag: "RunBlock", values: { name: "vpc" } } as const
  const blockId = Schema.decodeSync(BlockId)
  const enteringMain = (entry: Promise<unknown>) =>
    mainPicking(
      { _tag: "Cancelled" },
      { SetValues: entry, RunBlock: { _tag: "Started", run: "r-1" }, CancelBlock: "cancelled" },
    )
  const arrived = (main: FakeMain, name: string) =>
    Effect.gen(function* () {
      while (!main.asked.some(({ tag }) => tag === name)) yield* Effect.yieldNow
    })
  const runs = (main: FakeMain) =>
    main.asked.filter(({ tag }) => tag === "RunBlock").map(({ payload }) => payload)
  const fork = <A>(asked: Effect.Effect<A>) => Effect.forkChild(asked, { startImmediately: true })

  it("sends a run with values once the entry before it in its block is answered", async () => {
    const entry = Promise.withResolvers<unknown>()
    const main = enteringMain(entry.promise)
    await following(main, (followed) =>
      Effect.gen(function* () {
        yield* fork(followed.enter(blockId("cfg"), { name: "old" }))
        const run = yield* fork(followed.act(blockId("cfg"), RUN))
        yield* fork(followed.act(blockId("other"), { _tag: "CancelBlock" }))
        yield* arrived(main, "CancelBlock")
        expect(runs(main)).toEqual([])
        entry.resolve({ errors: {}, rejected: {}, unreviewed: [], sequence: 1 })
        yield* Fiber.join(run)
        expect(runs(main)).toEqual([{ session: SESSION, block: "cfg", values: RUN.values }])
      }),
    )
  })

  it("sends a run with values without waiting for another block's entry to be answered", async () => {
    const main = enteringMain(new Promise(() => {}))
    await following(main, (followed) =>
      Effect.gen(function* () {
        yield* fork(followed.enter(blockId("cfg"), { name: "old" }))
        yield* fork(followed.act(blockId("other"), RUN))
        yield* arrived(main, "RunBlock")
        expect(runs(main)).toEqual([{ session: SESSION, block: "other", values: RUN.values }])
      }),
    )
  })

  it("sends no run whose values come to more than the values cap as JSON, and says so", async () => {
    const main = mainPicking({ _tag: "Cancelled" })
    const values = { name: "a".repeat(LIMITS.maxValuesChars) }
    const said = await following(main, (followed) =>
      followed.act(Schema.decodeSync(BlockId)("cfg"), { _tag: "RunBlock", values }),
    )
    expect(main.asked.filter(({ tag }) => tag === "RunBlock")).toEqual([])
    expect(said).toContain(`more than the ${CAP_SAID} Runbooks takes`)
  })
})
