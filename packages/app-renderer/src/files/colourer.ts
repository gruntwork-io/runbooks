/** Prism can't stop partway through a text: only ending its worker thread bounds its time. */
import { type ColourRequest, replyOf } from "./syntaxMessages.ts"
import type { Language, Token } from "./syntaxTokens.ts"

export const CARD_TIME_MS = 1_000

/** Three cards' time: three times CARD_TIME_MS. */
export const PAGE_TIME_MS = 3_000

export const MIN_CARD_TIME_MS = 100

type Answer = (tokens: ReadonlyArray<Token> | undefined) => void

export interface Colourer {
  readonly colour: (page: object, text: string, language: Language, answer: Answer) => () => void
}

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
  started: boolean
  startTimer: ReturnType<typeof setTimeout> | undefined
}

const whyFailed = (event: Event): string =>
  "message" in event && typeof event.message === "string" && event.message !== ""
    ? event.message
    : "no message (a browser sends none when a worker's script doesn't load)"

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
  let broken = false

  const retire = () => {
    if (running === undefined) return
    clearTimeout(running.startTimer)
    running.worker.terminate()
    running = undefined
  }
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
      if (reply === undefined || reply._tag === "Started" || reply.id !== current?.id) {
        retire()
        return answered(undefined)
      }
      answered(reply._tag === "Coloured" ? reply.tokens : undefined)
    })
    worker.addEventListener("error", (event) => {
      if (running !== fresh) return
      // preventDefault keeps the error from also reaching the window's error handler.
      event.preventDefault()
      console.error("The Files cards' syntax worker failed:", whyFailed(event))
      if (!fresh.started) broken = true
      retire()
      answered(undefined)
    })
    return fresh
  }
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
