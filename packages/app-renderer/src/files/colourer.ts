/**
 * The colourer: what finds the Files cards' tokens, in one worker thread
 * (syntaxWorker.ts), one card at a time, in the order the cards ask, so
 * the window's thread never waits on Prism. On some texts within a card's
 * limits Prism takes seconds (syntax.tsx), and nothing stops it partway
 * but ending its thread. So:
 *
 * - A card's tokens get `CARD_TIME_MS` from when the worker takes them:
 *   past that, the colourer ends the worker, the card stays plain, and
 *   the next card gets a fresh worker.
 * - A page's cards get `PAGE_TIME_MS` in all, the time each took counted
 *   against its page: past that, the rest of its cards stay plain, so a
 *   page of such texts costs the worker no more than that. A card whose
 *   page has less than `MIN_CARD_TIME_MS` left stays plain too: no worker
 *   is started for a time in which it could colour nothing.
 * - A card that no longer wants its tokens (it folded, or its panel went)
 *   leaves the line, and if the worker is on it, the colourer ends the
 *   worker, its time so far counted.
 *
 * A worker that can't start, as when the window's policy refuses its
 * script, or that says nothing in a card's time of its start, colours
 * nothing, and the colourer starts no other.
 */
import { type ColourRequest, replyOf } from "./syntaxMessages.ts"
import type { Language, Token } from "./syntaxTokens.ts"

/**
 * The most time the worker spends on one card's tokens: 25 times what a
 * file as runbooks generate it takes. In the built window, such a card
 * coloured 43 ms at most after a click opened it, its worker's start
 * included (a Terraform module, a Markdown page, a TypeScript declaration
 * file and a Python module, each the slowest of its language, by Node, of
 * 13,000 files in node_modules, Go's and Python's own sources, testdata
 * and the docs).
 */
export const CARD_TIME_MS = 1_000

/**
 * The most time the worker spends on one page's cards in all: three cards'
 * time. In the built window a page of 24 files as runbooks generate them,
 * three in each language, each the slowest of its language of those 13,000
 * of at most 1,365 characters, took the worker 21 ms in all, from its first
 * card coloured to its last. So past two cards that take Prism seconds,
 * the rest of a page as runbooks generate it still colours.
 *
 * A card's time is wall-clock, from when the worker takes it to when its
 * answer is read or the worker ends: a stall of the window's own thread in
 * between counts against its page, though the worker was not the cause.
 */
export const PAGE_TIME_MS = 3_000

/**
 * The least time a page must have left for its next card to get a worker:
 * what a worker needs to colour a card, with margin. A worker's start is
 * timed on its own and charged to neither the card nor the page. The last card
 * a page's time allows is given exactly what is left, and its worker ends a
 * hair either side of that, so a fraction of a millisecond can remain. With
 * no minimum, that got a fourth worker, which could colour nothing in it.
 *
 * Measured in the built window: 30 sessions, each a fresh worker given 10
 * files of up to 1,300 characters, in the 8 languages, on 16 cores: 15 at
 * a load average of 73, 15 with 64 busy loops added, up to 168. A worker
 * said it started 10.2 to 71.9 ms after it was made (median 18.5), and
 * answered a card in 7.4 ms at most (median 1.0). A session's start and
 * its slowest card took 75.7 ms at most.
 */
export const MIN_CARD_TIME_MS = 100

/** A card's tokens, or undefined: the card stays plain. */
type Answer = (tokens: ReadonlyArray<Token> | undefined) => void

export interface Colourer {
  /**
   * Asks for `text`'s tokens in `language`, for a card of `page`, which
   * stands for what a panel shows: any object, the time spent on its cards
   * kept by it. `answer` gets them once the worker found them, or nothing
   * if the card stays plain, and never before this returns. What this
   * returns withdraws the ask: `answer` then gets nothing.
   */
  readonly colour: (page: object, text: string, language: Language, answer: Answer) => () => void
}

/** What the colourer needs of a worker: a browser's `Worker` is one. */
export interface SyntaxWorker {
  postMessage(request: ColourRequest): void
  terminate(): void
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void
  addEventListener(type: "error", listener: (event: Event) => void): void
}

interface Ask {
  readonly page: object
  readonly text: string
  readonly language: Language
  readonly answer: Answer
}

interface Running {
  readonly worker: SyntaxWorker
  /** Whether it said it started, and so takes requests. */
  started: boolean
  /** Gives up on it if it hasn't started in a card's time; cleared once it has. */
  startTimer: ReturnType<typeof setTimeout> | undefined
}

