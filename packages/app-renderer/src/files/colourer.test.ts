import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test"
import { CARD_TIME_MS, makeColourer, PAGE_TIME_MS, type SyntaxWorker } from "./colourer.ts"
import type { Token } from "./syntaxTokens.ts"

// The colourer over the syntax worker itself, each worker started and
// ended counted; and over stand-ins for a worker that fails as a real one
// can.

/** `size` characters of `line` on each line. */
const linesOf = (line: string, size: number) =>
  `${line}\n`.repeat(Math.ceil(size / (line.length + 1))).slice(0, size)

/** A Markdown text Prism takes seconds on, within a card's limits. */
const SLOW = linesOf("~*~", 8192)
const HCL = 'terraform {\n  source = "git::git@github.com:acme/modules.git//vpc"\n}\n'

/** The colourer over syntax workers, and what it did with them. */
const counted = () => {
  const workers = { started: 0, ended: 0, asked: [] as string[] }
  const colourer = makeColourer(() => {
    const worker = new Worker(new URL("./syntaxWorker.ts", import.meta.url), { type: "module" })
    workers.started += 1
    const end = worker.terminate.bind(worker)
    worker.terminate = () => {
      workers.ended += 1
      end()
    }
    const post = worker.postMessage.bind(worker)
    worker.postMessage = (request: { readonly text: string }) => {
      workers.asked.push(request.text)
      post(request)
    }
    return worker
  })
  return { colourer, workers }
}

interface Answered {
  readonly tokens: ReadonlyArray<Token> | undefined
  /** When, from the ask. */
  readonly after: number
}

/** Asks `colourer` for `text`'s tokens, for `page`: what it answers, and when. */
const ask = (
  colourer: ReturnType<typeof makeColourer>,
  page: object,
  text: string,
  language: "hcl" | "markdown" = "hcl",
) => {
  const asked = performance.now()
  let withdraw = () => {}
  const answer = new Promise<Answered>((resolve) => {
    withdraw = colourer.colour(page, text, language, (tokens) =>
      resolve({ tokens, after: performance.now() - asked }),
    )
  })
  return { answer, withdraw }
}

const runs = (tokens: ReadonlyArray<Token> | undefined) => tokens?.map(([, run]) => run).join("")

