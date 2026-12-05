import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test"
import {
  CARD_TIME_MS,
  MIN_CARD_TIME_MS,
  makeColourer,
  PAGE_TIME_MS,
  type SyntaxWorker,
} from "./colourer.ts"
import { type ColourRequest, isRecord } from "./syntaxMessages.ts"
import type { Token } from "./syntaxTokens.ts"

// What the colourer holds whatever its workers do and whenever they do it:
// over workers a test controls, which start late or fail or answer what
// they shouldn't, on a clock a test moves. The colourer's own tests
// (colourer.test.ts) run it over the syntax worker on the real clock.

// The clock. The colourer reads `performance.now` and sets timers by the
// globals, so each test replaces them, and puts them back after.

let now = 0
interface Timer {
  readonly at: number
  readonly run: () => void
  readonly id: number
  cancelled: boolean
}
let timers: Timer[] = []
let lastTimer = 0
const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout
const realNow = performance.now.bind(performance)

const resetClock = () => {
  now = 0
  timers = []
  lastTimer = 0
}
const installClock = () => {
  resetClock()
  Reflect.set(globalThis, "setTimeout", (fn: () => void, ms = 0) => {
    lastTimer += 1
    timers.push({ at: now + ms, run: fn, id: lastTimer, cancelled: false })
    return lastTimer
  })
  Reflect.set(globalThis, "clearTimeout", (id: number) => {
    for (const timer of timers) if (timer.id === id) timer.cancelled = true
  })
  Object.defineProperty(performance, "now", { value: () => now, configurable: true })
}
const uninstallClock = () => {
  globalThis.setTimeout = realSetTimeout
  globalThis.clearTimeout = realClearTimeout
  Object.defineProperty(performance, "now", { value: realNow, configurable: true })
}
beforeEach(installClock)
afterEach(uninstallClock)

// What the colourer sends the console when a worker fails, which a random
// run does often: kept for the tests that read it, and out of the output.
let sentToConsole: unknown[][] = []
beforeEach(() => {
  sentToConsole = []
  spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    sentToConsole.push(args)
  })
})
afterEach(() => mock.restore())

/** Lets the microtasks the colourer and the fakes queue run. */
const flush = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve()
}
const pendingTimers = () => timers.filter((timer) => !timer.cancelled)

/** Moves the clock `ms` on, running each timer that falls due, in order. */
async function advance(ms: number) {
  const target = now + ms
  for (;;) {
    const due = pendingTimers()
      .filter((timer) => timer.at <= target)
      .sort((a, b) => a.at - b.at || a.id - b.id)[0]
    if (due === undefined) break
    now = Math.max(now, due.at)
    due.cancelled = true
    due.run()
    await flush()
  }
  now = target
  await flush()
}

// The workers.

/** What a fake worker that fails to start says went wrong. */
const FAILED_WITH = "Uncaught ReferenceError: document is not defined"

/** How a fake worker starts: at once, after 50 ms, by failing, or never: it says nothing. */
type Start = "now" | "delay" | "error" | "never"

interface Posted extends ColourRequest {
  /** The time it was posted. */
  readonly at: number
}

/** A worker a test controls: it says and does only what the test has it. */
class FakeWorker implements SyntaxWorker {
  terminated = false
  terminatedAt = -1
  terminatedTwice = false
  started = false
  /** When it first answered each request, by id. */
  readonly repliedAt = new Map<number, number>()
  readonly requests: Posted[] = []
  /** The `error` events it sent. */
  readonly failures: MessageEvent[] = []
  readonly #message: Array<(event: MessageEvent) => void> = []
  readonly #error: Array<(event: MessageEvent) => void> = []

  constructor(mode: Start) {
    if (mode === "now") queueMicrotask(() => this.say({ _tag: "Started" }))
    else if (mode === "delay") setTimeout(() => this.say({ _tag: "Started" }), 50)
    else if (mode === "error") queueMicrotask(() => this.fail(FAILED_WITH))
  }

  postMessage(request: ColourRequest) {
    if (this.terminated) throw new Error("a request posted to a terminated worker")
    this.requests.push({ ...request, at: now })
  }

  terminate() {
    if (this.terminated) this.terminatedTwice = true
    this.terminated = true
    this.terminatedAt = now
  }

