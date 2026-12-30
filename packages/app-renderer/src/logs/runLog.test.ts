import { describe, expect, it } from "bun:test"
import { DateTime, Effect, Queue, Schema } from "effect"
import { BlockId, BlockView, LIMITS, LogPage, SessionId } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { fails, type FakeMain, fakeMain } from "../fakeMain.ts"
import { makeLiveStore } from "../live.ts"
import { makeRunLogStore, type RunLogShown, type RunLogStore, wholeLog } from "./runLog.ts"
import { withCanRun } from "../test-utils/canRun.ts"

const SESSION = Schema.decodeSync(SessionId)("3fa85f64-5717-7562-b3fc-2c963f66afa6")
const SETUP = Schema.decodeSync(BlockId)("setup")

interface Run {
  run: string
  texts: string[]
  start: number
}

interface Engine {
  run?: Run
  failure?: unknown
}

const LOGGED_AT = DateTime.makeUnsafe("2026-12-03T22:00:14Z")

const lines = (from: number, to: number, text = (n: number) => `line ${n}`) =>
  Array.from({ length: to - from }, (_, i) => text(from + i))

const viewOf = (run: Run | undefined, offset: number, limit: number) => {
  const from = run === undefined ? 0 : Math.max(offset, run.start)
  return withCanRun({
    block: "setup",
    tag: "Example",
    class: "task",
    status: { _tag: "Running" },
    actions: ["run"],
    outputs: {},
    ...(run && {
      log: {
        run: run.run,
        offset: from,
        total: run.texts.length,
        lines: run.texts
          .slice(from, from + limit)
          .map((text) => ({ stream: "stdout", text, at: LOGGED_AT })),
      },
    }),
  })
}

const mainFor = (engine: Engine) =>
  fakeMain((tag, payload) => {
    if (tag !== "GetBlock") return undefined
    if (engine.failure !== undefined) return engine.failure
    const { logOffset = 0, logLimit = 200 } = payload as { logOffset?: number; logLimit?: number }
    return viewOf(engine.run, logOffset, logLimit)
  })

const liveView = (run: Run | undefined) =>
  Schema.decodeUnknownSync(BlockView)(
    withCanRun(
      viewOf(run, (run?.texts.length ?? 0) - LIMITS.defaultLogLimit, LIMITS.defaultLogLimit),
    ),
  )

interface Reading {
  readonly store: RunLogStore
  readonly publish: (run: Run | undefined) => void
  readonly until: (holds: (shown: RunLogShown | undefined) => boolean) => Effect.Effect<void>
  readonly offsets: () => ReadonlyArray<number>
}

const reading = (main: FakeMain, engine: Engine, test: (reading: Reading) => Effect.Effect<void>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makeEngineClient(main.bridge)
        const live = makeLiveStore()
        const store = makeRunLogStore(client, SESSION, live)
        const changes = yield* Queue.unbounded<void>()
        store.subscribe(() => Queue.offerUnsafe(changes, undefined))
        const publish = (run: Run | undefined) =>
          live.set({ blocks: new Map([[SETUP, liveView(run)]]) })
        publish(engine.run)
        yield* test({
          store,
          publish,
          until: (holds) =>
            Effect.gen(function* () {
              while (!holds(store.get(SETUP))) yield* Queue.take(changes)
            }),
          offsets: () =>
            main.asked.flatMap(({ tag, payload }) =>
              tag === "GetBlock" ? [(payload as { logOffset: number }).logOffset] : [],
            ),
        })
      }),
    ).pipe(Effect.timeout("2 seconds")),
  )

const isRead = (shown: RunLogShown | undefined) => shown?._tag === "Read"

const readToEnd = (shown: RunLogShown | undefined) =>
  shown?._tag === "Read" && shown.page.offset + shown.page.lines.length === shown.page.total

interface Held {
  readonly run: string
  readonly offset: number
  readonly total: number
  readonly first: string | undefined
  readonly last: string | undefined
  readonly count: number
}

const held = (
  shown: RunLogShown | undefined,
): Held | Exclude<RunLogShown, { _tag: "Read" }> | undefined =>
  shown?._tag === "Read"
    ? {
        run: shown.page.run,
        offset: shown.page.offset,
        total: shown.page.total,
        first: shown.page.lines[0]?.text,
        last: shown.page.lines.at(-1)?.text,
        count: shown.page.lines.length,
      }
    : shown

const settle = Effect.sleep("30 millis")

