import { describe, expect, it } from "bun:test"
import { DateTime, Effect, Fiber, Queue, Schema } from "effect"
import {
  type BlockView,
  DocumentView,
  type Instruction,
  RunApproval,
  SessionId,
  Settings,
  TickKey,
} from "@runbooks/core/protocol"
import { makeEngineClient } from "./engine.ts"
import { dies, type FakeMain, fails, fakeMain, streamBuffer } from "./fakeMain.ts"
import { EVENTS_AHEAD, follow, type Live } from "./live.ts"
import { makeSettingsStore, type SettingsStore } from "./settings.ts"
import { SETTINGS } from "./test-utils/settings.ts"
import { quickTimers } from "./test-utils/quickTimers.ts"
quickTimers()

const SESSION = Schema.decodeSync(SessionId)("3fa85f64-5717-7562-b3fc-2c963f66afa6")
const HASH = `sha256:${"0".repeat(64)}`
const RELOADED = `sha256:${"1".repeat(64)}`

const documentOf = (hash: string, heading: string, ids: ReadonlyArray<string> = []) => ({
  hash,
  tree: {
    type: "root",
    children: [
      { type: "heading", depth: 2, children: [{ type: "text", value: heading }] },
      ...ids.map((_, index) => ({ type: "block", index, children: [] })),
    ],
  },
  blocks: ids.map((id, index) => ({
    _tag: "Configured",
    index,
    tag: "Example",
    block: "Example",
    class: "task",
    id,
    span: { start: { line: index + 3, column: 1 }, end: { line: index + 3, column: 20 } },
    step: true,
    effects: [],
  })),
  warnings: [],
})

const OPENED_JSON = { hash: HASH, tree: { type: "root", children: [] }, blocks: [], warnings: [] }
const OPENED = Schema.decodeUnknownSync(DocumentView)(OPENED_JSON)

type Engine = Record<string, Record<string, unknown>>

const task = (block: string, fields: Record<string, unknown> = {}) => ({
  block,
  tag: "Example",
  class: "task",
  status: { _tag: "Idle" },
  actions: ["run"],
  outputs: {},
  ...fields,
})

const VIEW_SEQUENCE = 4

const sessionView = (engine: Engine, fields: Record<string, unknown> = {}) => ({
  session: SESSION,
  name: "deploy",
  path: "/runbooks/deploy/runbook.mdx",
  sequence: VIEW_SEQUENCE,
  trust: { trusted: true, hash: HASH },
  blocks: [
    ...Object.values(engine).map(({ block, tag, class: kind, status, actions }) => ({
      block,
      tag,
      class: kind,
      status,
      actions,
    })),
    { block: "note", tag: "Note", class: "display", actions: [] },
  ],
  shown: [],
  warnings: [],
  ...fields,
})

const answering =
  (engine: Engine, session: Record<string, unknown> = {}) =>
  (tag: string, payload: unknown) => {
    switch (tag) {
      case "GetSession":
        return sessionView(engine, session)
      case "GetDocument":
        return OPENED_JSON
      case "GetBlock": {
        const { block, logOffset = 0 } = payload as { block: string; logOffset?: number }
        const view = engine[block]
        const log = view?.log as { total: number; lines: unknown[] } | undefined
        if (log === undefined) return view
        return {
          ...view,
          log: { ...log, offset: logOffset, lines: log.lines.slice(logOffset, logOffset + 200) },
        }
      }
      default:
        return undefined
    }
  }

let sequence = VIEW_SEQUENCE
const nextEventIs = (next: number) => {
  sequence = next - 1
}
const event = (value: Record<string, unknown>) => ({
  session: SESSION,
  sequence: ++sequence,
  at: "2026-11-26T12:00:00.000Z",
  event: value,
})

const settingsWith = (on: boolean, fields: Record<string, unknown> = {}) =>
  Schema.decodeUnknownSync(Settings)({
    ...SETTINGS,
    instructionMode: on,
    ...fields,
  })

const following = (
  main: FakeMain,
  test: (next: Effect.Effect<Live>) => Effect.Effect<void>,
  {
    settings = makeSettingsStore(undefined),
    shown: onShow = () => {},
    celebrating = () => {},
  }: {
    readonly settings?: SettingsStore
    readonly shown?: (live: Live) => void
    readonly celebrating?: (() => void) | "its own"
  } = {},
) => {
  sequence = VIEW_SEQUENCE
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const engine = yield* makeEngineClient(main.bridge)
        const shown = yield* Queue.unbounded<Live>()
        const fiber = yield* Effect.forkScoped(
          follow(
            engine,
            SESSION,
            OPENED,
            settings,
            (live) => {
              Queue.offerUnsafe(shown, live)
              onShow(live)
            },
            celebrating === "its own" ? undefined : celebrating,
          ),
        )
        yield* test(Queue.take(shown))
        yield* Fiber.interrupt(fiber)
      }),
    ).pipe(Effect.timeout("2 seconds")),
  )
}

type ViewOf<C extends BlockView["class"]> = Extract<BlockView, { readonly class: C }>

const isOf = <C extends BlockView["class"]>(kind: C, view: BlockView): view is ViewOf<C> =>
  view.class === kind

const viewIn = <C extends BlockView["class"]>(
  live: Live,
  block: string,
  kind: C,
): ViewOf<C> | undefined => {
  const view = live.blocks.get(block)
  if (view === undefined || isOf(kind, view)) return view
  throw new Error(`Expected ${block} to be a ${kind} block, not a ${view.class} one.`)
}

const statusOf = (live: Live, block: string) => {
  const view = live.blocks.get(block)
  if (view?.class === "display")
    throw new Error(`Expected ${block} to have a status, not to be a display block.`)
  return view?.status._tag
}

const blocksRead = (main: FakeMain) =>
  main.asked.flatMap(({ tag, payload }) =>
    tag === "GetBlock" ? [(payload as { block: string }).block] : [],
  )

const steady = (count: () => number) =>
  Effect.gen(function* () {
    let last = count()
    let same = 0
    while (same < 5) {
      yield* Effect.sleep("10 millis")
      const now = count()
      same = now === last ? same + 1 : 0
      last = now
    }
    return last
  })

const code = (text: string): Instruction => [{ kind: "code", language: "bash", code: text }]

