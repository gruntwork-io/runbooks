import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Schema, Scope } from "effect"
import { DocumentView, SessionId, Settings } from "@runbooks/core/protocol"
import { type EngineBridge, makeEngineClient } from "../engine.ts"
import { dies, fails, fakeMain } from "../fakeMain.ts"
import { type Following, FollowingContext, followingOf } from "../following.ts"
import { makeLiveStore } from "../live.ts"
import { installDom } from "../testDom.ts"

// The window's modules load in a page, as in the app (testDom.ts).
const uninstall = installDom()
afterAll(uninstall)
const { FilesSplit } = await import("./filesPanel.tsx")
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")

// The divider's saves, over the steps each seed draws: the person's
// gestures (a press, its moves, its release or cancel, a double-click
// reset, an arrow key, a reset or key during a press) between the engine
// taking an ask (keeping its width, refusing it, or keeping it and losing
// the answer), its watch reading the settings once for any number of
// changes, main sending the window its oldest message, and another window
// changing the width. A seed draws the same steps on every run, and each
// step runs to its end before the next: the test waits for every message
// main sent, then for the window's scheduled work. Each rule is a test.
//
// Main sends in order here. An answer and a `WatchSettings` chunk sent out
// of order have a known counterexample, left to its own fix: the
// "settings answer that reaches the window after a newer chunk" row of
// .more9s/rebuild.md's Follow-ups owed.

/** The seeds drawn: a failure names its seed, which draws its steps again. */
const SEEDS = Array.from({ length: 200 }, (_, n) => n + 1)
/** The person's and the engine's steps a seed draws, at the least and the most, before the engine answers what is left. */
const FEWEST_STEPS = 6
const MOST_STEPS = 14
/** The engine steps after those that answer every ask left, at most: each ask takes four at most. */
const MOST_ENGINE_STEPS = 4 * (MOST_STEPS + 1)

/**
 * The divider's rules in the test's own numbers, so a change to the
 * window's fails it: a press drags once it moves past 4px, an arrow key
 * moves 16px, and in the 1280px split the runbook is 400 to 848px wide.
 */
const THRESHOLD = 4
const KEY = 16
const SPLIT = 1280
const NARROWEST = 400
const WIDEST = SPLIT - 432
/** The pane's width while the split shows the layout's own: jsdom lays nothing out, so the test gives it. */
const LAYOUT = 600
/** Where each press starts. */
const PRESS_X = 600
/**
 * How far past its last move a release is reported: the pointer can go on
 * between the last move the divider heard and the button coming up. The
 * divider keeps the width of its last drag, as today's does.
 */
const RELEASE_PAST = 40
const clamp = (width: number) => Math.round(Math.max(NARROWEST, Math.min(width, WIDEST)))

/** How far a move goes from its press: within the threshold, just past it, and to either bound. */
const MOVES: ReadonlyArray<number> = [
  0, 1, 2, -2, 3, 4, -4, 5, -5, 10, -10, 50, -50, 120, -300, 400,
]

/**
 * The timer turns main's message may take to reach the window: `fakeMain`
 * sends each on a timer of its own, which an answer sets only once its
 * promise settles.
 */
const MOST_WAITS = 20
/**
 * The immediate turns the window gets once main's messages arrived, past
 * the one act takes: Effect's scheduler resumes fibers, and React's act
 * flushes renders, on `setImmediate`. A margin: with none, each seed draws
 * the steps it draws with 32.
 */
const TURNS = 8

const SESSION = Schema.decodeSync(SessionId)("3fa85f64-5717-4562-b3fc-2c963f66afa6")
const SETTINGS = {
  theme: "system",
  instructionMode: false,
  runbookWidth: LAYOUT,
  askAboutGeneratedFiles: true,
  caBundleFile: null,
  proxy: null,
  agentAccess: false,
  confirmAgentRuns: true,
  hiddenInRunbooks: [],
}
/** The runbook the window follows: the split reads nothing of it. */
const OPENED = Schema.decodeUnknownSync(DocumentView)({
  hash: `sha256:${"0".repeat(64)}`,
  tree: { type: "root", children: [] },
  blocks: [],
  warnings: [],
})

type Width = Settings["runbookWidth"]

/** The settings the engine holds with the runbook `width`, as main sends them. */
const settingsWith = (width: Width) => ({
  settings: { ...SETTINGS, runbookWidth: width },
  file: "/s.json",
  problems: [],
})

/** The width a `ChangeSettings` from the divider asks for. */
const askedWidth = Schema.decodeUnknownSync(
  Schema.Struct({ changes: Schema.Struct({ runbookWidth: Settings.fields.runbookWidth }) }),
)

