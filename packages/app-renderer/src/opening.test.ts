import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Schema } from "effect"
import {
  BlockView,
  DocumentBlock,
  DocumentView,
  SessionView,
  TrustState,
} from "@runbooks/core/protocol"
import { type Live, makeLiveStore, type Opened } from "./live.ts"
import type { Place } from "./place.ts"
import { installDom } from "./testDom.ts"
import { quickTimers } from "./test-utils/quickTimers.ts"
import { withCanRun } from "./test-utils/canRun.ts"

const uninstall = installDom()
afterAll(uninstall)
const { makeOpening, movesOn } = await import("./opening.ts")
quickTimers()

const HASH = `sha256:${"0".repeat(64)}`
const SPAN = { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } }
const STEPS = ["build", "tag", "announce"]

const document = Schema.decodeUnknownSync(DocumentView)({
  hash: HASH,
  tree: { type: "root", children: STEPS.map((_, index) => ({ type: "block", index })) },
  blocks: STEPS.map((id, index) => ({
    _tag: "Configured",
    index,
    tag: "Example",
    block: "Example",
    class: "task",
    id,
    span: SPAN,
    step: true,
    effects: ["process"],
  })),
  warnings: [],
})

const lastBroken: DocumentView = {
  ...document,
  blocks: [
    ...document.blocks.slice(0, 2),
    Schema.decodeUnknownSync(DocumentBlock)({
      _tag: "Misconfigured",
      index: 2,
      tag: "Example",
      block: "Example",
      class: "task",
      span: SPAN,
      step: true,
      errors: [
        {
          _tag: "ConfigError",
          code: "badProp",
          message: "<Example> needs the `command` prop.",
          location: { file: "/work/deploy/runbook.mdx", span: SPAN },
        },
      ],
    }),
  ],
}

const DONE = { _tag: "Done", outcome: "success" }
const IDLE = { _tag: "Idle" }
const UNTRUSTED = { _tag: "Blocked", by: [{ _tag: "Untrusted" }] }
const FAILED = { _tag: "Failed", error: { _tag: "TaskFailed", message: "no" } }

const viewsOf = (statuses: Record<string, unknown>, more: Record<string, unknown> = {}) =>
  new Map(
    Object.entries(statuses).map(([block, status]) => [
      block,
      Schema.decodeUnknownSync(BlockView)(
        withCanRun({
          block,
          tag: "Example",
          class: "task",
          status,
          actions: [],
          outputs: {},
          ...more,
        }),
      ),
    ]),
  )

const ASKED = {
  question: {
    subject: "s",
    subjectLabel: "s",
    heading: "The folder is already there",
    message: "Use it?",
    choices: [{ key: "use", label: "Use existing", does: "It uses it." }],
    origin: "agent",
  },
}

const trusted = Schema.decodeUnknownSync(TrustState)({ trusted: true, hash: HASH })
const distrusted = Schema.decodeUnknownSync(TrustState)({ trusted: false, hash: HASH })

const openedFrom = (fields: Record<string, unknown>): Opened => {
  const view = Schema.decodeUnknownSync(Schema.toCodecJson(SessionView))({
    session: "0199a5c2-7e3b-7c4d-9a1f-3b2c4d5e6f70",
    name: "brave-badger",
    path: "/work/deploy/runbook.mdx",
    trust: { trusted: true, hash: HASH },
    blocks: [],
    shown: [],
    warnings: [],
    ...fields,
  })
  return {
    ...(view.resumed === undefined ? {} : { resumed: view.resumed }),
    ...(view.finished === undefined ? {} : { finished: view.finished }),
  }
}

const AT = "2026-01-02T03:04:05.000Z"

const STARTED = viewsOf({ build: DONE, tag: IDLE, announce: IDLE })

const viewed = (more: Partial<Live> = {}): Live => ({
  blocks: STARTED,
  document,
  trust: trusted,
  opened: openedFrom({ resumed: { lastUsed: AT, problems: [] } }),
  ...more,
})

