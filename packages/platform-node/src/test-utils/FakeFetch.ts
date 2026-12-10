import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { FORGE_HTTP } from "../layers/forgeHttp.ts"

/** Bun's `fetch` also carries `preconnect`, which no test calls, so the fake's is a no-op. */
export function makeFakeFetch(
  respond: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
): typeof fetch {
  return Object.assign(respond, { preconnect: () => {} })
}

export function makeHangingFetch(): {
  readonly fetch: typeof globalThis.fetch
  readonly signals: Array<AbortSignal | undefined>
} {
  const signals: Array<AbortSignal | undefined> = []
  const fetch = makeFakeFetch(
    (_input, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal ?? undefined
        signals.push(signal)
        signal?.addEventListener("abort", () => reject(signal.reason))
      }),
  )
  return { fetch, signals }
}

export interface HeldFetch {
  readonly fetch: typeof globalThis.fetch
  readonly signals: Array<AbortSignal | undefined>
  readonly waiting: () => number
  readonly answerAll: (respond: (url: string) => Response) => void
}

export function makeHeldFetch(): HeldFetch {
  const held: Array<{ readonly url: string; readonly resolve: (answer: Response) => void }> = []
  const signals: Array<AbortSignal | undefined> = []
  const fetch = makeFakeFetch(
    (input, init) =>
      new Promise((resolve, reject) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url
        const request = { url, resolve }
        const signal = init?.signal ?? undefined
        signals.push(signal)
        held.push(request)
        signal?.addEventListener("abort", () => {
          const at = held.indexOf(request)
          if (at !== -1) held.splice(at, 1)
          reject(signal.reason)
        })
      }),
  )
  return {
    fetch,
    signals,
    waiting: () => held.length,
    answerAll: (respond) => {
      for (const { url, resolve } of held.splice(0)) resolve(respond(url))
    },
  }
}

/** Waits in real time, as a fetch's answer is read outside the test clock; dies after a second. */
const waitUntil = (ready: () => boolean) =>
  Effect.promise(async () => {
    for (let tries = 0; !ready(); tries++) {
      if (tries === 1000) throw new Error("the call neither ended nor made its next request")
      await new Promise((resolve) => {
        setTimeout(resolve, 1)
      })
    }
  })

/** The step of a `paced` list at which `pages` pages are read before FORGE_HTTP.listMillis ends it. */
export const stepToReadPages = (pages: number): number => {
  const step = FORGE_HTTP.listMillis / (pages + 1)
  if (step >= FORGE_HTTP.requestMillis)
    throw new Error(
      `A step of ${step} ms is not under FORGE_HTTP.requestMillis (${FORGE_HTTP.requestMillis} ms): each request would time out before the list does.`,
    )
  return step
}

export const paced = <A, E>(
  call: Effect.Effect<A, E>,
  held: HeldFetch,
  options: {
    readonly stepMillis: number
    readonly steps: number
    readonly respond: (url: string) => Response
    readonly inFlight?: (step: number) => number
  },
): Effect.Effect<A, E> =>
  Effect.gen(function* () {
    const { stepMillis, steps, respond, inFlight = () => 1 } = options
    const fiber = yield* Effect.forkChild(call, { startImmediately: true })
    const ended = () => fiber.pollUnsafe() !== undefined
    for (let step = 0; step < steps; step++) {
      yield* waitUntil(() => ended() || held.waiting() >= inFlight(step))
      if (ended()) break
      yield* TestClock.adjust(stepMillis)
      held.answerAll(respond)
    }
    yield* waitUntil(() => ended() || held.waiting() > 0)
    if (!ended()) {
      yield* Fiber.interrupt(fiber)
      return yield* Effect.die(new Error(`the call was still running after ${steps} steps`))
    }
    return yield* Fiber.join(fiber)
  }).pipe(Effect.provide(TestClock.layer()))