describe("the window reading a block's whole run log", () => {
  it("reads nothing for a block no view opened", async () => {
    const engine: Engine = { run: { run: "run-1", texts: lines(0, 300), start: 0 } }
    const main = mainFor(engine)
    await reading(main, engine, ({ store, offsets }) =>
      Effect.gen(function* () {
        yield* settle
        expect(store.get(SETUP)).toBeUndefined()
        expect(offsets()).toEqual([])
      }),
    )
  })

  it("reads every line the session keeps, in pages, from the first it keeps", async () => {
    const engine: Engine = { run: { run: "run-1", texts: lines(0, 12_000), start: 2_000 } }
    const main = mainFor(engine)
    await reading(main, engine, ({ store, until, offsets }) =>
      Effect.gen(function* () {
        store.open(SETUP)
        expect(store.get(SETUP)).toEqual({ _tag: "Reading" })
        yield* until(readToEnd)
        expect(held(store.get(SETUP))).toEqual({
          run: "run-1",
          offset: 2_000,
          total: 12_000,
          first: "line 2000",
          last: "line 11999",
          count: 10_000,
        })
        expect(offsets()).toEqual([0, 2_000 + LIMITS.maxLogLimit])
      }),
    )
  })

  it("follows a run as it writes, reading from where it got to", async () => {
    const run: Run = { run: "run-1", texts: lines(0, 300), start: 0 }
    const engine: Engine = { run }
    const main = mainFor(engine)
    await reading(main, engine, ({ store, publish, until, offsets }) =>
      Effect.gen(function* () {
        store.open(SETUP)
        yield* until(isRead)
        run.texts.push(...lines(300, 303))
        publish(run)
        yield* until((shown) => shown?._tag === "Read" && shown.page.total === 303)
        expect(held(store.get(SETUP))).toEqual({
          run: "run-1",
          offset: 0,
          total: 303,
          first: "line 0",
          last: "line 302",
          count: 303,
        })
        expect(offsets()).toEqual([0, 300])
      }),
    )
  })

  it("starts over on a new run, and holds only its lines", async () => {
    const engine: Engine = { run: { run: "run-1", texts: lines(0, 300), start: 0 } }
    const main = mainFor(engine)
    await reading(main, engine, ({ store, publish, until, offsets }) =>
      Effect.gen(function* () {
        store.open(SETUP)
        yield* until(isRead)
        engine.run = { run: "run-2", texts: lines(0, 2, (n) => `again ${n}`), start: 0 }
        publish(engine.run)
        yield* until((shown) => shown?._tag === "Read" && shown.page.run === "run-2")
        expect(held(store.get(SETUP))).toEqual({
          run: "run-2",
          offset: 0,
          total: 2,
          first: "again 0",
          last: "again 1",
          count: 2,
        })
        expect(offsets()).toEqual([0, 0])
      }),
    )
  })

  it("reads a new run from its start when the window learns of it from the page it asked for", async () => {
    const engine: Engine = { run: { run: "run-1", texts: lines(0, 300), start: 0 } }
    const main = mainFor(engine)
    await reading(main, engine, ({ store, publish, until, offsets }) =>
      Effect.gen(function* () {
        store.open(SETUP)
        yield* until(isRead)
        engine.run = { run: "run-2", texts: lines(0, 400, (n) => `again ${n}`), start: 0 }
        publish({ run: "run-1", texts: lines(0, 301), start: 0 })
        yield* until((shown) => shown?._tag === "Read" && shown.page.run === "run-2")
        expect(held(store.get(SETUP))).toMatchObject({ offset: 0, first: "again 0", count: 400 })
        expect(offsets()).toEqual([0, 300, 0])
      }),
    )
  })

  it("takes the session's lines in place of what it held, when the session dropped lines it hadn't read", async () => {
    const run: Run = { run: "run-1", texts: lines(0, 300), start: 0 }
    const engine: Engine = { run }
    const main = mainFor(engine)
    await reading(main, engine, ({ store, publish, until }) =>
      Effect.gen(function* () {
        store.open(SETUP)
        yield* until(isRead)
        run.texts.push(...lines(300, 12_000))
        run.start = 2_000
        publish(run)
        yield* until(
          (shown) => readToEnd(shown) && shown?._tag === "Read" && shown.page.total === 12_000,
        )
        expect(held(store.get(SETUP))).toMatchObject({
          offset: 2_000,
          first: "line 2000",
          last: "line 11999",
          count: 10_000,
        })
      }),
    )
  })

  it(`holds at most ${LIMITS.maxRunLogLines} lines, the newest`, async () => {
    const run: Run = { run: "run-1", texts: lines(0, LIMITS.maxRunLogLines), start: 0 }
    const engine: Engine = { run }
    const main = mainFor(engine)
    await reading(main, engine, ({ store, publish, until }) =>
      Effect.gen(function* () {
        store.open(SETUP)
        yield* until(isRead)
        run.texts.push(...lines(LIMITS.maxRunLogLines, LIMITS.maxRunLogLines + 5))
        publish(run)
        yield* until(
          (shown) => shown?._tag === "Read" && shown.page.total === LIMITS.maxRunLogLines + 5,
        )
        expect(held(store.get(SETUP))).toMatchObject({
          offset: 5,
          first: "line 5",
          last: `line ${LIMITS.maxRunLogLines + 4}`,
          count: LIMITS.maxRunLogLines,
        })
      }),
    )
  })

  it(`holds at most ${LIMITS.maxRunLogChars} characters of text, the newest lines`, async () => {
    const long = (n: number) => `${String(n).padStart(4, "0")}${"x".repeat(16_380)}`
    const engine: Engine = { run: { run: "run-1", texts: lines(0, 200, long), start: 0 } }
    const main = mainFor(engine)
    await reading(main, engine, ({ store, until }) =>
      Effect.gen(function* () {
        store.open(SETUP)
        yield* until(isRead)
        const kept = Math.floor(LIMITS.maxRunLogChars / 16_384)
        expect(held(store.get(SETUP))).toMatchObject({
          offset: 200 - kept,
          last: long(199),
          count: kept,
        })
      }),
    )
  })

  it("says the block has no run when it has none", async () => {
    const engine: Engine = {}
    const main = mainFor(engine)
    await reading(main, engine, ({ store, until }) =>
      Effect.gen(function* () {
        store.open(SETUP)
        yield* until((shown) => shown?._tag !== "Reading")
        expect(store.get(SETUP)).toEqual({ _tag: "NoRun" })
      }),
    )
  })

  it("says why it can't read the log, naming the block", async () => {
    const engine: Engine = {
      failure: fails({ _tag: "UnknownBlock", session: SESSION, block: "setup" }),
    }
    const main = mainFor(engine)
    await reading(main, engine, ({ store, until }) =>
      Effect.gen(function* () {
        store.open(SETUP)
        yield* until((shown) => shown?._tag !== "Reading")
        expect(store.get(SETUP)).toEqual({
          _tag: "Failed",
          line: "The engine has no block setup in this runbook's session, so the whole log can't be read.",
        })
      }),
    )
  })

  it("keeps a block open until its last view closes, then drops it and reads no more", async () => {
    const run: Run = { run: "run-1", texts: lines(0, 300), start: 0 }
    const engine: Engine = { run }
    const main = mainFor(engine)
    await reading(main, engine, ({ store, publish, until, offsets }) =>
      Effect.gen(function* () {
        const first = store.open(SETUP)
        const second = store.open(SETUP)
        yield* until(isRead)
        first()
        first()
        expect(isRead(store.get(SETUP))).toBe(true)
        second()
        expect(store.get(SETUP)).toBeUndefined()
        run.texts.push("more")
        publish(run)
        yield* settle
        expect(offsets()).toEqual([0])
      }),
    )
  })

  it("gives a download the whole log, once it holds what the live page shows", async () => {
    const engine: Engine = { run: { run: "run-1", texts: lines(0, 6_000), start: 0 } }
    const main = mainFor(engine)
    await reading(main, engine, ({ store }) =>
      Effect.gen(function* () {
        const got = yield* store.whole(SETUP)
        expect(held(got)).toMatchObject({
          offset: 0,
          total: 6_000,
          last: "line 5999",
          count: 6_000,
        })
        expect(store.get(SETUP)).toBeUndefined()
      }),
    )
  })
})