const stops: Array<() => void> = []
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
})

const opening = (place?: Place) => {
  const live = makeLiveStore()
  const store = makeOpening({ live, place })
  stops.push(store.start())
  return {
    live,
    store,
    at: () => store.get().at,
    hidden: () => !store.get().known && !store.get().late,
  }
}

const afterView = (more: Partial<Live> = {}, place?: Place) => {
  const one = opening(place)
  one.live.set(viewed(more))
  return one
}

const NEXT = { _tag: "Next", step: 1, trusted: false } as const

const key = (name: string, more: KeyboardEventInit = {}) =>
  new KeyboardEvent("keydown", { key: name, bubbles: true, ...more })

describe("where a runbook opens", () => {
  it("is hidden until the states are in, and then goes to the next step of a started one", () => {
    const { live, at, hidden } = opening()
    expect(at()).toEqual({ _tag: "Unknown" })
    expect(hidden()).toBe(true)
    live.set({ blocks: new Map() })
    expect(hidden()).toBe(true)
    live.set(viewed())
    expect(at()).toEqual(NEXT)
    expect(hidden()).toBe(false)
  })

  it("has decided before what subscribed after it hears of the states", () => {
    const { live, at } = opening()
    const seen: string[] = []
    live.subscribe(() => seen.push(at()._tag))
    live.set(viewed())
    expect(seen).toEqual(["Next"])
  })

  it.each([
    ["a step has failed", viewsOf({ build: FAILED, tag: IDLE, announce: IDLE }), 0],
    ["a later step is done", viewsOf({ build: IDLE, tag: DONE, announce: IDLE }), 0],
    ["a step still runs", viewsOf({ build: DONE, tag: { _tag: "Running" }, announce: IDLE }), 1],
  ])("goes to the next step when %s", (_, blocks, step) => {
    expect(afterView({ blocks }).at()).toEqual({ ...NEXT, step })
  })

  it.each([
    ["no step is done or has failed", { blocks: viewsOf({ build: IDLE, tag: IDLE }) }],
    ["every step is done", { blocks: viewsOf({ build: DONE, tag: DONE, announce: DONE }) }],
    [
      "the only one left can't run",
      { document: lastBroken, blocks: viewsOf({ build: DONE, tag: DONE }) },
    ],
    [
      "none of those left can be done now",
      { blocks: viewsOf({ build: DONE, tag: UNTRUSTED, announce: UNTRUSTED }) },
    ],
    [
      "the runbook was finished in this session",
      { opened: openedFrom({ finished: { at: AT, block: "build" } }) },
    ],
    [
      "it was finished when it was saved",
      { opened: openedFrom({ resumed: { lastUsed: AT, problems: [], finishedAt: AT } }) },
    ],
    [
      "it was finished, and waits for trust",
      { trust: distrusted, opened: openedFrom({ finished: { at: AT, block: "build" } }) },
    ],
    ["the session has ended", { ended: "The session closed." }],
  ] as const)("stays at its top when %s", (_, more) => {
    expect(afterView(more).at()).toEqual({ _tag: "Stays" })
  })

  it("goes past a sign-in whose saved login is checked again, to the step that waits for it alone", () => {
    const by = [{ _tag: "WaitingFor", block: "build", capability: "env" }]
    const signIn = (more: Record<string, unknown>) =>
      new Map([
        ...viewsOf({ tag: { _tag: "Blocked", by }, announce: IDLE }),
        ...viewsOf({ build: { _tag: "Running" } }, { class: "credential", ...more }),
      ])
    expect(afterView({ blocks: signIn({ checkingSavedLogin: true }) }).at()).toEqual(NEXT)
  })

  it("takes a sign-in alone as having started a resumed session, and not a new one", () => {
    const [first, ...rest] = document.blocks
    const signIn = { ...first, class: "credential" } as DocumentView["blocks"][number]
    const signedIn = {
      document: { ...document, blocks: [signIn, ...rest] },
      blocks: viewsOf({ build: DONE, tag: IDLE, announce: IDLE }),
    }
    expect(afterView(signedIn).at()).toEqual(NEXT)
    expect(afterView({ ...signedIn, opened: {} }).at()).toEqual({ _tag: "Stays" })
    expect(afterView({ opened: {} }).at()).toEqual(NEXT)
  })

  it("counts a step marked as done in instruction mode, and asks for no trust there", () => {
    const blocks = viewsOf({ build: IDLE }, { markedDone: true })
    const { at } = afterView({ blocks, trust: distrusted, instructionMode: true })
    expect(at()).toEqual(NEXT)
  })

  it("stays where a reload left it", () => {
    const place: Place = { session: "s", page: 0, at: { _tag: "Top" } }
    expect(afterView({}, place).at()).toEqual({ _tag: "Stays" })
  })

  it("brings what an agent asks about into view before anything else", () => {
    const blocks = viewsOf({ announce: IDLE }, ASKED)
    expect(afterView({ blocks }).at()).toEqual({ _tag: "Stays", asked: "announce" })
  })

  it.each([
    ["a wheel event", () => window.dispatchEvent(new window.Event("wheel"))],
    ["a press of the pointer", () => window.dispatchEvent(new window.Event("pointerdown"))],
    ["a key", () => window.dispatchEvent(key("Tab"))],
    ["a held arrow", () => window.dispatchEvent(key("ArrowDown", { repeat: true }))],
  ])("stays when %s comes before the states", (_, act) => {
    const { live, at } = opening()
    act()
    live.set(viewed())
    expect(at()).toEqual({ _tag: "Stays", left: new Set() })
  })

  it("takes no shortcut, modifier or key held from a menu as going on", () => {
    expect(movesOn(key("Enter", { repeat: true }))).toBe(false)
    expect(movesOn(key("Shift"))).toBe(false)
    expect(movesOn(key("r", { metaKey: true }))).toBe(false)
  })

  it("doesn't move a person who was using the page to what an agent asks about", () => {
    const { live, at } = opening()
    window.dispatchEvent(key("Tab"))
    const blocks = viewsOf({ announce: IDLE }, ASKED)
    live.set(viewed({ blocks }))
    expect(at()).toEqual({ _tag: "Stays", left: new Set(["question announce s"]) })
  })

  it("shows the page after half a second with no answer, and still goes to the next step", async () => {
    const from = performance.now()
    const { live, at, hidden } = opening()
    while (hidden()) await Bun.sleep(5)
    expect(performance.now() - from).toBeWithin(500, 510)
    expect(at()).toEqual({ _tag: "Unknown" })
    live.set(viewed())
    expect(at()).toEqual(NEXT)
  })

  it("shows the page for what a person asks for on it, and goes nowhere by itself after that", () => {
    const { live, store, at, hidden } = opening()
    store.ask()
    expect(hidden()).toBe(false)
    expect(store.get().known).toBe(false)
    live.set(viewed())
    expect(at()).toEqual({ _tag: "Stays", left: new Set() })
  })

  it("keeps Next step for once, still hidden, until the person goes on in another way", () => {
    const { live, store, at, hidden } = opening()
    store.askNext(true)
    expect(hidden()).toBe(true)
    window.dispatchEvent(key("j", { ctrlKey: true, repeat: true }))
    live.set(viewed())
    expect(at()).toEqual({ _tag: "Stays", left: new Set() })
    expect([store.takeNext(), store.takeNext()]).toEqual([{ byShortcut: true }, undefined])
    for (const goOn of [
      () => window.dispatchEvent(key("Tab")),
      () => window.dispatchEvent(new Event("pointerdown")),
      () => window.dispatchEvent(new Event("wheel")),
      () => store.ask(),
    ]) {
      store.askNext(false)
      goOn()
      expect(store.takeNext()).toBeUndefined()
    }
  })

  it.each([
    ["an error", { blocks: new Map(), ended: "The window stopped following this runbook." }],
    ["a session that ended", { blocks: new Map(), ended: "The session closed." }],
  ])("shows the page at once after %s", (_, now) => {
    const { live, at, hidden } = opening()
    live.set(now)
    expect(hidden()).toBe(false)
    expect(at()).toEqual({ _tag: "Stays" })
  })
})