describe("the window following a session", () => {
  it("shows each block with a lifecycle as the engine has it, and starts its events where the session's view ends", async () => {
    const engine: Engine = {
      greet: task("greet"),
      later: task("later", { status: { _tag: "Running" }, actions: ["cancel", "reset"] }),
    }
    const main = fakeMain(answering(engine))
    await following(main, (next) =>
      Effect.gen(function* () {
        const live = yield* next
        expect([...live.blocks.keys()].sort()).toEqual(["greet", "later"])
        expect(statusOf(live, "later")).toBe("Running")
        expect(live.blocks.get("later")?.actions).toEqual(["cancel", "reset"])
        expect(main.asked.filter(({ tag }) => tag === "Events")).toEqual([
          { tag: "Events", payload: { session: SESSION, after: 4 } },
        ])
      }),
    )
  })

  it("has asked for the session's events by the time it first shows the session", async () => {
    const main = fakeMain(answering({ greet: task("greet") }))
    const askedWhenShown: string[][] = []
    await following(
      main,
      (next) =>
        Effect.gen(function* () {
          yield* next
        }),
      { shown: () => askedWhenShown.push(main.asked.map(({ tag }) => tag)) },
    )
    expect(askedWhenShown[0]).toContain("Events")
  })

  it("reads every event a session logged when its view reflects none, from the first, 0", async () => {
    const engine: Engine = { greet: task("greet") }
    const main = fakeMain(answering(engine, { sequence: undefined }))
    await following(main, (next) =>
      Effect.gen(function* () {
        yield* next
        expect(main.asked.filter(({ tag }) => tag === "Events")).toEqual([
          { tag: "Events", payload: { session: SESSION } },
        ])
        engine.greet = task("greet", { status: { _tag: "Running" }, actions: ["cancel"] })
        nextEventIs(0)
        main.stream("Events", [
          event({ _tag: "BlockStatusChanged", block: "greet", status: { _tag: "Running" } }),
        ])
        expect(statusOf(yield* next, "greet")).toBe("Running")
        expect(main.asked.filter(({ tag }) => tag === "GetSession")).toHaveLength(1)
      }),
    )
  })

  it("reads the session again, whole, when its events jump past ones it dropped, and follows on from the jump", async () => {
    const engine: Engine = { deploy: task("deploy"), other: task("other") }
    let document = documentOf(HASH, "Before", ["deploy", "other"])
    let session: Record<string, unknown> = {}
    const main = fakeMain((tag, payload) =>
      tag === "GetDocument" ? document : answering(engine, session)(tag, payload),
    )
    const approval = { approval: "a-1", block: "deploy", action: "run" }
    const running = { _tag: "Running", blocks: ["other"] }
    const message = "Runbooks could not watch /runbooks/deploy/runbook.mdx for changes."
    await following(main, (next) =>
      Effect.gen(function* () {
        expect(viewIn(yield* next, "deploy", "task")?.approval).toBeUndefined()
        document = documentOf(RELOADED, "After", ["deploy", "other"])
        engine.deploy = task("deploy", { approval, actions: ["run", "cancel"] })
        engine.other = task("other", { status: { _tag: "Running" }, actions: ["cancel"] })
        session = {
          sequence: 7,
          name: "prod-deploy",
          trust: { trusted: true, hash: RELOADED },
          reloadHeld: running,
          unwatched: { message },
          shown: [{ index: 1, hidden: true }],
        }
        nextEventIs(7)
        main.stream("Events", [
          event({ _tag: "BlockStatusChanged", block: "other", status: { _tag: "Running" } }),
        ])
        const caught = yield* next
        expect(viewIn(caught, "deploy", "task")?.approval).toEqual(
          Schema.decodeUnknownSync(RunApproval)(approval),
        )
        expect(statusOf(caught, "other")).toBe("Running")
        expect<unknown>(caught.document?.hash).toBe(RELOADED)
        expect<unknown>(caught.trust).toEqual({ trusted: true, hash: RELOADED })
        expect(caught.name).toBe("prod-deploy")
        expect<unknown>(caught.reloadHeld).toEqual(running)
        expect(caught.unwatched).toEqual({ message })
        expect<unknown>([...(caught.shown ?? new Map()).values()]).toEqual([
          { index: 1, hidden: true },
        ])
        expect(caught.ended).toBeUndefined()
        engine.other = task("other", {
          status: { _tag: "Done", outcome: "success" },
          actions: ["run"],
        })
        main.stream("Events", [
          event({
            _tag: "BlockStatusChanged",
            block: "other",
            status: { _tag: "Done", outcome: "success" },
          }),
        ])
        expect(statusOf(yield* next, "other")).toBe("Done")
        expect(main.asked.filter(({ tag }) => tag === "GetSession")).toHaveLength(2)
        expect(blocksRead(main)).toEqual(["deploy", "other", "deploy", "other", "other"])
      }),
    )
  })

  it("shows the session's view over what its events said before a jump, as the view is the later", async () => {
    let session: Record<string, unknown> = {}
    const main = fakeMain((tag, payload) =>
      tag === "GetDocument"
        ? documentOf(HASH, "Deploy", ["greet"])
        : answering({ greet: task("greet") }, session)(tag, payload),
    )
    const running = { _tag: "Running", blocks: ["greet"] }
    await following(main, (next) =>
      Effect.gen(function* () {
        expect((yield* next).reloadHeld).toBeUndefined()
        session = { sequence: 7 }
        const held = event({ _tag: "ReloadHeldChanged", held: running })
        nextEventIs(7)
        main.stream("Events", [held, event({ _tag: "SessionRenamed", name: "deploy" })])
        expect((yield* next).reloadHeld).toBeUndefined()
      }),
    )
  })

  it("takes no event again that the view it read after a jump reflects, so it never shows an older state", async () => {
    let session: Record<string, unknown> = {}
    const engine: Engine = { greet: task("greet") }
    const main = fakeMain((tag, payload) => answering(engine, session)(tag, payload))
    await following(main, (next) =>
      Effect.gen(function* () {
        expect((yield* next).name).toBe("deploy")
        session = { sequence: 9, name: "prod-deploy-2" }
        nextEventIs(7)
        main.stream("Events", [
          event({ _tag: "BlockStatusChanged", block: "greet", status: { _tag: "Idle" } }),
        ])
        expect((yield* next).name).toBe("prod-deploy-2")
        main.stream("Events", [event({ _tag: "SessionRenamed", name: "prod-deploy" })])
        expect((yield* next).name).toBe("prod-deploy-2")
        main.stream("Events", [event({ _tag: "SessionRenamed", name: "prod-deploy-2" })])
        expect((yield* next).name).toBe("prod-deploy-2")
        expect(main.asked.filter(({ tag }) => tag === "GetSession")).toHaveLength(2)
        expect(blocksRead(main)).toEqual(["greet", "greet"])
      }),
    )
  })

  it("moves a block from Ready to Running to Done as its events say it changed", async () => {
    const engine: Engine = { greet: task("greet"), other: task("other") }
    const main = fakeMain(answering(engine))
    await following(main, (next) =>
      Effect.gen(function* () {
        expect(statusOf(yield* next, "greet")).toBe("Idle")
        engine.greet = task("greet", { status: { _tag: "Running" }, actions: ["cancel", "reset"] })
        main.stream("Events", [
          event({ _tag: "BlockStatusChanged", block: "greet", status: { _tag: "Running" } }),
        ])
        const running = yield* next
        expect(statusOf(running, "greet")).toBe("Running")
        expect(running.blocks.get("greet")?.actions).toEqual(["cancel", "reset"])
        engine.greet = task("greet", {
          status: { _tag: "Done", outcome: "success" },
          actions: ["run", "reset"],
        })
        main.stream("Events", [
          event({
            _tag: "BlockStatusChanged",
            block: "greet",
            status: { _tag: "Done", outcome: "success" },
          }),
        ])
        const done = yield* next
        expect(statusOf(done, "greet")).toBe("Done")
        expect(
          main.asked.filter(
            ({ tag, payload }) =>
              tag === "GetBlock" && (payload as { block: string }).block === "other",
          ),
        ).toHaveLength(1)
      }),
    )
  })

  it("reads a block that finished the session once, by its status change, and keeps following", async () => {
    const engine: Engine = { done: task("done"), other: task("other") }
    const main = fakeMain(answering(engine))
    await following(main, (next) =>
      Effect.gen(function* () {
        yield* next
        const success = { _tag: "Done", outcome: "success" } as const
        engine.done = task("done", { status: success, actions: ["run", "reset"] })
        main.stream("Events", [
          event({ _tag: "BlockStatusChanged", block: "done", status: success }),
          event({ _tag: "SessionFinished", block: "done" }),
        ])
        const finished = yield* next
        expect(statusOf(finished, "done")).toBe("Done")
        expect(finished.ended).toBeUndefined()
        const reads = (block: string) =>
          main.asked.filter(
            ({ tag, payload }) =>
              tag === "GetBlock" && (payload as { block: string }).block === block,
          )
        expect(reads("done")).toHaveLength(2)
        expect(reads("other")).toHaveLength(1)
      }),
    )
  })

  describe("celebrating the session's finish", () => {
    const AT = "2026-12-01T09:00:00.000Z"
    const FINISHED = { finished: { at: AT, block: "done" } }
    const finishing = event.bind(undefined, { _tag: "SessionFinished", block: "done" })
    const renamed = (name: string) => event({ _tag: "SessionRenamed", name })
    const burstsOf = async (
      views: ReadonlyArray<Record<string, unknown>>,
      test: (
        main: FakeMain,
        next: Effect.Effect<Live>,
        bursts: () => number,
      ) => Effect.Effect<void>,
      onBurst = () => {},
    ) => {
      let bursts = 0
      let read = 0
      const engine: Engine = { done: task("done") }
      const main = fakeMain((tag, payload) =>
        tag === "GetSession"
          ? sessionView(engine, views[Math.min(read++, views.length - 1)])
          : answering(engine)(tag, payload),
      )
      await following(main, (next) => test(main, next, () => bursts), {
        celebrating: () => {
          bursts++
          onBurst()
        },
      })
    }

    it("bursts once as the session finishes, and not for a second finish it hears of", () =>
      burstsOf([{}], (main, next, bursts) =>
        Effect.gen(function* () {
          yield* next
          expect(bursts()).toBe(0)
          main.stream("Events", [finishing()])
          yield* next
          expect(bursts()).toBe(1)
          main.stream("Events", [finishing()])
          yield* next
          main.stream("Events", [renamed("later")])
          expect((yield* next).name).toBe("later")
          expect(bursts()).toBe(1)
        }),
      ))

    it("bursts with its own confetti where none is given, which asks whether to move", async () => {
      const queries: string[] = []
      const window: unknown = Reflect.get(globalThis, "window")
      const matchMedia = (query: string) => {
        queries.push(query)
        return { matches: true }
      }
      Reflect.set(globalThis, "window", { matchMedia })
      try {
        const main = fakeMain(answering({ done: task("done") }))
        await following(
          main,
          (next) =>
            Effect.gen(function* () {
              yield* next
              expect(queries).toEqual([])
              main.stream("Events", [finishing()])
              yield* next
              expect(queries).toEqual(["(prefers-reduced-motion: reduce)"])
            }),
          { celebrating: "its own" },
        )
      } finally {
        Reflect.set(globalThis, "window", window)
      }
    })

    it("bursts for no session with every step done while a saved login is checked again, nor once it fails", async () => {
      let bursts = 0
      const signIn = (more: Record<string, unknown>) => ({
        block: "cloud",
        tag: "Example",
        class: "credential",
        actions: [],
        outputs: {},
        ...more,
      })
      const engine: Engine = {
        done: task("done", { status: { _tag: "Done", outcome: "success" } }),
        cloud: signIn({ status: { _tag: "Running" }, checkingSavedLogin: true }),
      }
      const main = fakeMain(answering(engine))
      await following(
        main,
        (next) =>
          Effect.gen(function* () {
            const checking = viewIn(yield* next, "cloud", "credential")
            expect(checking?.checkingSavedLogin).toBe(true)
            engine["cloud"] = signIn({ status: { _tag: "Idle" } })
            main.stream("Events", [event({ _tag: "SavedLoginRefused", block: "cloud" })])
            const lost = viewIn(yield* next, "cloud", "credential")
            expect(lost).not.toHaveProperty("checkingSavedLogin")
            expect(bursts).toBe(0)
          }),
        { celebrating: () => bursts++ },
      )
    })

    it("bursts for no session finished before the window first read it, nor one finished earlier and resumed", async () => {
      for (const view of [FINISHED, { resumed: { lastUsed: AT, problems: [], finishedAt: AT } }])
        await burstsOf([view], (main, next, bursts) =>
          Effect.gen(function* () {
            yield* next
            main.stream("Events", [finishing()])
            yield* next
            main.stream("Events", [renamed("later")])
            expect((yield* next).name).toBe("later")
            expect(bursts()).toBe(0)
          }),
        )
    })

    it("bursts for a new session of a runbook finished before", () =>
      burstsOf([{ previousFinished: { at: AT, name: "calm-cedar" } }], (main, next, bursts) =>
        Effect.gen(function* () {
          yield* next
          main.stream("Events", [finishing()])
          yield* next
          main.stream("Events", [renamed("later")])
          yield* next
          expect(bursts()).toBe(1)
        }),
      ))

    it("bursts once when the finish is among events the window missed, and it reads the session again finished", () =>
      burstsOf([{}, { sequence: 9, ...FINISHED }], (main, next, bursts) =>
        Effect.gen(function* () {
          yield* next
          nextEventIs(9)
          main.stream("Events", [renamed("jumped")])
          yield* next
          main.stream("Events", [renamed("later")])
          expect((yield* next).name).toBe("later")
          expect(bursts()).toBe(1)
          main.stream("Events", [finishing()])
          yield* next
          main.stream("Events", [renamed("last")])
          expect((yield* next).name).toBe("last")
          expect(bursts()).toBe(1)
        }),
      ))

    it("follows on, saying nothing, when the confetti can't be drawn", () =>
      burstsOf(
        [{}],
        (main, next, bursts) =>
          Effect.gen(function* () {
            yield* next
            main.stream("Events", [finishing()])
            expect((yield* next).ended).toBeUndefined()
            main.stream("Events", [renamed("later")])
            const later = yield* next
            expect(later.name).toBe("later")
            expect(later.ended).toBeUndefined()
            expect(bursts()).toBe(1)
          }),
        () => {
          throw new Error("no canvas")
        },
      ))
  })

  it("shows the session's trust as its view gives it, then as each TrustChanged says", async () => {
    const untrusted = { _tag: "Blocked", by: [{ _tag: "Untrusted" }] }
    const engine: Engine = { greet: task("greet", { status: untrusted, actions: [] }) }
    const main = fakeMain(answering(engine, { trust: { trusted: false, hash: HASH } }))
    await following(main, (next) =>
      Effect.gen(function* () {
        expect<unknown>((yield* next).trust).toEqual({ trusted: false, hash: HASH })
        engine.greet = task("greet")
        main.stream("Events", [
          event({ _tag: "TrustChanged", trust: { trusted: true, hash: HASH } }),
          event({ _tag: "BlockStatusChanged", block: "greet", status: { _tag: "Idle" } }),
        ])
        const trusted = yield* next
        expect<unknown>(trusted.trust).toEqual({ trusted: true, hash: HASH })
        expect(statusOf(trusted, "greet")).toBe("Idle")
      }),
    )
  })

  it("shows what each block shows, filled, as the session's view gives it, then as each ShownChanged says, and the session's again once it reloads", async () => {
    const engine: Engine = { greet: task("greet") }
    let session: Record<string, unknown> = {
      shown: [{ index: 0, title: "Hi Ada", props: { title: "Hi Ada" } }],
    }
    const main = fakeMain((tag, payload) =>
      tag === "GetDocument"
        ? documentOf(RELOADED, "After", ["greet"])
        : answering(engine, session)(tag, payload),
    )
    const shownIn = (live: Live) => [...(live.shown ?? new Map()).values()]
    await following(main, (next) =>
      Effect.gen(function* () {
        expect<unknown>(shownIn(yield* next)).toEqual([
          { index: 0, title: "Hi Ada", props: { title: "Hi Ada" } },
        ])
        main.stream("Events", [
          event({ _tag: "BlockStatusChanged", block: "greet", status: { _tag: "Idle" } }),
          event({ _tag: "ShownChanged", shown: { index: 0, title: "Hi Grace" } }),
          event({ _tag: "ShownChanged", shown: { index: 2, title: "Ship /out" } }),
          event({ _tag: "ShownChanged", shown: { index: 0, title: "Hi Lin" } }),
        ])
        expect<unknown>(shownIn(yield* next)).toEqual([
          { index: 0, title: "Hi Lin" },
          { index: 2, title: "Ship /out" },
        ])
        session = {
          trust: { trusted: true, hash: RELOADED },
          shown: [{ index: 1, title: "Hi Lin" }],
        }
        main.stream("Events", [
          event({ _tag: "ShownChanged", shown: { index: 0, title: "Hi Max" } }),
          event({ _tag: "DocumentChanged", hash: RELOADED }),
        ])
        expect<unknown>(shownIn(yield* next)).toEqual([{ index: 1, title: "Hi Lin" }])
      }),
    )
  })

  it("remembers by its id each block that has shown its next files, through its runs and when a runbook's edit moves it", async () => {
    const rendered = { nextFiles: { _tag: "Rendered", version: "0".repeat(32) } }
    let document = documentOf(HASH, "Deploy", ["old", "vpc", "plain"])
    let session: Record<string, unknown> = { shown: [{ index: 0, ...rendered }, { index: 2 }] }
    const main = fakeMain((tag, payload) =>
      tag === "GetDocument" ? document : answering({}, session)(tag, payload),
    )
    const shows = (shown: Record<string, unknown>) => event({ _tag: "ShownChanged", shown })
    const generated = ({ generated: ids }: Live) => (ids === undefined ? undefined : [...ids])
    await following(main, (next) =>
      Effect.gen(function* () {
        expect(generated(yield* next)).toEqual(["old"])
        main.stream("Events", [
          shows({ index: 1, nextFiles: { _tag: "Rendering" } }),
          shows({ index: 1 }),
          shows({ index: 2, title: "Plain" }),
        ])
        expect(generated(yield* next)).toEqual(["old", "vpc"])
        document = documentOf(RELOADED, "Deploy", ["plain", "late", "vpc"])
        session = { sequence: 20, shown: [{ index: 1, ...rendered }] }
        nextEventIs(20)
        main.stream("Events", [shows({ index: 0 })])
        expect(generated(yield* next)).toEqual(["old", "vpc", "late"])
      }),
    )
  })

  it("says of no block that it has generated while none has shown its next files", async () => {
    const main = fakeMain((tag, payload) =>
      tag === "GetDocument"
        ? documentOf(HASH, "Deploy", ["greet"])
        : answering({ greet: task("greet") }, { shown: [{ index: 0, title: "Hi" }] })(tag, payload),
    )
    await following(main, (next) =>
      Effect.map(next, (live) => expect(live.generated).toBeUndefined()),
    )
  })

  it("re-reads a block that a ShownChanged hides or shows again, whose actions change with it, and no other", async () => {
    const engine: Engine = { fix: task("fix", { actions: [] }), apply: task("apply") }
    const main = fakeMain((tag, payload) =>
      tag === "GetDocument"
        ? documentOf(RELOADED, "Fix", ["fix", "apply"])
        : answering(engine, {
            trust: { trusted: true, hash: RELOADED },
            shown: [{ index: 0, hidden: true }],
          })(tag, payload),
    )
    await following(main, (next) =>
      Effect.gen(function* () {
        expect((yield* next).blocks.get("fix")?.actions).toEqual([])
        engine.fix = task("fix")
        main.stream("Events", [
          event({ _tag: "ShownChanged", shown: { index: 0 } }),
          event({ _tag: "ShownChanged", shown: { index: 1, title: "Apply now" } }),
        ])
        expect((yield* next).blocks.get("fix")?.actions).toEqual(["run"])
        engine.fix = task("fix", { actions: [] })
        main.stream("Events", [event({ _tag: "ShownChanged", shown: { index: 0, hidden: true } })])
        expect((yield* next).blocks.get("fix")?.actions).toEqual([])
        expect(blocksRead(main)).toEqual(["fix", "apply", "fix", "fix"])
      }),
    )
  })

  it("re-reads a block whose log grows, and shows the last page of a long log", async () => {
    const AT = "2026-12-03T22:00:14.000Z"
    const lines = (count: number) =>
      Array.from({ length: count }, (_, n) => ({
        stream: "stdout" as const,
        text: `line ${n + 1}`,
        at: AT,
      }))
    const read = (count: number) =>
      lines(count).map((line) => ({ ...line, at: DateTime.makeUnsafe(AT) }))
    const engine: Engine = {
      greet: task("greet", {
        status: { _tag: "Running" },
        log: { run: "run-1", offset: 0, total: 1, lines: lines(1) },
      }),
    }
    const main = fakeMain(answering(engine))
    await following(main, (next) =>
      Effect.gen(function* () {
        expect(viewIn(yield* next, "greet", "task")?.log?.lines).toEqual(read(1))
        engine.greet = {
          ...engine.greet,
          log: { run: "run-1", offset: 0, total: 500, lines: lines(500) },
        }
        main.stream("Events", [
          event({
            _tag: "LogLines",
            block: "greet",
            run: "r-1",
            offset: 1,
            lines: lines(500).slice(1),
          }),
        ])
        const log = viewIn(yield* next, "greet", "task")?.log
        expect(log?.offset).toBe(300)
        expect(log?.lines.at(-1)).toEqual(read(500).at(-1))
      }),
    )
  })

  it("takes the session's events only a bounded way ahead of a read that waits, so main's stream waits on the acks", async () => {
    const engine: Engine = { greet: task("greet", { status: { _tag: "Running" } }) }
    let readsAnswer = true
    const main = fakeMain((tag, payload) =>
      !readsAnswer && tag === "GetBlock" ? undefined : answering(engine)(tag, payload),
    )
    const logLine = (offset: number) =>
      event({
        _tag: "LogLines",
        block: "greet",
        run: "r-1",
        offset,
        lines: [{ stream: "stdout", text: `line ${offset + 1}` }],
      })
    // Each chunk here is one event, and each place an event can wait takes all
    // the one before it holds: the client's buffer, the
    // piece taken from it, the window's queue, the piece the merge holds, and
    // the batch being read.
    const CLIENT_BUFFER = await Effect.runPromise(streamBuffer)
    const MOST_HELD = 2 * CLIENT_BUFFER + 3 * EVENTS_AHEAD
    // Twice what the window can hold, so a window that holds more is seen.
    const SENT = 2 * MOST_HELD
    await following(main, (next) =>
      Effect.gen(function* () {
        yield* next
        readsAnswer = false
        for (let offset = 0; offset < SENT; offset++) main.stream("Events", [logLine(offset)])
        expect(yield* steady(() => main.acked("Events"))).toBeLessThanOrEqual(MOST_HELD)
      }),
    )
  })

  it("re-reads a credential block whose state changed, and shows the state its view gives", async () => {
    const engine: Engine = {
      aws: task("aws", { class: "credential", actions: ["credential"] }),
      other: task("other"),
    }
    const main = fakeMain(answering(engine))
    const ready = {
      _tag: "Ready",
      identity: { principal: "dev@example.com", kind: "user", method: "token", targets: {} },
      source: "env",
    }
    await following(main, (next) =>
      Effect.gen(function* () {
        expect(viewIn(yield* next, "aws", "credential")?.credential).toBeUndefined()
        engine.aws = { ...engine.aws, credential: ready }
        main.stream("Events", [event({ _tag: "CredentialChanged", block: "aws", state: ready })])
        const changed = yield* next
        expect(viewIn(changed, "aws", "credential")?.credential?._tag).toBe("Ready")
        const reads = main.asked.filter(({ tag }) => tag === "GetBlock")
        expect(reads.map(({ payload }) => (payload as { block: string }).block)).toEqual([
          "aws",
          "other",
          "aws",
        ])
      }),
    )
  })

  it("re-reads the block an agent's request waits on as ApprovalRequested says, and again once ApprovalResolved, which names the approval alone, answers it", async () => {
    const engine: Engine = { deploy: task("deploy"), other: task("other") }
    const main = fakeMain(answering(engine))
    const approval = { approval: "a-1", block: "deploy", action: "run" }
    await following(main, (next) =>
      Effect.gen(function* () {
        expect(viewIn(yield* next, "deploy", "task")?.approval).toBeUndefined()
        engine.deploy = task("deploy", { approval, actions: ["run", "cancel"] })
        main.stream("Events", [event({ _tag: "ApprovalRequested", approval })])
        expect(viewIn(yield* next, "deploy", "task")?.approval).toEqual(
          Schema.decodeUnknownSync(RunApproval)(approval),
        )
        engine.deploy = task("deploy")
        main.stream("Events", [
          event({ _tag: "ApprovalResolved", approval: "a-1", approved: false }),
        ])
        expect(viewIn(yield* next, "deploy", "task")?.approval).toBeUndefined()
        main.stream("Events", [
          event({ _tag: "ApprovalResolved", approval: "a-2", approved: true }),
        ])
        yield* next
        const reads = main.asked.filter(({ tag }) => tag === "GetBlock")
        expect(reads.map(({ payload }) => (payload as { block: string }).block)).toEqual([
          "deploy",
          "other",
          "deploy",
          "deploy",
        ])
      }),
    )
  })

  it("re-reads a form an agent asks to reset, and again once the request, named alone, is answered", async () => {
    const form = (fields: Record<string, unknown> = {}) =>
      task("config", { class: "form", actions: ["run", "reset"], ...fields })
    const engine: Engine = { config: form() }
    const main = fakeMain(answering(engine))
    const approval = { approval: "a-1", block: "config", action: "reset" }
    await following(main, (next) =>
      Effect.gen(function* () {
        expect(viewIn(yield* next, "config", "form")).not.toHaveProperty("approval")
        engine.config = form({ approval })
        main.stream("Events", [event({ _tag: "ApprovalRequested", approval })])
        expect(viewIn(yield* next, "config", "form")).toMatchObject({ approval })
        engine.config = form()
        main.stream("Events", [
          event({ _tag: "ApprovalResolved", approval: "a-1", approved: false }),
        ])
        expect(viewIn(yield* next, "config", "form")).not.toHaveProperty("approval")
      }),
    )
  })

  it("re-reads a block that asks, or no longer asks, its question", async () => {
    const engine: Engine = { clone: task("clone"), other: task("other") }
    const main = fakeMain(answering(engine))
    const question = {
      subject: "/work/s/infra",
      subjectLabel: "session/infra",
      heading: "The folder is already there",
      message: "Delete it, or use it as it is.",
      choices: [{ key: "use", label: "Use existing", does: "It uses the folder as it is." }],
      origin: "person",
    } as const
    await following(main, (next) =>
      Effect.gen(function* () {
        expect(viewIn(yield* next, "clone", "task")?.question).toBeUndefined()
        engine.clone = task("clone", { question, actions: ["run", "cancel"] })
        main.stream("Events", [event({ _tag: "QuestionChanged", block: "clone", question })])
        expect(viewIn(yield* next, "clone", "task")?.question).toEqual(question)
        engine.clone = task("clone")
        main.stream("Events", [event({ _tag: "QuestionChanged", block: "clone" })])
        expect(viewIn(yield* next, "clone", "task")?.question).toBeUndefined()
        const reads = main.asked.filter(({ tag }) => tag === "GetBlock")
        expect(reads.map(({ payload }) => (payload as { block: string }).block)).toEqual([
          "clone",
          "other",
          "clone",
          "clone",
        ])
      }),
    )
  })

  it.each([
    {
      what: "whose notices changed, and shows them",
      field: "notices",
      changed: "NoticesChanged",
      value: [{ heading: "The run used the PATH from before", message: "zsh exited." }],
    },
    {
      what: "marked done or no longer so, and shows the mark",
      field: "markedDone",
      changed: "MarkedDoneChanged",
      value: true,
    },
  ] as const)("re-reads a block $what", async ({ field, changed, value }) => {
    const engine: Engine = { build: task("build"), other: task("other") }
    const main = fakeMain(answering(engine))
    await following(main, (next) =>
      Effect.gen(function* () {
        const shown = () => next.pipe(Effect.map((live) => viewIn(live, "build", "task")?.[field]))
        expect(yield* shown()).toBeUndefined()
        engine.build = task("build", { [field]: value })
        main.stream("Events", [event({ _tag: changed, block: "build" })])
        expect(yield* shown()).toEqual(value)
        engine.build = task("build")
        main.stream("Events", [event({ _tag: changed, block: "build" })])
        expect(yield* shown()).toBeUndefined()
        expect(blocksRead(main)).toEqual(["build", "other", "build", "build"])
      }),
    )
  })

  it("re-reads a block whose actions changed while its status stayed, and shows them", async () => {
    const done = { _tag: "Done", outcome: "success" }
    const engine: Engine = {
      build: task("build", { status: done, actions: ["run", "reset"] }),
      other: task("other"),
    }
    const main = fakeMain(answering(engine))
    await following(main, (next) =>
      Effect.gen(function* () {
        expect((yield* next).blocks.get("build")?.actions).toEqual(["run", "reset"])
        engine.build = task("build", { status: done, actions: ["reset"] })
        main.stream("Events", [
          event({ _tag: "BlockActionsChanged", block: "build", actions: ["reset"] }),
        ])
        const changed = yield* next
        expect(changed.ended).toBeUndefined()
        expect(changed.blocks.get("build")?.actions).toEqual(["reset"])
        const reads = main.asked.filter(({ tag }) => tag === "GetBlock")
        expect(reads.map(({ payload }) => (payload as { block: string }).block)).toEqual([
          "build",
          "other",
          "build",
        ])
      }),
    )
  })

  it("re-reads a block whose files changed on disk, and shows what its view says of them", async () => {
    const engine: Engine = { greet: task("greet"), other: task("other") }
    const main = fakeMain(answering(engine))
    const onDisk = {
      hash: HASH,
      files: [
        {
          _tag: "Changed",
          path: "greet.sh",
          change: "modified",
          hunks: [
            {
              heldLine: 2,
              diskLine: 2,
              lines: [
                { kind: "deletion", text: "echo script-before" },
                { kind: "addition", text: "echo script-after" },
              ],
            },
          ],
        },
      ],
    }
    await following(main, (next) =>
      Effect.gen(function* () {
        expect((yield* next).blocks.get("greet")?.filesOnDisk).toBeUndefined()
        engine.greet = task("greet", { filesOnDisk: onDisk })
        main.stream("Events", [event({ _tag: "FilesOnDiskChanged", block: "greet" })])
        const changed = yield* next
        expect(changed.ended).toBeUndefined()
        expect<unknown>(changed.blocks.get("greet")?.filesOnDisk).toEqual(onDisk)
        const reads = main.asked.filter(({ tag }) => tag === "GetBlock")
        expect(reads.map(({ payload }) => (payload as { block: string }).block)).toEqual([
          "greet",
          "other",
          "greet",
        ])
      }),
    )
  })

  it("shows a block's view data as each ShownChanged gives it, and reads the block no more for it", async () => {
    const engine: Engine = { pick: { ...task("pick"), tag: "Picker", class: "form" } }
    const main = fakeMain(
      answering(engine, { shown: [{ index: 0, viewData: { _tag: "Reading" } }] }),
    )
    const listed = {
      _tag: "Read",
      data: { _tag: "Folders", path: "", levels: [{ _tag: "Listed", folders: ["dev", "prod"] }] },
    }
    const shownIn = (live: Live) => [...(live.shown ?? new Map()).values()]
    await following(main, (next) =>
      Effect.gen(function* () {
        expect<unknown>(shownIn(yield* next)).toEqual([{ index: 0, viewData: { _tag: "Reading" } }])
        const reads = main.asked.filter(({ tag }) => tag === "GetBlock").length
        main.stream("Events", [
          event({ _tag: "ShownChanged", shown: { index: 0, viewData: listed } }),
        ])
        expect<unknown>(shownIn(yield* next)).toEqual([{ index: 0, viewData: listed }])
        expect(main.asked.filter(({ tag }) => tag === "GetBlock").length).toBe(reads)
      }),
    )
  })

  describe("each block's instruction", () => {
    const instructed = (): Engine => ({
      deploy: task("deploy", { instruction: code("echo us-east-1") }),
      config: { ...task("config"), tag: "Survey", class: "form" },
      build: task("build"),
    })

    it("is read again in instruction mode when a value or an output it may read changes", async () => {
      const engine = instructed()
      const main = fakeMain(answering(engine))
      await following(
        main,
        (next) =>
          Effect.gen(function* () {
            expect((yield* next).instructionMode).toBe(true)
            engine.deploy = { ...engine.deploy, instruction: code("echo eu-west-1") }
            main.stream("Events", [event({ _tag: "FieldsChanged", block: "config", fields: [] })])
            const changed = yield* next
            expect(viewIn(changed, "deploy", "task")?.instruction).toEqual(code("echo eu-west-1"))
            engine.deploy = { ...engine.deploy, instruction: code("echo ap-south-1") }
            main.stream("Events", [event({ _tag: "OutputsWithdrawn", block: "build" })])
            expect(viewIn(yield* next, "deploy", "task")?.instruction).toEqual(
              code("echo ap-south-1"),
            )
            expect(blocksRead(main)).toEqual([
              "deploy",
              "config",
              "build",
              "config",
              "deploy",
              "build",
              "deploy",
            ])
          }),
        { settings: makeSettingsStore(settingsWith(true)) },
      )
    })

    it("is not read out of instruction mode: a value or an output change reads only the blocks it names", async () => {
      const main = fakeMain(answering(instructed()))
      await following(
        main,
        (next) =>
          Effect.gen(function* () {
            expect((yield* next).instructionMode).toBe(false)
            main.stream("Events", [
              event({ _tag: "FieldsChanged", block: "config", fields: [] }),
              event({ _tag: "OutputsWithdrawn", block: "build" }),
            ])
            expect((yield* next).instructionMode).toBe(false)
            expect(blocksRead(main)).toEqual(["deploy", "config", "build", "config", "build"])
          }),
        { settings: makeSettingsStore(settingsWith(false)) },
      )
    })

    it("is read again when instruction mode turns on, before the window shows the mode", async () => {
      const engine = instructed()
      const main = fakeMain(answering(engine))
      const settings = makeSettingsStore(settingsWith(false))
      await following(
        main,
        (next) =>
          Effect.gen(function* () {
            yield* next
            engine.deploy = { ...engine.deploy, instruction: code("echo eu-west-1") }
            main.stream("Events", [event({ _tag: "FieldsChanged", block: "config", fields: [] })])
            expect(viewIn(yield* next, "deploy", "task")?.instruction).toEqual(
              code("echo us-east-1"),
            )
            settings.set(settingsWith(true))
            const on = yield* next
            expect(on.instructionMode).toBe(true)
            expect(viewIn(on, "deploy", "task")?.instruction).toEqual(code("echo eu-west-1"))
            expect(blocksRead(main)).toEqual(["deploy", "config", "build", "config", "deploy"])
          }),
        { settings },
      )
    })

    it("is not read when instruction mode turns off", async () => {
      const main = fakeMain(answering(instructed()))
      const settings = makeSettingsStore(settingsWith(true))
      await following(
        main,
        (next) =>
          Effect.gen(function* () {
            yield* next
            settings.set(settingsWith(false))
            expect((yield* next).instructionMode).toBe(false)
            expect(blocksRead(main)).toEqual(["deploy", "config", "build"])
          }),
        { settings },
      )
    })

    it("is read again when instruction mode turns on while the window reads the session at the start", async () => {
      const engine = instructed()
      const settings = makeSettingsStore(settingsWith(false))
      const main = fakeMain((tag, payload) => {
        if (tag === "GetSession") settings.set(settingsWith(true))
        return answering(engine)(tag, payload)
      })
      await following(
        main,
        (next) =>
          Effect.gen(function* () {
            expect((yield* next).instructionMode).toBe(false)
            expect((yield* next).instructionMode).toBe(true)
            expect(blocksRead(main)).toEqual(["deploy", "config", "build", "deploy"])
          }),
        { settings },
      )
    })

    it("still says the session closed when instruction mode turns on after it closed", async () => {
      const main = fakeMain(answering(instructed()))
      const settings = makeSettingsStore(settingsWith(false))
      await following(
        main,
        (next) =>
          Effect.gen(function* () {
            yield* next
            main.stream("Events", [event({ _tag: "SessionClosed" })])
            expect((yield* next).ended).toBe(
              "This session is closed, so the window shows it as it was left. Open it again with Switch Session.",
            )
            settings.set(settingsWith(true))
            const on = yield* next
            expect(on.instructionMode).toBe(true)
            expect(on.ended).toBe(
              "This session is closed, so the window shows it as it was left. Open it again with Switch Session.",
            )
          }),
        { settings },
      )
    })

    it("ends in the mode the settings last give, however many changes come while it reads", async () => {
      const engine = instructed()
      const settings = makeSettingsStore(settingsWith(false))
      let flipping = false
      const main = fakeMain((tag, payload) => {
        if (flipping && tag === "GetBlock") {
          flipping = false
          settings.set(settingsWith(false))
          settings.set(settingsWith(true))
        }
        return answering(engine)(tag, payload)
      })
      let latest: Live | undefined
      await following(
        main,
        (next) =>
          Effect.gen(function* () {
            yield* next
            flipping = true
            settings.set(settingsWith(true))
            yield* Effect.sleep("100 millis")
            expect(latest?.instructionMode).toBe(true)
          }),
        { settings, shown: (live) => (latest = live) },
      )
    })

    it("stops listening to the settings once the window stops following", async () => {
      const store = makeSettingsStore(settingsWith(false))
      let listening = 0
      const settings: SettingsStore = {
        get: store.get,
        subscribe: (listener) => {
          listening++
          const stop = store.subscribe(listener)
          return () => {
            listening--
            stop()
          }
        },
      }
      const main = fakeMain(answering(instructed()))
      await following(
        main,
        (next) =>
          Effect.gen(function* () {
            yield* next
            expect(listening).toBe(1)
          }),
        { settings },
      )
      expect(listening).toBe(0)
    })

    it("is not read, and nothing is shown again, when a setting other than the mode changes", async () => {
      const engine = instructed()
      const main = fakeMain(answering(engine))
      const settings = makeSettingsStore(settingsWith(true))
      await following(
        main,
        (next) =>
          Effect.gen(function* () {
            yield* next
            settings.set(settingsWith(true, { theme: "dark" }))
            engine.build = task("build", { status: { _tag: "Running" }, actions: ["cancel"] })
            main.stream("Events", [
              event({ _tag: "BlockStatusChanged", block: "build", status: { _tag: "Running" } }),
            ])
            expect(statusOf(yield* next, "build")).toBe("Running")
            expect(blocksRead(main)).toEqual(["deploy", "config", "build", "build"])
          }),
        { settings },
      )
    })
  })

  it("draws the runbook the session holds once it reloads it: a block it no longer has goes, one it added is read, and one it kept is read again", async () => {
    const engine: Engine = {
      greet: task("greet", { instruction: [{ kind: "code", language: "bash", code: "echo hi" }] }),
      later: task("later"),
    }
    let held = documentOf(HASH, "Before", ["greet", "later"])
    let session: Record<string, unknown> = {}
    const main = fakeMain((tag, payload) =>
      tag === "GetDocument" ? held : answering(engine, session)(tag, payload),
    )
    await following(main, (next) =>
      Effect.gen(function* () {
        const before = yield* next
        expect<unknown>(before.document?.blocks.map((block) => block.id)).toEqual([
          "greet",
          "later",
        ])
        expect([...before.blocks.keys()].sort()).toEqual(["greet", "later"])
        delete engine.later
        engine.greet = task("greet", {
          instruction: [{ kind: "code", language: "bash", code: "echo hello" }],
        })
        engine.added = task("added")
        held = documentOf(RELOADED, "After", ["greet", "added"])
        session = { trust: { trusted: true, hash: RELOADED } }
        main.stream("Events", [
          event({ _tag: "DocumentChanged", hash: RELOADED }),
          event({ _tag: "TrustChanged", trust: { trusted: true, hash: RELOADED } }),
          event({ _tag: "BlockStatusChanged", block: "added", status: { _tag: "Idle" } }),
        ])
        const after = yield* next
        expect(after.ended).toBeUndefined()
        expect<unknown>(after.document?.hash).toBe(RELOADED)
        expect<unknown>(after.document?.blocks.map((block) => block.id)).toEqual(["greet", "added"])
        expect([...after.blocks.keys()].sort()).toEqual(["added", "greet"])
        expect(viewIn(after, "greet", "task")?.instruction).toEqual([
          { kind: "code", language: "bash", code: "echo hello" },
        ])
        expect<unknown>(after.trust).toEqual({ trusted: true, hash: RELOADED })
      }),
    )
  })

  it("reads the runbook again at the start when the session reloaded it after the window read it", async () => {
    const main = fakeMain((tag, payload) =>
      tag === "GetDocument"
        ? documentOf(RELOADED, "After", ["greet"])
        : answering({ greet: task("greet") }, { trust: { trusted: false, hash: RELOADED } })(
            tag,
            payload,
          ),
    )
    await following(main, (next) =>
      Effect.gen(function* () {
        expect<unknown>((yield* next).document?.hash).toBe(RELOADED)
      }),
    )
  })

  it("reads the runbook again at the start, after the session's view, though its hash is the opened one's", async () => {
    const main = fakeMain((tag, payload) =>
      tag === "GetDocument"
        ? documentOf(HASH, "After", ["greet"])
        : answering({ greet: task("greet") })(tag, payload),
    )
    await following(main, (next) =>
      Effect.gen(function* () {
        const live = yield* next
        expect<unknown>(live.document?.hash).toBe(HASH)
        expect<unknown>(live.document?.blocks.map((block) => block.id)).toEqual(["greet"])
        expect(
          main.asked.flatMap(({ tag }) =>
            tag === "GetSession" || tag === "GetDocument" ? [tag] : [],
          ),
        ).toEqual(["GetSession", "GetDocument"])
      }),
    )
  })

  it("shows why the session holds back a reload as its view gives it, then as each ReloadHeldChanged says, until one clears it", async () => {
    const running = { _tag: "Running", blocks: ["greet"] }
    const main = fakeMain(answering({ greet: task("greet") }, { reloadHeld: running }))
    const unreadable = {
      _tag: "Unreadable",
      message: "There is no file at /runbooks/deploy/runbook.mdx.",
    }
    await following(main, (next) =>
      Effect.gen(function* () {
        expect<unknown>((yield* next).reloadHeld).toEqual(running)
        main.stream("Events", [event({ _tag: "ReloadHeldChanged", held: unreadable })])
        expect<unknown>((yield* next).reloadHeld).toEqual(unreadable)
        main.stream("Events", [
          event({ _tag: "TrustChanged", trust: { trusted: true, hash: HASH } }),
        ])
        expect<unknown>((yield* next).reloadHeld).toEqual(unreadable)
        main.stream("Events", [event({ _tag: "ReloadHeldChanged" })])
        expect((yield* next).reloadHeld).toBeUndefined()
      }),
    )
  })

  it("says that a save of the runbook reloads the session, as its view does", async () => {
    for (const reloadsOnSave of [true, undefined] as const) {
      const main = fakeMain(
        answering({ greet: task("greet") }, reloadsOnSave === true ? { reloadsOnSave } : {}),
      )
      await following(main, (next) =>
        Effect.gen(function* () {
          expect((yield* next).reloadsOnSave).toBe(reloadsOnSave)
          main.stream("Events", [event({ _tag: "ReloadHeldChanged" })])
          expect((yield* next).reloadsOnSave).toBe(reloadsOnSave)
        }),
      )
    }
  })

  it("shows that the session stopped watching, as its view or an Unwatched says", async () => {
    const message =
      "Runbooks could not watch /runbooks/deploy/runbook.mdx, or the files it names, for changes."
    const fromView = fakeMain(answering({ greet: task("greet") }, { unwatched: { message } }))
    await following(fromView, (next) =>
      Effect.gen(function* () {
        expect((yield* next).unwatched).toEqual({ message })
      }),
    )
    const fromEvent = fakeMain(answering({ greet: task("greet") }))
    await following(fromEvent, (next) =>
      Effect.gen(function* () {
        expect((yield* next).unwatched).toBeUndefined()
        fromEvent.stream("Events", [event({ _tag: "Unwatched", message })])
        expect((yield* next).unwatched).toEqual({ message })
        fromEvent.stream("Events", [
          event({ _tag: "TrustChanged", trust: { trusted: true, hash: HASH } }),
        ])
        expect((yield* next).unwatched).toEqual({ message })
      }),
    )
  })

  it("shows what is at the runbook's path now, as its view gives it, then as each RunbookOnDiskChanged says, until one clears it", async () => {
    const gone = { _tag: "Gone", path: "/rb/runbook.mdx" } as const
    const changed = { _tag: "Changed", hash: HASH } as const
    const untrusted = { trusted: false, hash: HASH }
    let session: Record<string, unknown> = { runbookOnDisk: gone, trust: untrusted }
    const main = fakeMain((tag, payload) =>
      answering({ greet: task("greet") }, session)(tag, payload),
    )
    const trusted = () => event({ _tag: "TrustChanged", trust: { trusted: true, hash: HASH } })
    await following(main, (next) =>
      Effect.gen(function* () {
        expect(yield* next).toMatchObject({ runbookOnDisk: gone })
        main.stream("Events", [event({ _tag: "RunbookOnDiskChanged", runbookOnDisk: changed })])
        expect(yield* next).toMatchObject({ runbookOnDisk: changed })
        main.stream("Events", [trusted()])
        expect(yield* next).toMatchObject({
          runbookOnDisk: changed,
          trust: { trusted: true, hash: HASH },
        })
        main.stream("Events", [event({ _tag: "RunbookOnDiskChanged" })])
        expect(yield* next).not.toHaveProperty("runbookOnDisk")
        session = { sequence: 9, runbookOnDisk: changed }
        nextEventIs(9)
        main.stream("Events", [trusted()])
        expect(yield* next).toMatchObject({ runbookOnDisk: changed })
      }),
    )
  })

  it("shows that the session is not saved, and why, as its view gives it, then as each NotSavedChanged says, until one clears it", async () => {
    const message =
      "This session is not being saved. The session store could not save a session event: database is locked."
    const main = fakeMain(answering({ greet: task("greet") }, { notSaved: { message } }))
    await following(main, (next) =>
      Effect.gen(function* () {
        expect(yield* next).toMatchObject({ notSaved: { message } })
        main.stream("Events", [event({ _tag: "NotSavedChanged" })])
        expect(yield* next).not.toHaveProperty("notSaved")
        main.stream("Events", [event({ _tag: "NotSavedChanged", notSaved: { message } })])
        expect(yield* next).toMatchObject({ notSaved: { message } })
        main.stream("Events", [
          event({ _tag: "TrustChanged", trust: { trusted: true, hash: HASH } }),
        ])
        expect(yield* next).toMatchObject({ notSaved: { message } })
      }),
    )
  })

  it("shows that the session is not saved when its events jump past the NotSavedChanged that said so, as the view it reads again says", async () => {
    const message =
      "This session is not being saved. The session store could not putEvent: disk full."
    let session: Record<string, unknown> = {}
    const main = fakeMain((tag, payload) =>
      answering({ greet: task("greet") }, session)(tag, payload),
    )
    await following(main, (next) =>
      Effect.gen(function* () {
        expect(yield* next).not.toHaveProperty("notSaved")
        session = { sequence: 7, notSaved: { message } }
        nextEventIs(7)
        main.stream("Events", [
          event({ _tag: "TrustChanged", trust: { trusted: true, hash: HASH } }),
        ])
        expect(yield* next).toMatchObject({ notSaved: { message } })
      }),
    )
  })

  it("takes a standing notice away when its events jump past the NotSavedChanged that cleared it", async () => {
    const message =
      "This session is not being saved. The session store could not putEvent: disk full."
    let session: Record<string, unknown> = { notSaved: { message } }
    const main = fakeMain((tag, payload) =>
      answering({ greet: task("greet") }, session)(tag, payload),
    )
    await following(main, (next) =>
      Effect.gen(function* () {
        expect(yield* next).toMatchObject({ notSaved: { message } })
        session = { sequence: 7 }
        nextEventIs(7)
        main.stream("Events", [
          event({ _tag: "TrustChanged", trust: { trusted: true, hash: HASH } }),
        ])
        expect(yield* next).not.toHaveProperty("notSaved")
      }),
    )
  })

  it("shows the ticks its view gives, then each TickChanged's, an item put back included, and reads them again when its events jump", async () => {
    const first = Schema.decodeSync(TickKey)("a".repeat(16))
    const second = Schema.decodeSync(TickKey)("b".repeat(16))
    let session: Record<string, unknown> = { ticks: { [first]: true } }
    const main = fakeMain((tag, payload) =>
      answering({ greet: task("greet") }, session)(tag, payload),
    )
    await following(main, (next) =>
      Effect.gen(function* () {
        expect((yield* next).ticks).toEqual(new Map([[first, true]]))
        main.stream("Events", [
          event({ _tag: "TickChanged", tick: second, ticked: false }),
          event({ _tag: "TickChanged", tick: first, ticked: false }),
        ])
        expect((yield* next).ticks).toEqual(
          new Map([
            [first, false],
            [second, false],
          ]),
        )
        main.stream("Events", [
          event({ _tag: "TrustChanged", trust: { trusted: true, hash: HASH } }),
        ])
        expect((yield* next).ticks).toEqual(
          new Map([
            [first, false],
            [second, false],
          ]),
        )
        session = { sequence: 9, ticks: { [second]: true } }
        nextEventIs(9)
        main.stream("Events", [
          event({ _tag: "TrustChanged", trust: { trusted: true, hash: HASH } }),
        ])
        expect((yield* next).ticks).toEqual(new Map([[second, true]]))
      }),
    )
  })

  it("has no ticks when its view lists none", async () => {
    const main = fakeMain(answering({ greet: task("greet") }))
    await following(main, (next) =>
      Effect.gen(function* () {
        expect(yield* next).not.toHaveProperty("ticks")
      }),
    )
  })

  it("shows the session's name as its view gives it, then as each SessionRenamed says", async () => {
    const main = fakeMain(answering({ greet: task("greet") }))
    await following(main, (next) =>
      Effect.gen(function* () {
        expect((yield* next).name).toBe("deploy")
        main.stream("Events", [
          event({ _tag: "SessionRenamed", name: "prod-deploy" }),
          event({ _tag: "SessionRenamed", name: "prod-deploy-2" }),
        ])
        expect((yield* next).name).toBe("prod-deploy-2")
        main.stream("Events", [
          event({ _tag: "TrustChanged", trust: { trusted: true, hash: HASH } }),
        ])
        expect((yield* next).name).toBe("prod-deploy-2")
      }),
    )
  })

  it("keeps how the session opened as its first view says, through a reload's", async () => {
    const lastUsed = "2026-11-20T09:00:00.000Z"
    const resumed = {
      resumed: { lastUsed, problems: [{ _tag: "RunbookChanged", blocks: ["greet"] }] },
      finished: { at: "2026-11-21T09:00:00.000Z", block: "greet" },
    }
    let views = 0
    const engine = { greet: task("greet") }
    const main = fakeMain((tag, payload) => {
      if (tag === "GetSession") return sessionView(engine, views++ === 0 ? resumed : {})
      if (tag === "GetDocument") return documentOf(RELOADED, "Reloaded", ["greet"])
      return answering(engine)(tag, payload)
    })
    await following(main, (next) =>
      Effect.gen(function* () {
        const first = yield* next
        expect(JSON.parse(JSON.stringify(first.opened))).toEqual(resumed)
        main.stream("Events", [event({ _tag: "DocumentChanged", hash: RELOADED })])
        const reloaded = yield* next
        expect<unknown>(reloaded.document?.hash).toBe(RELOADED)
        expect(reloaded.opened).toEqual(first.opened)
      }),
    )
    const started = fakeMain(
      answering(engine, { previousFinished: { at: lastUsed, name: "calm-cedar" } }),
    )
    await following(started, (next) =>
      Effect.gen(function* () {
        expect(JSON.parse(JSON.stringify((yield* next).opened))).toEqual({
          previousFinished: { at: lastUsed, name: "calm-cedar" },
        })
      }),
    )
  })

  it("says when the session closes", async () => {
    const main = fakeMain(answering({ greet: task("greet") }))
    await following(main, (next) =>
      Effect.gen(function* () {
        expect((yield* next).ended).toBeUndefined()
        main.stream("Events", [event({ _tag: "SessionClosed" })])
        expect((yield* next).ended).toBe(
          "This session is closed, so the window shows it as it was left. Open it again with Switch Session.",
        )
      }),
    )
  })

  it("says the session ended when its events end, though no event said it closed", async () => {
    const main = fakeMain(answering({ greet: task("greet") }))
    await following(main, (next) =>
      Effect.gen(function* () {
        expect((yield* next).ended).toBeUndefined()
        main.end("Events")
        expect((yield* next).ended).toBe(
          "This session is closed, so the window shows it as it was left. Open it again with Switch Session.",
        )
      }),
    )
  })

  it("says the engine failed when a read dies, rather than showing the session stale", async () => {
    const main = fakeMain((tag, payload) =>
      tag === "GetBlock"
        ? dies({ name: "RangeError", message: "Maximum call stack size exceeded" })
        : answering({ greet: task("greet") })(tag, payload),
    )
    await following(main, (next) =>
      Effect.gen(function* () {
        expect((yield* next).ended).toBe(
          "Something in Runbooks failed, so the window stopped following this runbook. Quit and open it again; if it happens again, report an issue. Details: Maximum call stack size exceeded",
        )
      }),
    )
  })

  it("drops a block the engine no longer has when it reads it, as after a reload that removed it, and keeps following", async () => {
    const engine: Engine = { greet: task("greet"), other: task("other") }
    let removed = false
    const main = fakeMain((tag, payload) =>
      removed && tag === "GetBlock" && (payload as { block: string }).block === "greet"
        ? fails({ _tag: "UnknownBlock", session: SESSION, block: "greet" })
        : answering(engine)(tag, payload),
    )
    await following(main, (next) =>
      Effect.gen(function* () {
        expect([...(yield* next).blocks.keys()].sort()).toEqual(["greet", "other"])
        removed = true
        main.stream("Events", [
          event({
            _tag: "BlockStatusChanged",
            block: "greet",
            status: { _tag: "Done", outcome: "success" },
          }),
        ])
        const dropped = yield* next
        expect(dropped.ended).toBeUndefined()
        expect([...dropped.blocks.keys()]).toEqual(["other"])
        engine.other = task("other", { status: { _tag: "Running" }, actions: ["cancel"] })
        main.stream("Events", [
          event({ _tag: "BlockStatusChanged", block: "other", status: { _tag: "Running" } }),
        ])
        expect(statusOf(yield* next, "other")).toBe("Running")
      }),
    )
  })

  it("says the engine has logged no such event, when it can't start after the view's", async () => {
    const main = fakeMain(answering({ greet: task("greet") }))
    await following(main, (next) =>
      Effect.gen(function* () {
        expect((yield* next).ended).toBeUndefined()
        main.end("Events", fails({ _tag: "UnknownSequence", session: SESSION, after: 4, next: 2 }))
        expect((yield* next).ended).toBe(
          "Something in Runbooks failed, so the window stopped following this runbook. Quit and open it again; if it happens again, report an issue. Details: The session's log has no event 4.",
        )
      }),
    )
  })

  it("says the engine did not answer when the bridge refuses a read", async () => {
    const main = fakeMain(answering({ greet: task("greet") }))
    const refusing: FakeMain = {
      ...main,
      bridge: {
        ...main.bridge,
        send: (text) => {
          if (text.includes('"tag":"GetBlock"')) throw new Error("over the bridge's cap")
          main.bridge.send(text)
        },
      },
    }
    await following(refusing, (next) =>
      Effect.gen(function* () {
        expect((yield* next).ended).toBe(
          "Runbooks stopped responding, so the window stopped following this runbook. Quit and open it again. Details: The window couldn't send its request.",
        )
      }),
    )
  })

  it("says what failed when the engine can't give the session, instead of showing it stale", async () => {
    const main = fakeMain((tag) =>
      tag === "GetSession" ? fails({ _tag: "UnknownSession", session: SESSION }) : undefined,
    )
    await following(main, (next) =>
      Effect.gen(function* () {
        expect((yield* next).ended).toBe(
          "This session is closed, so the window shows it as it was left. Open it again with Switch Session.",
        )
      }),
    )
  })
})