/**
 * What a worker's `error` event says went wrong: an ErrorEvent has a
 * message, and a worker whose script doesn't load sends a bare Event.
 */
const whyFailed = (event: Event): string =>
  "message" in event && typeof event.message === "string" && event.message !== ""
    ? event.message
    : "no message (a browser sends none when a worker's script doesn't load)"

/** The colourer over the workers `start` starts, one at a time. */
export function makeColourer(start: () => SyntaxWorker): Colourer {
  const spent = new WeakMap<object, number>()
  const left = (page: object) => PAGE_TIME_MS - (spent.get(page) ?? 0)
  const queue: Ask[] = []
  let running: Running | undefined
  let current:
    | {
        readonly ask: Ask
        readonly id: number
        readonly began: number
        readonly timer: ReturnType<typeof setTimeout>
      }
    | undefined
  let asked = 0
  /**
   * Whether a worker couldn't start, for good: what stops one (the window's
   * policy refuses its script, the build has none, it hangs as it loads)
   * stops the next, and each page would wait a card's time on it for
   * nothing. A worker that is only slow past a card's time is judged the
   * same: its cards stay plain until the window loads again.
   */
  let broken = false

  const retire = () => {
    if (running === undefined) return
    clearTimeout(running.startTimer)
    running.worker.terminate()
    running = undefined
  }
  /** Takes the card the worker is on off it, its time counted against its page. */
  const ended = (): Ask | undefined => {
    if (current === undefined) return undefined
    clearTimeout(current.timer)
    const { ask, began } = current
    spent.set(ask.page, (spent.get(ask.page) ?? 0) + performance.now() - began)
    current = undefined
    return ask
  }
  const answered = (tokens: ReadonlyArray<Token> | undefined) => {
    const ask = ended()
    // Only runs that make the card's text: the card shows the file as it is.
    ask?.answer(tokens?.map(([, run]) => run).join("") === ask.text ? tokens : undefined)
    next()
  }
  const begin = (): Running | undefined => {
    let worker: SyntaxWorker
    try {
      worker = start()
    } catch (error) {
      console.error("The Files cards' syntax worker couldn't be made:", error)
      broken = true
      return undefined
    }
    const fresh: Running = { worker, started: false, startTimer: undefined }
    fresh.startTimer = setTimeout(() => {
      console.error(
        `The Files cards' syntax worker said nothing in ${CARD_TIME_MS} ms of starting.`,
      )
      broken = true
      retire()
      next()
    }, CARD_TIME_MS)
    worker.addEventListener("message", (event) => {
      if (running !== fresh) return
      const reply = replyOf(event.data)
      if (reply?._tag === "Started" && !fresh.started) {
        fresh.started = true
        clearTimeout(fresh.startTimer)
        return next()
      }
      // A worker that says what it doesn't, or answers out of turn, ends.
      if (reply === undefined || reply._tag === "Started" || reply.id !== current?.id) {
        retire()
        return answered(undefined)
      }
      answered(reply._tag === "Coloured" ? reply.tokens : undefined)
    })
    worker.addEventListener("error", (event) => {
      if (running !== fresh) return
      // Said here, not by the window's error handler too. The card's plain
      // text says nothing of why, so the console must.
      event.preventDefault()
      console.error("The Files cards' syntax worker failed:", whyFailed(event))
      if (!fresh.started) broken = true
      retire()
      answered(undefined)
    })
    return fresh
  }
  /** Gives the worker the next card whose page has time left, starting one if none runs. */
  const next = () => {
    if (current !== undefined) return
    while (queue[0] !== undefined && (broken || left(queue[0].page) < MIN_CARD_TIME_MS))
      queue.shift()?.answer(undefined)
    if (queue.length === 0) return
    running ??= begin()
    if (running === undefined) return next()
    if (!running.started) return
    const ask = queue.shift()
    if (ask === undefined) return
    asked += 1
    running.worker.postMessage({ id: asked, text: ask.text, language: ask.language })
    current = {
      ask,
      id: asked,
      began: performance.now(),
      timer: setTimeout(
        () => {
          retire()
          answered(undefined)
        },
        Math.min(CARD_TIME_MS, left(ask.page)),
      ),
    }
  }
  return {
    colour: (page, text, language, answer) => {
      const ask: Ask = { page, text, language, answer }
      queue.push(ask)
      queueMicrotask(next)
      return () => {
        const at = queue.indexOf(ask)
        if (at !== -1) queue.splice(at, 1)
        else if (current?.ask === ask) {
          retire()
          ended()
          next()
        }
      }
    },
  }
}