describe("a runbook that waits for trust", () => {
  const waiting = () =>
    afterView({
      trust: distrusted,
      blocks: viewsOf({ build: DONE, tag: UNTRUSTED, announce: UNTRUSTED }),
    })

  const ready = viewsOf({ build: DONE, tag: IDLE, announce: IDLE })

  it("waits at its top, and goes to the next step once trusted", () => {
    const { live, store, at } = waiting()
    expect(at()).toEqual({ _tag: "Waits" })
    live.set(viewed({ blocks: ready }))
    expect(at()).toEqual({ _tag: "Waits" })
    store.trusted(true)
    expect(at()).toEqual({ ...NEXT, trusted: true })
  })

  const press = () => window.dispatchEvent(new window.Event("pointerdown"))
  const untrusting = {
    trust: distrusted,
    blocks: viewsOf({ build: DONE, tag: UNTRUSTED, announce: UNTRUSTED }),
  }

  it.each([
    ["Find", (store: ReturnType<typeof opening>["store"]) => store.ask()],
    ["Next step", (store: ReturnType<typeof opening>["store"]) => store.askNext(false)],
  ])("goes to the next step once trusted when %s is pressed before trust is read", (_, ask) => {
    const { live, store, at } = opening()
    press()
    ask(store)
    live.set(viewed(untrusting))
    expect(at()).toEqual({ _tag: "Waits" })
    live.set(viewed({ blocks: ready }))
    store.trusted(true)
    expect(at()).toEqual({ ...NEXT, trusted: true })
  })

  it("stays where the person went on to after asking, before trust is read", () => {
    const { live, store, at } = opening()
    store.ask()
    window.dispatchEvent(new window.Event("wheel"))
    live.set(viewed(untrusting))
    expect(at()).toEqual({ _tag: "Stays", left: new Set() })
  })

  it("stays with what was chosen after asking, before trust is read", () => {
    const { live, store, at } = opening()
    store.ask()
    store.forget()
    live.set(viewed(untrusting))
    live.set(viewed({ blocks: ready }))
    store.trusted(true)
    expect(at()).toEqual({ _tag: "Stays", left: new Set() })
  })

  it("waits for the states where trust is read before them", () => {
    const { live, store, at } = waiting()
    live.set(viewed({ blocks: viewsOf({ build: DONE, tag: UNTRUSTED, announce: UNTRUSTED }) }))
    store.trusted(true)
    expect(at()).toEqual({ _tag: "Waits" })
    live.set(viewed({ blocks: ready }))
    expect(at()).toEqual({ ...NEXT, trusted: true })
  })

  it.each([
    ["nothing is done", viewsOf({ build: IDLE, tag: IDLE })],
    ["every step is done", viewsOf({ build: DONE, tag: DONE, announce: DONE })],
  ])("stays where it is once trusted when %s", (_, blocks) => {
    const { live, store, at } = waiting()
    live.set(viewed({ blocks }))
    store.trusted(true)
    expect(at()).toEqual({ _tag: "Stays" })
  })

  it.each([
    [
      "trusting took the page somewhere else",
      (store: { trusted: (go: boolean) => void }) => store.trusted(false),
    ],
    ["the person went somewhere else", (store: { forget: () => void }) => store.forget()],
  ])("goes nowhere once %s", (_, happen) => {
    const { live, store, at } = waiting()
    happen(store)
    live.set(viewed({ blocks: ready }))
    store.trusted(true)
    expect(at()).toEqual({ _tag: "Stays" })
  })

  it("forgets nothing once it goes to the next step", () => {
    const { store, at } = afterView()
    store.forget()
    store.trusted(false)
    expect(at()).toEqual(NEXT)
  })
})
