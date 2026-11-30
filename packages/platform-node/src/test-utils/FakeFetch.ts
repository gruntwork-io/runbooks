/**
 * A typed stand-in for `fetch` that answers every request with `respond`.
 * Bun's `fetch` also carries `preconnect`, which no test calls, so the fake's
 * is a no-op.
 */
export function makeFakeFetch(
  respond: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
): typeof fetch {
  return Object.assign(respond, { preconnect: () => {} })
}

/**
 * A `fetch` that never answers: each request waits until its signal is
 * aborted, then rejects as `fetch` does. `signals` holds each request's
 * signal, or undefined for a request given none.
 */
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