describe("the colourer", () => {
  it("finds each card's tokens in a worker, one card at a time, in the order they ask", async () => {
    const { colourer, workers } = counted()
    const page = {}
    const texts = [HCL, "num_azs = 3\n", "# a comment\n"]
    const answers = await Promise.all(texts.map((text) => ask(colourer, page, text).answer))
    expect(answers.map(({ tokens }) => runs(tokens))).toEqual(texts)
    expect(answers[0]?.tokens?.slice(0, 2)).toEqual([
      ["token keyword", "terraform"],
      ["", " "],
    ])
    expect(workers).toEqual({ started: 1, ended: 0, asked: texts })
  })

  it("ends the worker on a card past a card's time, leaves the card plain, and colours the next in a fresh one", async () => {
    const { colourer, workers } = counted()
    const page = {}
    const slow = ask(colourer, page, SLOW, "markdown")
    const next = ask(colourer, page, HCL)
    const answered = await slow.answer
    expect(answered.tokens).toBeUndefined()
    expect(answered.after).toBeGreaterThanOrEqual(CARD_TIME_MS)
    expect(answered.after).toBeLessThan(CARD_TIME_MS + 500)
    expect(runs((await next.answer).tokens)).toBe(HCL)
    expect(workers).toEqual({ started: 2, ended: 1, asked: [SLOW, HCL] })
  })

  it("gives a page's cards a page's time in all, and the rest stay plain, while another page's colour", async () => {
    const { colourer, workers } = counted()
    const page = {}
    const slow = Array.from({ length: 4 }, () => ask(colourer, page, SLOW, "markdown"))
    const after = ask(colourer, page, HCL)
    const other = ask(colourer, {}, HCL)
    const answers = await Promise.all(slow.map(({ answer }) => answer))
    expect(PAGE_TIME_MS / CARD_TIME_MS).toBe(3)
    expect(answers.map(({ tokens }) => tokens)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ])
    // The fourth asked for no time: the page had none left.
    expect(answers[3]?.after).toBeLessThan(PAGE_TIME_MS + 500)
    expect((await after.answer).tokens).toBeUndefined()
    expect(runs((await other.answer).tokens)).toBe(HCL)
    expect(workers.asked).toEqual([SLOW, SLOW, SLOW, HCL])
    expect(workers.ended).toBe(3)
  }, 10_000)

  it("gives a card only what its page has left, when that is less than a card's time", async () => {
    const { colourer, workers } = counted()
    const page = {}
    const first = ask(colourer, page, SLOW, "markdown")
    await new Promise((resolve) => {
      setTimeout(resolve, CARD_TIME_MS / 2)
    })
    // About half a second of the page's time, spent.
    first.withdraw()
    const answers = await Promise.all(
      Array.from({ length: 3 }, () => ask(colourer, page, SLOW, "markdown").answer),
    )
    expect(answers.map(({ tokens }) => tokens)).toEqual([undefined, undefined, undefined])
    const third = (answers[2]?.after ?? 0) - (answers[1]?.after ?? 0)
    expect(third).toBeGreaterThan(CARD_TIME_MS / 4)
    expect(third).toBeLessThan((CARD_TIME_MS * 3) / 4)
    expect(workers.asked).toEqual([SLOW, SLOW, SLOW, SLOW])
  }, 10_000)

  it("drops a card that withdraws while it waits, and ends the worker on one it is on", async () => {
    const { colourer, workers } = counted()
    const page = {}
    const slow = ask(colourer, page, SLOW, "markdown")
    const waiting = ask(colourer, page, "a = 1\n")
    const next = ask(colourer, page, HCL)
    let heard = false
    void slow.answer.then(() => (heard = true))
    void waiting.answer.then(() => (heard = true))
    waiting.withdraw()
    await new Promise((resolve) => {
      setTimeout(resolve, 100)
    })
    expect(workers.asked).toEqual([SLOW])
    slow.withdraw()
    const answered = await next.answer
    expect(runs(answered.tokens)).toBe(HCL)
    // At once, not past the slow card's time.
    expect(answered.after).toBeLessThan(CARD_TIME_MS)
    expect(heard).toBe(false)
    expect(workers).toEqual({ started: 2, ended: 1, asked: [SLOW, HCL] })
  })
})

/** What a stand-in's `reply` gives to fail as a worker that threw. */
const THROWS = Symbol("throws")

/**
 * A stand-in worker: it says it started, or fails as one whose script
 * didn't load if it `starts` not, and then says what `reply` gives for
 * each request, or fails if that is `THROWS`.
 */
class StandIn implements SyntaxWorker {
  readonly #target = new EventTarget()
  readonly #reply: (request: { readonly id: number; readonly text: string }) => unknown
  ended = false
  /** The error events it sent. */
  readonly failures: Event[] = []
  constructor(
    reply: (request: { readonly id: number; readonly text: string }) => unknown,
    starts = true,
  ) {
    this.#reply = reply
    queueMicrotask(() => (starts ? this.#say({ _tag: "Started" }) : this.#fail()))
  }
  #say(data: unknown) {
    if (!this.ended) this.#target.dispatchEvent(new MessageEvent("message", { data }))
  }
  postMessage(request: { readonly id: number; readonly text: string }) {
    queueMicrotask(() => {
      const reply = this.#reply(request)
      if (reply === THROWS) this.#fail()
      else this.#say(reply)
    })
  }
  terminate() {
    this.ended = true
  }
  addEventListener(type: "message" | "error", listener: (event: MessageEvent & Event) => void) {
    this.#target.addEventListener(type, listener as EventListener)
  }
  #fail() {
    const failed = new Event("error", { cancelable: true })
    this.failures.push(failed)
    this.#target.dispatchEvent(failed)
  }
}