/** What the engine makes of an ask it takes. */
type Outcome = "applied" | "refused" | "lost"

/** Main's answer to an ask the engine took, which holds `holds` after it. */
const answerOf = (outcome: Outcome, holds: Width) => {
  switch (outcome) {
    case "applied":
      return { _tag: "Changed", settings: settingsWith(holds) }
    case "refused":
      return fails({ _tag: "SettingsNotSaved", file: "/s.json", message: "The disk is full." })
    case "lost":
      return dies({ name: "Error", message: "The answer was lost." })
    default: {
      const unhandled: never = outcome
      throw new Error(`No such outcome: ${JSON.stringify(unhandled)}`)
    }
  }
}

/** What a step says the engine did with an ask, by its outcome. */
const TOOK = {
  applied: "keeps",
  refused: "refuses",
  lost: "keeps, and loses the answer for,",
} satisfies Record<Outcome, string>

type Step =
  | { readonly _tag: "Press" }
  | { readonly _tag: "Move"; readonly dx: number }
  | { readonly _tag: "Release" }
  | { readonly _tag: "Cancel" }
  | { readonly _tag: "Reset" }
  | { readonly _tag: "Key"; readonly key: "ArrowLeft" | "ArrowRight" }
  /** The engine takes the ask at `index`, counted around those main has taken. */
  | { readonly _tag: "Take"; readonly outcome: Outcome; readonly index: number }
  /** The engine's watch reads the settings it holds, once for every change since it last read. */
  | { readonly _tag: "Watch" }
  /** Main sends the window its oldest message. */
  | { readonly _tag: "Send" }
  | { readonly _tag: "Elsewhere"; readonly width: Width }

/** A message main has for the window: an ask's answer, or the settings the watch read. */
type Message =
  | { readonly _tag: "Answer"; readonly width: Width; readonly send: () => void }
  | { readonly _tag: "Settings"; readonly width: Width }

/** A source of 32-bit numbers, the same for a seed (mulberry32). */
function numbers(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), state | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return (mixed ^ (mixed >>> 14)) >>> 0
  }
}

const nextTimer = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0)
  })
const nextImmediate = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve)
  })

const scopes: Scope.Closeable[] = []
const stops: Array<() => void> = []
afterEach(async () => {
  cleanup()
  for (const stop of stops.splice(0)) stop()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
})

/** What a seed's steps did, and how each rule broke, if it did. */
interface Played {
  readonly steps: ReadonlyArray<string>
  /** The first time an ask was out, no press on, and the window showed another width than the last ask's. */
  readonly whileOut: string | undefined
  /** The width the window showed, and the engine held, once settled, when they differ. */
  readonly settled: string | undefined
}