describe("what a log view shows of a run's whole log", () => {
  const page = (run: string, offset: number, texts: string[]) =>
    Schema.decodeUnknownSync(LogPage)({
      run,
      offset,
      total: offset + texts.length,
      lines: texts.map((text) => ({ stream: "stdout", text, at: LOGGED_AT })),
    })
  const textsOf = (shown: ReturnType<typeof wholeLog>) => shown?.lines.map((line) => line.text)

  it("is the whole log, with the live page's newer lines the store hasn't read yet", () => {
    const whole = wholeLog(
      { _tag: "Read", page: page("run-1", 0, ["a", "b", "c"]) },
      page("run-1", 1, ["b", "c", "d"]),
    )
    expect(textsOf(whole)).toEqual(["a", "b", "c", "d"])
    expect(whole?.offset).toBe(0)
  })

  it("is the live page when it starts past what the store holds, until the store reads on", () => {
    const live = page("run-1", 300, ["d", "e"])
    expect(wholeLog({ _tag: "Read", page: page("run-1", 0, ["a", "b", "c"]) }, live)).toBe(live)
  })

  it("is nothing while the store holds no log of the live page's run", () => {
    expect(wholeLog({ _tag: "Reading" }, page("run-1", 0, ["a"]))).toBeUndefined()
    expect(
      wholeLog({ _tag: "Read", page: page("run-1", 0, ["a"]) }, page("run-2", 0, ["x"])),
    ).toBeUndefined()
    expect(wholeLog(undefined, page("run-1", 0, ["a"]))).toBeUndefined()
  })
})