describe("the colourer, with a worker that fails", () => {
  // Each failure reaches the console (colourerInvariants.test.ts): not this output.
  beforeEach(() => {
    spyOn(console, "error").mockImplementation(() => {})
  })
  afterEach(() => mock.restore())

  it("leaves every card plain, and starts no other worker, when its worker can't start", async () => {
    const workers: StandIn[] = []
    const colourer = makeColourer(() => {
      const worker = new StandIn(() => undefined, false)
      workers.push(worker)
      return worker
    })
    const answers = await Promise.all([
      ask(colourer, {}, HCL).answer,
      ask(colourer, {}, HCL).answer,
    ])
    expect(answers.map(({ tokens }) => tokens)).toEqual([undefined, undefined])
    expect((await ask(colourer, {}, HCL).answer).tokens).toBeUndefined()
    expect(workers).toHaveLength(1)
    // The card says it, plain: the window doesn't take it as an error of its own.
    expect(workers[0]?.failures.map(({ defaultPrevented }) => defaultPrevented)).toEqual([true])
  })

  it("leaves a card plain when its worker throws on it, and colours the next in a fresh one", async () => {
    const workers: StandIn[] = []
    const colourer = makeColourer(() => {
      const worker = new StandIn((request) =>
        request.text === "throws\n"
          ? THROWS
          : { _tag: "Coloured", id: request.id, tokens: [["", request.text]] },
      )
      workers.push(worker)
      return worker
    })
    const page = {}
    const [thrown, next, later] = await Promise.all([
      ask(colourer, page, "throws\n").answer,
      ask(colourer, page, "next\n").answer,
      ask(colourer, {}, "later\n").answer,
    ])
    expect([thrown.tokens, next.tokens, later.tokens]).toEqual([
      undefined,
      [["", "next\n"]],
      [["", "later\n"]],
    ])
    expect(workers.map(({ ended }) => ended)).toEqual([true, false])
  })

  it("leaves every card plain when a worker can't even be made", async () => {
    let started = 0
    const colourer = makeColourer(() => {
      started += 1
      throw new Error("refused")
    })
    expect((await ask(colourer, {}, HCL).answer).tokens).toBeUndefined()
    // Never before the ask returns, though the answer is known then.
    let returned = false
    const answered = new Promise<boolean>((resolve) => {
      colourer.colour({}, HCL, "hcl", () => resolve(returned))
    })
    returned = true
    expect(await answered).toBe(true)
    expect(started).toBe(1)
  })

  it("ends a worker that answers what it doesn't send, or runs that don't make the text, and leaves those cards plain", async () => {
    const workers: StandIn[] = []
    const replies = [
      (request: { readonly id: number }) => ({
        _tag: "Coloured",
        id: request.id,
        tokens: [[1, 2]],
      }),
      (request: { readonly id: number }) => ({ _tag: "Coloured", id: request.id + 1, tokens: [] }),
      (request: { readonly id: number }) => ({
        _tag: "Coloured",
        id: request.id,
        tokens: [["token comment", "not the text"]],
      }),
      (request: { readonly id: number; readonly text: string }) => ({
        _tag: "Coloured",
        id: request.id,
        tokens: [["token comment", request.text]],
      }),
    ]
    let replied = 0
    const colourer = makeColourer(() => {
      const worker = new StandIn((request) => {
        const reply = replies[replied]
        replied += 1
        return reply?.(request)
      })
      workers.push(worker)
      return worker
    })
    const page = {}
    const answers = await Promise.all(
      ["# one\n", "# two\n", "# three\n", "# four\n"].map(
        (text) => ask(colourer, page, text).answer,
      ),
    )
    expect(answers.map(({ tokens }) => tokens)).toEqual([
      undefined,
      undefined,
      undefined,
      [["token comment", "# four\n"]],
    ])
    // The first two ended; runs that miss the text are only not drawn.
    expect(workers.map(({ ended }) => ended)).toEqual([true, true, false])
  })

  it("leaves a card plain when Prism fails on it, and goes on", async () => {
    const colourer = makeColourer(
      () =>
        new StandIn((request) =>
          request.text === "fails\n"
            ? { _tag: "Failed", id: request.id }
            : { _tag: "Coloured", id: request.id, tokens: [["", request.text]] },
        ),
    )
    const page = {}
    const [failed, next] = await Promise.all([
      ask(colourer, page, "fails\n").answer,
      ask(colourer, page, "goes on\n").answer,
    ])
    expect([failed.tokens, next.tokens]).toEqual([undefined, [["", "goes on\n"]]])
  })
})