/** Draws and runs `seed`'s steps against a split whose settings start at the layout's width. */
async function play(seed: number): Promise<Played> {
  const draw = numbers(seed)
  const below = (count: number) => draw() % count
  const one = <A,>(items: ReadonlyArray<A>): A => {
    const item = items[below(items.length)]
    if (item === undefined) throw new Error("Nothing to draw from.")
    return item
  }
  /** The engine keeps an ask 7 times in 10, refuses it 2, and keeps it and loses the answer 1. */
  const outcome = (): Outcome => {
    const tenth = below(10)
    return tenth < 7 ? "applied" : tenth < 9 ? "refused" : "lost"
  }

  let holds: Width = LAYOUT
  /** The asks main took and the engine has not, oldest first. */
  const taken: Array<{ readonly width: Width; readonly answer: (value: unknown) => void }> = []
  /** The engine holds a change its watch has not read. */
  let unread = false
  /** What main has for the window and has not sent, oldest first. */
  const outbox: Message[] = []
  /** The messages main sent, and those the window heard. */
  let said = 0
  let heard = 0

  const main = fakeMain((tag, payload) => {
    switch (tag) {
      case "GetGeneratedFiles":
        said++
        return { folder: "/work/3fa85f64/generated", files: [] }
      case "GetRepositories":
        said++
        return []
      case "ChangeSettings": {
        const width = askedWidth(payload).changes.runbookWidth
        return new Promise((answer) => {
          taken.push({ width, answer })
        })
      }
      default:
        return undefined
    }
  })
  const bridge: EngineBridge = {
    send: main.bridge.send,
    onMessage: (listener) =>
      main.bridge.onMessage((message) => {
        heard++
        listener(message)
      }),
  }
  /** Lets every message main sent reach the window, then the window run what they and the step set off. */
  const settle = () =>
    act(async () => {
      for (let wait = 0; heard < said; wait++) {
        if (wait === MOST_WAITS)
          throw new Error(`The window heard ${heard} of the ${said} messages main sent.`)
        await nextTimer()
      }
      for (let turn = 0; turn < TURNS; turn++) await nextImmediate()
    })

  const scope = await Effect.runPromise(Scope.make())
  scopes.push(scope)
  const engine = await Effect.runPromise(Scope.provide(makeEngineClient(bridge), scope))
  const followed = followingOf(engine, SESSION, {
    document: OPENED,
    settings: Schema.decodeUnknownSync(Settings)(settingsWith(holds).settings),
  })
  stops.push(followed.start())
  const following: Following = { ...followed, live: makeLiveStore() }
  const { container } = render(
    <FollowingContext value={following}>
      <FilesSplit engine={engine} session={SESSION}>
        <main className="app-main">The runbook</main>
      </FilesSplit>
    </FollowingContext>,
  )
  const split = container.querySelector<HTMLElement>(".files-split")
  const runbook = split?.querySelector<HTMLElement>(".app-main")
  if (split === null || runbook === null || runbook === undefined) throw new Error("no split")
  const divider = screen.getByRole("separator", { name: "Resize the runbook" })
  /** The width the split shows, as its CSS says: null for the layout's own. */
  const shown = (): Width =>
    split.dataset.sized === undefined
      ? null
      : Number.parseFloat(split.style.getPropertyValue("--runbook-width"))
  runbook.getBoundingClientRect = () => DOMRect.fromRect({ width: shown() ?? LAYOUT, height: 900 })
  Object.defineProperty(split, "clientWidth", { configurable: true, value: SPLIT })
  let captured = false
  Object.assign(divider, {
    setPointerCapture: () => (captured = true),
    hasPointerCapture: () => captured,
    releasePointerCapture: () => (captured = false),
  })
  await settle()
  const watches = main.asked.filter(({ tag }) => tag === "WatchSettings").length
  if (watches !== 1) throw new Error(`The window opened ${watches} settings watches.`)

  /** What each step did, for a failure to name. */
  const steps: string[] = []
  /** The widths the gestures asked for, in order. */
  const asks: Width[] = []
  let answered = 0
  let press:
    | { readonly pane: number; readonly dx: number; readonly dragged: number | undefined }
    | undefined
  let whileOut: string | undefined
  const px = (width: Width) => (width === null ? "the layout's" : `${width}px`)
  const ask = (width: Width) => {
    asks.push(width)
    return `asks for ${px(width)}`
  }

  /** Runs `step`, and gives what it did. */
  const run = (step: Step): string => {
    switch (step._tag) {
      case "Press":
        fireEvent.pointerDown(divider, { button: 0, pointerId: 1, clientX: PRESS_X })
        press = { pane: shown() ?? LAYOUT, dx: 0, dragged: undefined }
        return "press"
      case "Move": {
        if (press === undefined) throw new Error("A move with no press.")
        fireEvent.pointerMove(divider, { pointerId: 1, clientX: PRESS_X + step.dx })
        const drags = press.dragged !== undefined || Math.abs(step.dx) > THRESHOLD
        press = { ...press, dx: step.dx, dragged: drags ? clamp(press.pane + step.dx) : undefined }
        return `move ${step.dx}`
      }
      case "Release": {
        if (press === undefined) throw new Error("A release with no press.")
        fireEvent.pointerUp(divider, { pointerId: 1, clientX: PRESS_X + press.dx + RELEASE_PAST })
        const { dragged } = press
        press = undefined
        return dragged === undefined ? "release" : `release, ${ask(dragged)}`
      }
      case "Cancel": {
        if (press === undefined) throw new Error("A cancel with no press.")
        fireEvent.pointerCancel(divider, { pointerId: 1, clientX: 0 })
        const { dragged } = press
        press = undefined
        return dragged === undefined ? "cancel" : `cancel, ${ask(dragged)}`
      }
      case "Reset":
        fireEvent.doubleClick(divider)
        return `reset, ${ask(null)}`
      case "Key": {
        const from = shown() ?? LAYOUT
        fireEvent.keyDown(divider, { key: step.key })
        return `${step.key}, ${ask(clamp(from + (step.key === "ArrowLeft" ? -KEY : KEY)))}`
      }
      case "Take": {
        const [took] = taken.splice(step.index % taken.length, 1)
        if (took === undefined) throw new Error("The engine took an ask main has not.")
        if (step.outcome !== "refused") {
          holds = took.width
          unread = true
        }
        const value = answerOf(step.outcome, holds)
        outbox.push({ _tag: "Answer", width: took.width, send: () => took.answer(value) })
        return `the engine ${TOOK[step.outcome]} ${px(took.width)}`
      }
      case "Watch":
        unread = false
        outbox.push({ _tag: "Settings", width: holds })
        return `the watch reads ${px(holds)}`
      case "Send": {
        const message = outbox.shift()
        if (message === undefined) throw new Error("Main has nothing to send.")
        if (message._tag === "Answer") {
          said++
          answered++
          message.send()
          return `the window hears the answer for ${px(message.width)}`
        }
        said += watches
        main.stream("WatchSettings", [settingsWith(message.width)])
        return `the window hears the settings, ${px(message.width)}`
      }
      case "Elsewhere":
        holds = step.width
        unread = true
        return `another window keeps ${px(step.width)}`
      default: {
        const unhandled: never = step
        throw new Error(`No such step: ${JSON.stringify(unhandled)}`)
      }
    }
  }

  /** Runs `step` to its end, then checks that the window shows the width asked for last while an ask is out. */
  const take = async (step: Step) => {
    steps.push(run(step))
    await settle()
    const last = asks.at(-1)
    if (whileOut === undefined && press === undefined && answered < asks.length && shown() !== last)
      whileOut = `after "${steps.at(-1)}", the window shows ${px(shown())} while the ask for ${px(last ?? null)} is out`
  }
  const length = FEWEST_STEPS + below(MOST_STEPS - FEWEST_STEPS + 1)
  for (let n = 0; n < length; n++) {
    // Each step that can come next, with its weight.
    const choices: Array<readonly [number, Step]> = []
    if (press === undefined) choices.push([15, { _tag: "Press" }])
    else
      choices.push(
        [40, { _tag: "Move", dx: one(MOVES) }],
        [12, { _tag: "Release" }],
        [5, { _tag: "Cancel" }],
      )
    const during = press === undefined ? 10 : 4
    choices.push(
      [during, { _tag: "Reset" }],
      [during, { _tag: "Key", key: below(2) === 0 ? "ArrowLeft" : "ArrowRight" }],
      [4, { _tag: "Elsewhere", width: one<Width>([null, 500, 700]) }],
    )
    if (taken.length > 0) choices.push([20, { _tag: "Take", outcome: outcome(), index: below(4) }])
    if (unread) choices.push([15, { _tag: "Watch" }])
    if (outbox.length > 0) choices.push([20, { _tag: "Send" }])
    let at = below(choices.reduce((total, [weight]) => total + weight, 0))
    for (const [weight, step] of choices) {
      if (at < weight) {
        await take(step)
        break
      }
      at -= weight
    }
  }
  // The press ends, then the engine answers every ask and main sends all it has.
  if (press !== undefined) await take(below(4) === 0 ? { _tag: "Cancel" } : { _tag: "Release" })
  for (let n = 0; taken.length > 0 || unread || outbox.length > 0; n++) {
    if (n === MOST_ENGINE_STEPS) throw new Error(`The engine had work left after ${n} steps.`)
    await take(
      taken.length > 0
        ? { _tag: "Take", outcome: outcome(), index: 0 }
        : unread
          ? { _tag: "Watch" }
          : { _tag: "Send" },
    )
  }
  const settled =
    shown() === holds
      ? undefined
      : `the window shows ${px(shown())} while the engine holds ${px(holds)}`
  return { steps, whileOut, settled }
}

/** Each seed's steps, run once for both rules. */
const plays = new Map<number, Promise<Played>>()

/** How `rule` broke in `seed`'s steps, naming the seed and the steps, or undefined. */
const broke = async (seed: number, rule: "whileOut" | "settled") => {
  const playing = plays.get(seed) ?? play(seed)
  plays.set(seed, playing)
  const played = await playing
  const how = played[rule]
  return how === undefined ? undefined : `seed ${seed}: ${how}\nsteps: ${played.steps.join(" | ")}`
}

describe("the divider's saves, in sequences of gestures and engine steps drawn from seeds", () => {
  it.each(SEEDS)(
    "while an ask is out and no press is on, the window shows the last ask's width: seed %d",
    async (seed) => {
      expect(await broke(seed, "whileOut")).toBeUndefined()
    },
  )

  it.each(SEEDS)("when settled, the window shows the engine's width: seed %d", async (seed) => {
    expect(await broke(seed, "settled")).toBeUndefined()
  })
})