  addEventListener(type: "message" | "error", listener: (event: MessageEvent) => void) {
    ;(type === "message" ? this.#message : this.#error).push(listener)
  }

  /** Delivers `data`, even after the colourer ended the worker, as a thread that had already sent it would. */
  say(data: unknown) {
    if (isRecord(data)) {
      if (data._tag === "Started" && !this.terminated) this.started = true
      if (typeof data.id === "number" && !this.terminated && !this.repliedAt.has(data.id))
        this.repliedAt.set(data.id, now)
    }
    for (const listener of this.#message) listener(new MessageEvent("message", { data }))
  }

  /**
   * Sends the colourer an `error` event it may cancel, as a worker that
   * failed does: with a `message`, as an ErrorEvent has when the script ran
   * and threw, or without, as a browser sends when a worker's script
   * doesn't load.
   */
  fail(message?: string) {
    const failure = Object.assign(
      new MessageEvent("error", { cancelable: true }),
      message === undefined ? {} : { message },
    )
    this.failures.push(failure)
    for (const listener of this.#error) listener(failure)
  }

  /** The request posted last. */
  lastRequest(): Posted {
    const last = this.requests.at(-1)
    if (last === undefined) throw new Error("the worker has no request")
    return last
  }
}

/** A colourer over fake workers that start by `mode`, and the workers it started. */
const colourerOver = (mode: Start = "now") => {
  const workers: FakeWorker[] = []
  const colourer = makeColourer(() => {
    const worker = new FakeWorker(mode)
    workers.push(worker)
    return worker
  })
  return { colourer, workers }
}

/** What a worker says when it coloured `request`: one token, its whole text. */
const coloured = (request: ColourRequest) => ({
  _tag: "Coloured",
  id: request.id,
  tokens: [["token x", request.text]],
})

// A random run: asks, withdrawals, time, and a worker saying what it should
// and what it shouldn't, in an order a seed gives.

const rng = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

interface AskRecord {
  readonly k: number
  readonly page: object
  readonly pageIndex: number
  readonly text: string
  settled: number
  result: ReadonlyArray<Token> | undefined
  withdrawn: boolean
  /** How many times it had settled when the test withdrew it. */
  settledAtWithdraw: number
  /** Whether `colour` had returned. */
  returned: boolean
  answeredBeforeReturn: boolean
  withdraw: () => void
}

const SEEDS = 300
const STEPS = 60
const OPS = [
  "ask",
  "ask",
  "ask",
  "withdraw",
  "advance",
  "advance",
  "good",
  "good",
  "good",
  "staleId",
  "badText",
  "failed",
  "garbage",
  "started",
  "error",
] as const

/**
 * A random run of `STEPS` steps on seed `seed`: the problems it found. With
 * `unique`, every ask has a text of its own, so the time each card and each
 * page had can be told from what the fakes saw.
 */
async function run(seed: number, unique: boolean): Promise<ReadonlyArray<string>> {
  resetClock()
  const random = rng(seed)
  const pick = <T>(items: ReadonlyArray<T>): T => items[Math.floor(random() * items.length)]!
  const problems: string[] = []
  const workers: FakeWorker[] = []
  const colourer = makeColourer(() => {
    // Rarely, a worker can't be made at all.
    if (random() < 0.02) throw new Error("refused")
    const roll = random()
    const worker = new FakeWorker(
      roll < 0.8 ? "now" : roll < 0.9 ? "delay" : roll < 0.95 ? "error" : "never",
    )
    workers.push(worker)
    return worker
  })
  const pages = [{}, {}, {}]
  const asks: AskRecord[] = []
  const live = () => workers.filter((worker) => !worker.terminated)
  const check = (where: string) => {
    if (live().length > 1) problems.push(`${where}: ${live().length} live workers`)
    for (const worker of workers)
      if (worker.terminatedTwice) problems.push(`${where}: a worker was terminated twice`)
    for (const ask of asks) {
      if (ask.settled > 1) problems.push(`${where}: ask ${ask.k} settled ${ask.settled} times`)
      if (ask.withdrawn && ask.settled > ask.settledAtWithdraw)
        problems.push(`${where}: ask ${ask.k} settled after it was withdrawn`)
      if (ask.answeredBeforeReturn)
        problems.push(`${where}: ask ${ask.k} was answered before colour() returned`)
      if (ask.result !== undefined && ask.result.map(([, part]) => part).join("") !== ask.text)
        problems.push(`${where}: ask ${ask.k} got the tokens of another text`)
    }
  }
  const addAsk = () => {
    const pageIndex = Math.floor(random() * pages.length)
    const k = asks.length
    // Without `unique`, texts repeat on purpose.
    const text = unique ? `u${k}\n` : `t${Math.floor(random() * 6)}\n`
    const ask: AskRecord = {
      k,
      page: pages[pageIndex]!,
      pageIndex,
      text,
      settled: 0,
      result: undefined,
      withdrawn: false,
      settledAtWithdraw: 0,
      returned: false,
      answeredBeforeReturn: false,
      withdraw: () => {},
    }
    ask.withdraw = colourer.colour(ask.page, text, "hcl", (tokens) => {
      if (!ask.returned) ask.answeredBeforeReturn = true
      ask.settled += 1
      ask.result = tokens
    })
    ask.returned = true
    asks.push(ask)
  }
  const answer = (kind: Exclude<(typeof OPS)[number], "ask" | "withdraw" | "advance">) => {
    // Now and then a worker the colourer ended answers late.
    const worker = random() < 0.2 ? pick(workers) : live()[0]
    if (worker === undefined || worker.requests.length === 0) return
    const last = worker.lastRequest()
    const before = worker.requests.at(-2) ?? last
    switch (kind) {
      case "good":
        worker.say(coloured(last))
        break
      case "staleId":
        worker.say({
          _tag: "Coloured",
          id: before.id === last.id ? last.id - 1 : before.id,
          tokens: [["token x", before.text]],
        })
        break
      case "badText":
        worker.say({ _tag: "Coloured", id: last.id, tokens: [["token x", `${last.text}!`]] })
        break
      case "failed":
        worker.say({ _tag: "Failed", id: last.id })
        break
      case "garbage":
        worker.say(random() < 0.5 ? null : { _tag: "Coloured", id: last.id, tokens: [[1, 2]] })
        break
      case "started":
        worker.say({ _tag: "Started" })
        break
      case "error":
        worker.fail()
        break
    }
  }
  for (let step = 0; step < STEPS; step += 1) {
    const op = pick(OPS)
    switch (op) {
      case "ask":
        addAsk()
        break
      case "withdraw": {
        const ask = asks.length === 0 ? undefined : pick(asks)
        if (ask !== undefined && !ask.withdrawn) {
          ask.withdrawn = true
          ask.settledAtWithdraw = ask.settled
          // The worker on a card that has not settled is the one on its text.
          const holder = unique
            ? workers.find(
                (worker) =>
                  !worker.terminated &&
                  ask.settled === 0 &&
                  worker.requests.some(
                    (request) => request.text === ask.text && !worker.repliedAt.has(request.id),
                  ),
              )
            : undefined
          ask.withdraw()
          if (holder !== undefined && !holder.terminated)
            problems.push(`seed ${seed}: withdrawing the card a worker is on left it running`)
        }
        break
      }
      case "advance":
        await advance(pick([1, 10, 100, 400, 999, 1000, 1500]))
        break
      case "good":
      case "staleId":
      case "badText":
      case "failed":
      case "garbage":
      case "started":
      case "error":
        answer(op)
        break
    }
    await flush()
    check(`seed ${seed} step ${step} ${op}`)
  }
  // No more answers: time alone must settle every card still wanted.
  for (let i = 0; i < 12; i += 1) await advance(1000)
  check(`seed ${seed} drained`)
  const unsettled = asks.filter((ask) => !ask.withdrawn && ask.settled === 0)
  if (unsettled.length > 0) problems.push(`seed ${seed}: ${unsettled.length} asks never settled`)
  else if (pendingTimers().length > 0)
    problems.push(`seed ${seed}: ${pendingTimers().length} timers left after every ask settled`)
  if (unique) {
    // Each request's time, from its post to its answer or the worker's end, summed by page.
    const pageOf = new Map(asks.map((ask) => [ask.text, ask.pageIndex]))
    const perPage = [0, 0, 0]
    const posted: Array<{ readonly page: number; readonly at: number; readonly held: number }> = []
    for (const worker of workers)
      for (const request of worker.requests) {
        const end =
          worker.repliedAt.get(request.id) ?? (worker.terminated ? worker.terminatedAt : now)
        const held = end - request.at
        perPage[pageOf.get(request.text)!]! += held
        posted.push({ page: pageOf.get(request.text)!, at: request.at, held })
        if (held > CARD_TIME_MS)
          problems.push(`seed ${seed}: a card held a worker ${held} ms, over ${CARD_TIME_MS}`)
      }
    // A worker is only asked for a card whose page has the least time left.
    const before = [0, 0, 0]
    for (const request of posted.sort((a, b) => a.at - b.at)) {
      if (PAGE_TIME_MS - before[request.page]! < MIN_CARD_TIME_MS - 1e-6)
        problems.push(
          `seed ${seed}: page ${request.page} asked a worker with ${PAGE_TIME_MS - before[request.page]!} ms left`,
        )
      before[request.page]! += request.held
    }
    for (const [index, held] of perPage.entries())
      if (held > PAGE_TIME_MS)
        problems.push(`seed ${seed}: page ${index} had ${held} ms, over ${PAGE_TIME_MS}`)
  }
  return problems
}

describe("the colourer, over random runs of fake workers", () => {
  it(`answers each card once, never early or after its withdrawal, and with tokens of its text, in ${SEEDS} runs, and settles every card wanted`, async () => {
    const problems: string[] = []
    for (let seed = 1; seed <= SEEDS; seed += 1) problems.push(...(await run(seed, false)))
    expect(problems.slice(0, 10)).toEqual([])
  })

  it(`keeps one worker alive, each card to its time and each page to its time, in ${SEEDS} runs of cards with texts of their own`, async () => {
    const problems: string[] = []
    for (let seed = 1; seed <= SEEDS; seed += 1) problems.push(...(await run(seed * 104729, true)))
    expect(problems.slice(0, 10)).toEqual([])
  })
})

describe("the colourer's page time", () => {
  it("starts no more workers than a page's time allows, for 25 cards of one page that every worker lets time out", async () => {
    const { colourer, workers } = colourerOver()
    const page = {}
    const answers: Array<ReadonlyArray<Token> | undefined | "waiting"> = []
    for (let i = 0; i < 25; i += 1) {
      answers.push("waiting")
      colourer.colour(page, `t${i}\n`, "hcl", (tokens) => {
        answers[i] = tokens
      })
    }
    await advance(200)
    for (let i = 0; i < 30; i += 1) await advance(1000)
    expect(answers.filter((answer) => answer === "waiting")).toEqual([])
    // Three cards' time, each ended its worker; the rest never asked one.
    expect(PAGE_TIME_MS / CARD_TIME_MS).toBe(3)
    expect(workers).toHaveLength(PAGE_TIME_MS / CARD_TIME_MS)
    expect(workers.flatMap(({ requests }) => requests)).toHaveLength(PAGE_TIME_MS / CARD_TIME_MS)
  })

  it("starts no fourth worker for a page whose first three left it a fraction of a millisecond", async () => {
    const { colourer, workers } = colourerOver()
    const page = {}
    const answers: unknown[] = ["waiting", "waiting", "waiting", "waiting"]
    const withdraws = ["a\n", "b\n", "c\n", "d\n"].map((text, i) =>
      colourer.colour(page, text, "hcl", (tokens) => {
        answers[i] = tokens
      }),
    )
    await flush()
    // The first card folds a little before its time, the next two time out:
    // 999.4 + 1,000 + 1,000 of the page's 3,000 ms, 0.6 ms left.
    await advance(999.4)
    withdraws[0]!()
    await flush()
    await advance(CARD_TIME_MS)
    await advance(CARD_TIME_MS)
    // Nothing a worker could colour in 0.6 ms: the card is plain, and no worker is made for it.
    expect(workers).toHaveLength(3)
    expect(answers[3]).toBeUndefined()
    expect(workers.flatMap(({ requests }) => requests.map(({ text }) => text))).toEqual([
      "a\n",
      "b\n",
      "c\n",
    ])
  })

  it("gives a card only what its page has left, when that is less than a card's time", async () => {
    const { colourer } = colourerOver()
    const page = {}
    const plainAt: number[] = []
    const withdraw = colourer.colour(page, "a\n", "hcl", () => {})
    for (const text of ["b\n", "c\n", "d\n"])
      colourer.colour(page, text, "hcl", () => plainAt.push(now))
    await flush()
    // Half a card's time of the page's, spent.
    await advance(CARD_TIME_MS / 2)
    withdraw()
    await flush()
    await advance(PAGE_TIME_MS)
    expect(plainAt).toEqual([
      CARD_TIME_MS / 2 + CARD_TIME_MS,
      CARD_TIME_MS / 2 + 2 * CARD_TIME_MS,
      PAGE_TIME_MS,
    ])
  })

  /**
   * Asks a page's fourth card after its first two timed out and its third
   * folded `held` ms after its worker took it: the texts the workers were asked.
   */
  const askedAfterThirdFolds = async (held: number) => {
    const { colourer, workers } = colourerOver()
    const page = {}
    const withdraws = ["a\n", "b\n", "c\n", "d\n"].map((text) =>
      colourer.colour(page, text, "hcl", () => {}),
    )
    await flush()
    await advance(CARD_TIME_MS)
    await advance(CARD_TIME_MS)
    await advance(held)
    withdraws[2]!()
    await flush()
    return workers.flatMap(({ requests }) => requests.map(({ text }) => text))
  }

  it("gives a card a worker when its page has the least time left, and none when it has less", async () => {
    const spent = PAGE_TIME_MS - 2 * CARD_TIME_MS
    expect(await askedAfterThirdFolds(spent - MIN_CARD_TIME_MS)).toEqual([
      "a\n",
      "b\n",
      "c\n",
      "d\n",
    ])
    expect(await askedAfterThirdFolds(spent - MIN_CARD_TIME_MS + 0.5)).toEqual([
      "a\n",
      "b\n",
      "c\n",
    ])
  })
})

describe("the colourer, one case at a time", () => {
  it("keeps one worker for cards that answer", async () => {
    const { colourer, workers } = colourerOver()
    const page = {}
    const done: number[] = []
    for (let i = 0; i < 5; i += 1)
      colourer.colour(page, `a${i}\n`, "hcl", (tokens) => done.push(tokens === undefined ? -1 : i))
    await flush()
    for (let i = 0; i < 5; i += 1) {
      const worker = workers[0]!
      worker.say(coloured(worker.lastRequest()))
      await flush()
    }
    expect(done).toEqual([0, 1, 2, 3, 4])
    expect(workers).toHaveLength(1)
    expect(workers[0]!.terminated).toBe(false)
  })

  it("gives the second card its whole time after the first answered", async () => {
    const { colourer, workers } = colourerOver()
    const page = {}
    let second: unknown = "waiting"
    colourer.colour(page, "a\n", "hcl", () => {})
    colourer.colour(page, "b\n", "hcl", (tokens) => {
      second = tokens
    })
    await flush()
    await advance(10)
    workers[0]!.say(coloured(workers[0]!.requests[0]!))
    await flush()
    // Its time began when the worker took it, not when it asked.
    await advance(CARD_TIME_MS - 5)
    expect(second).toBe("waiting")
    await advance(30)
    expect(second).toBeUndefined()
  })

  it("leaves the worker on the next card alone when a card it already answered withdraws", async () => {
    const { colourer, workers } = colourerOver()
    const page = {}
    const first = colourer.colour(page, "a\n", "hcl", () => {})
    colourer.colour(page, "b\n", "hcl", () => {})
    await flush()
    const worker = workers[0]!
    worker.say(coloured(worker.requests[0]!))
    await flush()
    first()
    await flush()
    expect(worker.terminated).toBe(false)
  })

  it("ends a worker whose answer comes for a card already withdrawn, and tells nobody", async () => {
    const { colourer, workers } = colourerOver()
    let heard = 0
    const withdraw = colourer.colour({}, "a\n", "hcl", () => {
      heard += 1
    })
    await flush()
    const worker = workers[0]!
    withdraw()
    await flush()
    worker.say(coloured(worker.requests[0]!))
    await flush()
    expect(heard).toBe(0)
    expect(worker.terminated).toBe(true)
  })

  it("does not take the late answer of an ended worker for the next card's", async () => {
    const { colourer, workers } = colourerOver()
    const page = {}
    let second: unknown = "waiting"
    colourer.colour(page, "a\n", "hcl", () => {})
    colourer.colour(page, "b\n", "hcl", (tokens) => {
      second = tokens
    })
    await flush()
    await advance(CARD_TIME_MS)
    // The first card timed out: the second is on a fresh worker.
    const ended = workers[0]!
    expect(ended.terminated).toBe(true)
    ended.say(coloured(ended.requests[0]!))
    await flush()
    expect(second).toBe("waiting")
    // Nor with the second's text under the first's id.
    ended.say({ _tag: "Coloured", id: ended.requests[0]!.id, tokens: [["token x", "b\n"]] })
    await flush()
    expect(second).toBe("waiting")
  })

  it("does not take the late error of an ended worker for the next card's", async () => {
    const { colourer, workers } = colourerOver()
    const page = {}
    let second: unknown = "waiting"
    colourer.colour(page, "a\n", "hcl", () => {})
    colourer.colour(page, "b\n", "hcl", (tokens) => {
      second = tokens
    })
    await flush()
    await advance(CARD_TIME_MS)
    workers[0]!.fail()
    await flush()
    await advance(10)
    expect(second).toBe("waiting")
    expect(workers[1]!.terminated).toBe(false)
  })

  it("leaves every card plain, and starts no other worker, when its worker neither starts nor fails within a card's time", async () => {
    const { colourer, workers } = colourerOver("never")
    const answers: unknown[] = ["waiting", "waiting"]
    for (const [i, text] of ["a\n", "b\n"].entries())
      colourer.colour({}, text, "hcl", (tokens) => {
        answers[i] = tokens
      })
    await flush()
    await advance(CARD_TIME_MS - 1)
    expect(answers).toEqual(["waiting", "waiting"])
    await advance(1)
    expect(answers).toEqual([undefined, undefined])
    expect(workers[0]!.terminated).toBe(true)
    // A card that asks after it is plain at once, and gets no worker.
    let later: unknown = "waiting"
    colourer.colour({}, "c\n", "hcl", (tokens) => {
      later = tokens
    })
    await flush()
    expect(later).toBeUndefined()
    expect(workers).toHaveLength(1)
  })

  it("lets a worker it replaced before it started end neither the worker after it nor the colours", async () => {
    const workers: FakeWorker[] = []
    const colourer = makeColourer(() => {
      const worker = new FakeWorker(workers.length === 0 ? "never" : "now")
      workers.push(worker)
      return worker
    })
    const page = {}
    const answers: unknown[] = ["waiting", "waiting"]
    for (const [i, text] of ["a\n", "b\n"].entries())
      colourer.colour(page, text, "hcl", (tokens) => {
        answers[i] = tokens
      })
    await flush()
    await advance(100)
    // The first worker answers a card it was never given, before it says it
    // started: it ends, and a second takes its place.
    workers[0]!.say({ _tag: "Coloured", id: 1, tokens: [] })
    await flush()
    expect(workers).toHaveLength(2)
    expect(workers[0]!.terminated).toBe(true)
    // Past the time the first worker had to start.
    await advance(CARD_TIME_MS - 50)
    expect(workers[1]!.terminated).toBe(false)
    expect(sentToConsole).toEqual([])
    for (let i = 0; i < 2; i += 1) {
      workers[1]!.say(coloured(workers[1]!.lastRequest()))
      await flush()
    }
    expect(answers).toEqual([[["token x", "a\n"]], [["token x", "b\n"]]])
  })

  it("ends a worker that says it started a second time, and leaves its card plain", async () => {
    const { colourer, workers } = colourerOver()
    let first: unknown = "waiting"
    colourer.colour({}, "a\n", "hcl", (tokens) => {
      first = tokens
    })
    await flush()
    workers[0]!.say({ _tag: "Started" })
    await flush()
    expect(first).toBeUndefined()
    expect(workers[0]!.terminated).toBe(true)
  })
})

describe("the colourer, when a worker can't start", () => {
  it("sends the console why its worker failed", async () => {
    const { colourer, workers } = colourerOver("error")
    colourer.colour({}, "a\n", "hcl", () => {})
    await flush()
    expect(workers[0]!.failures).toHaveLength(1)
    expect(sentToConsole).toHaveLength(1)
    expect(sentToConsole[0]?.join(" ")).toContain(FAILED_WITH)
  })

  it("sends the console a line for a worker that failed with no message", async () => {
    const { colourer, workers } = colourerOver("never")
    colourer.colour({}, "a\n", "hcl", () => {})
    await flush()
    workers[0]!.fail()
    await flush()
    expect(sentToConsole).toHaveLength(1)
  })

  it("sends the console the error that stopped a worker being made", async () => {
    const cause = new Error("refused")
    const colourer = makeColourer(() => {
      throw cause
    })
    colourer.colour({}, "a\n", "hcl", () => {})
    await flush()
    expect(sentToConsole).toHaveLength(1)
    expect(sentToConsole[0]).toContain(cause)
  })

  it("sends the console a line when its worker says nothing in a card's time", async () => {
    const { colourer } = colourerOver("never")
    colourer.colour({}, "a\n", "hcl", () => {})
    await flush()
    await advance(CARD_TIME_MS)
    expect(sentToConsole).toHaveLength(1)
  })

  it("sends the console nothing for a worker that starts and answers", async () => {
    const { colourer, workers } = colourerOver()
    colourer.colour({}, "a\n", "hcl", () => {})
    await flush()
    workers[0]!.say(coloured(workers[0]!.lastRequest()))
    await advance(CARD_TIME_MS)
    expect(sentToConsole).toEqual([])
  })
})
