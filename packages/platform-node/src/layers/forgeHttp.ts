/**
 * How the forge clients (GitHubHttpClient, GitLabHttpClient) make a request
 * to a forge's REST API: each one cancelled when its call is interrupted,
 * given up after `FORGE_HTTP.requestMillis`, its answer read up to
 * `FORGE_HTTP.maxBodyBytes`, and its JSON decoded by a schema. A list reads
 * at most `FORGE_HTTP.maxPages` pages, holding at most
 * `FORGE_HTTP.maxListBytes`, in at most `FORGE_HTTP.listMillis`. A refused
 * answer's body is quoted as a failure's text is (ERROR_TEXT_BOUNDS). A
 * redirect is followed only within the request's own https origin, at most
 * `FORGE_HTTP.maxRedirects` times (see fetchWithinOrigin).
 */
import { Clock, Effect, Schema } from "effect"
import type { VcsTransportErrorKind } from "@runbooks/core/errors"
import { quoteLines } from "@runbooks/core/services/ProcessSpawner"
import { classifyTlsError, transportReason } from "@runbooks/core/domain/tls/system-ca"

/** How far one request to a forge's REST API may go. */
export const FORGE_HTTP = {
  /** How long one request may take, its answer read included. */
  requestMillis: 30_000,
  /** The most bytes of one answer read: one longer fails the request. */
  maxBodyBytes: 8 * 1024 * 1024,
  /**
   * The most pages one list reads: one with more fails, rather than reading
   * on, or, for a list a caller takes cut (a repository's labels), is the
   * pages read, marked `truncated`.
   */
  maxPages: 100,
  /**
   * How long one list may take, all its pages included, on top of
   * `requestMillis` for each request: one still reading fails. Without it
   * a list of slow pages holds its caller for up to `maxPages` requests'
   * time, and a GitPullRequest run is one: it lists the requests open
   * from its branch when the forge refuses a second (`findOpenPullRequest`).
   * 2 minutes is a limit chosen for a whole list: with none, one could take
   * `maxPages` times `requestMillis`, 50 minutes.
   */
  listMillis: 2 * 60_000,
  /**
   * The most bytes one list reads across its pages: one with more fails,
   * rather than reading on. A self-hosted GitLab's URL is the runbook
   * author's, so without it a list could read `maxPages` pages of
   * `maxBodyBytes` each, 800 MiB. The longest real list at `maxPages` is a
   * list of repositories: a page of 100 of an organization's from GitHub
   * was 587,111 bytes, and of a group's projects from GitLab 530,787
   * (both measured 2026-11-29), so 100 pages are 56 MiB at most. 64 MiB
   * holds that, with room.
   */
  maxListBytes: 64 * 1024 * 1024,
  /**
   * The most redirects one request follows, each within its own https
   * origin. fetch's own limit is 20; a forge's API moves a renamed
   * project or repository once.
   */
  maxRedirects: 5,
  /**
   * The longest wait a rate limit's headers are taken at. GitHub's limits
   * reset within the hour; a wait past a day is a header, or a clock,
   * that is wrong.
   */
  maxRateLimitWaitMillis: 24 * 60 * 60 * 1000,
} as const

/**
 * A forge error's fields: status 0 when no answer came that the app can
 * use, `kind` for a transport failure, `rateLimited` for an answer that
 * says the forge takes no more requests for now.
 */
export interface ForgeErrorFields {
  readonly status: number
  readonly message: string
  readonly kind?: VcsTransportErrorKind | undefined
  readonly rateLimited?: boolean | undefined
  readonly retryAfterMillis?: number | undefined
}

/**
 * Whether `answer` says the forge takes no more requests for now: a 429,
 * which GitHub and GitLab both give, or a 403 with GitHub's rate-limit
 * headers, `x-ratelimit-remaining: 0` (its primary limit) or a
 * `retry-after` (its secondary one). A 403 without them is the token's.
 *
 * A `retry-after` counts whatever its value, an empty one too: its name
 * says the request may be tried again, its value only when. Any other
 * `remaining` than 0, such as 1, leaves a point to spend: the 403 is the
 * token's. Headers come trimmed (fetch's own rule), so " 0 " is "0".
 */
const rateLimited = (answer: ForgeAnswer): boolean =>
  answer.status === 429 ||
  (answer.status === 403 &&
    (answer.headers.get("x-ratelimit-remaining") === "0" || answer.headers.has("retry-after")))

/**
 * How long a rate-limited `answer` says to wait from `now`, in
 * milliseconds, in GitHub's order: its `retry-after`, seconds or an HTTP
 * date; else, when `x-ratelimit-remaining` is 0, its `x-ratelimit-reset`,
 * in epoch seconds. A reset with points left is the primary limit's, not
 * this refusal's. Each counts only for a time after `now` and at most
 * `FORGE_HTTP.maxRateLimitWaitMillis` past it: a value that reads as no
 * time (empty, "soon", NaN to Date.parse or Number) is none. With none,
 * undefined, and the words say to wait without saying how long.
 */
const waitOf = (answer: ForgeAnswer, now: number): number | undefined => {
  const within = (millis: number) =>
    millis > 0 && millis <= FORGE_HTTP.maxRateLimitWaitMillis ? millis : undefined
  const retry = answer.headers.get("retry-after") ?? ""
  const retryWait = within(/^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - now)
  if (retryWait !== undefined || answer.headers.get("x-ratelimit-remaining") !== "0")
    return retryWait
  return within(Number(answer.headers.get("x-ratelimit-reset")) * 1000 - now)
}

/** What a refused `answer` says of a rate limit, its wait measured from `now`. */
const rateLimitFields = (
  answer: ForgeAnswer,
  now: number,
): Pick<ForgeErrorFields, "rateLimited" | "retryAfterMillis"> => {
  if (!rateLimited(answer)) return {}
  const wait = waitOf(answer, now)
  return wait === undefined ? { rateLimited: true } : { rateLimited: true, retryAfterMillis: wait }
}

/** An answer, its body read whole. */
export interface ForgeAnswer {
  readonly status: number
  readonly ok: boolean
  readonly statusText: string
  readonly headers: Headers
  readonly body: string
  /** The bytes of the body as it came. */
  readonly bytes: number
}

export interface ForgeHttp<E> {
  /** One request. An answer of any status succeeds; no answer, or one too long, fails. */
  readonly send: (url: string, init?: RequestInit) => Effect.Effect<ForgeAnswer, E>
  /**
   * `answer` when its status is 2xx; otherwise its status, and its body,
   * quoted, as the message, or with no body its status line: `502 Bad
   * Gateway`, or `502` with no reason, as HTTP/2 gives none; and
   * `rateLimited` when the answer says it is a rate limit, with
   * `retryAfterMillis` when its headers say how long to wait, as the
   * Clock measures it.
   */
  readonly ok: (answer: ForgeAnswer) => Effect.Effect<ForgeAnswer, E>
  /** `answer`'s body as `schema` reads it. `what` names it in the error, which quotes none of it. */
  readonly decode: <A>(
    schema: Schema.Codec<A, unknown>,
    answer: ForgeAnswer,
    what: string,
  ) => Effect.Effect<A, E>
  /** The failure of a list of `what` with more than `FORGE_HTTP.maxPages` pages. */
  readonly tooManyPages: (what: string) => Effect.Effect<never, E>
  /**
   * The list of `what` that `pages`, a forge's page loop, reads. The loop
   * reads each page's answer through `readPage`, which fails one that is
   * not 2xx, fails the list once its pages hold more than
   * `FORGE_HTTP.maxListBytes`, and gives the page's items as `item` reads
   * them. A list still running after `FORGE_HTTP.listMillis` fails, its
   * requests in flight cancelled, saying how many pages and items it had
   * read: it never gives the items it has as the whole list.
   */
  readonly list: <A, B>(
    what: string,
    item: Schema.Codec<A, unknown>,
    pages: (
      readPage: (answer: ForgeAnswer) => Effect.Effect<ReadonlyArray<A>, E>,
    ) => Effect.Effect<B, E>,
  ) => Effect.Effect<B, E>
}

/** Read past `FORGE_HTTP.maxBodyBytes`. */
class BodyTooLong extends Error {}

/** The body of `response` as text, and its bytes, failing with `BodyTooLong` past `FORGE_HTTP.maxBodyBytes`. */
async function readBody(response: Response): Promise<{ text: string; bytes: number }> {
  const declared = Number(response.headers.get("content-length"))
  if (declared > FORGE_HTTP.maxBodyBytes) {
    await response.body?.cancel()
    throw new BodyTooLong()
  }
  if (response.body === null) return { text: "", bytes: 0 }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let read = 0
  let text = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return { text: text + decoder.decode(), bytes: read }
    read += value.byteLength
    if (read > FORGE_HTTP.maxBodyBytes) {
      await reader.cancel()
      throw new BodyTooLong()
    }
    text += decoder.decode(value, { stream: true })
  }
}

/** A redirect `fetchWithinOrigin` does not follow, saying why. */
class RedirectRefused extends Error {}

/** The statuses whose `location` names where the answer is. */
const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])

/**
 * `fetch(url, init)`, following a redirect only to `url`'s own origin, and
 * only when that is https, at most `FORGE_HTTP.maxRedirects` times. The
 * origin is scheme, host and port: another port on the same host is
 * another server, which may be no forge, so a redirect there is refused. fetch
 * would follow one anywhere, and Bun and Node send a header such as
 * GitLab's PRIVATE-TOKEN on to the new origin (they drop only
 * Authorization): a host answering 302 to http://127.0.0.1 got the token
 * there in plaintext. A request other than GET or HEAD follows only a 307
 * or 308, which keep its method and body; fetch resends one answered 301,
 * 302 or 303 as a GET. A 3xx with no `location` is the answer.
 */
async function fetchWithinOrigin(
  forge: string,
  url: string,
  init: RequestInit,
  signal: AbortSignal,
): Promise<Response> {
  const { origin, protocol } = new URL(url)
  const method = (init.method ?? "GET").toUpperCase()
  let at = url
  for (let followed = 0; ; followed++) {
    const response = await fetch(at, { ...init, redirect: "manual", signal })
    const location = response.headers.get("location")
    if (!REDIRECTS.has(response.status) || location === null) return response
    await response.body?.cancel()
    const next = (() => {
      try {
        return new URL(location, at)
      } catch {
        return undefined
      }
    })()
    if (next?.origin !== origin || protocol !== "https:")
      throw new RedirectRefused(
        `${forge} at ${origin} redirected a request ${next === undefined ? "to no URL" : `to ${next.origin}`}: Runbooks follows a redirect only within the same https:// origin, so a token goes nowhere else.`,
      )
    if (method !== "GET" && method !== "HEAD" && response.status !== 307 && response.status !== 308)
      throw new RedirectRefused(
        `${forge} at ${origin} answered a ${method} request with ${response.status}, which would resend it as a GET: Runbooks follows only a 307 or 308 for it.`,
      )
    if (followed === FORGE_HTTP.maxRedirects)
      throw new RedirectRefused(
        `${forge} at ${origin} redirected a request more than ${FORGE_HTTP.maxRedirects} times.`,
      )
    at = next.href
  }
}

/** Requests to the forge named `forge`, failing with `error`. */
export const makeForgeHttp = <E>(
  forge: string,
  error: (fields: ForgeErrorFields) => E,
): ForgeHttp<E> => {
  const seconds = Math.round(FORGE_HTTP.requestMillis / 1000)
  const minutes = Math.round(FORGE_HTTP.listMillis / 60_000)
  const mebibytes = (bytes: number) => Math.round(bytes / (1024 * 1024))
  const count = (n: number) => n.toLocaleString("en-US")

  const ok: ForgeHttp<E>["ok"] = (answer) =>
    answer.ok
      ? Effect.succeed(answer)
      : Effect.flatMap(Clock.currentTimeMillis, (now) =>
          Effect.fail(
            error({
              status: answer.status,
              message:
                answer.body === ""
                  ? `${answer.status} ${answer.statusText}`.trim()
                  : quoteLines(answer.body.split(/\r?\n/u)).join("\n"),
              ...rateLimitFields(answer, now),
            }),
          ),
        )

  const decode: ForgeHttp<E>["decode"] = (schema, answer, what) => {
    const unreadable = () =>
      error({ status: 0, message: `${forge} answered with ${what} this app cannot read.` })
    return Effect.try({ try: (): unknown => JSON.parse(answer.body), catch: unreadable }).pipe(
      Effect.flatMap((json) =>
        Schema.decodeUnknownEffect(schema)(json).pipe(Effect.mapError(unreadable)),
      ),
    )
  }

  return {
    send: (url, init = {}) =>
      Effect.tryPromise({
        try: async (signal) => {
          const response = await fetchWithinOrigin(forge, url, init, signal)
          const { text, bytes } = await readBody(response)
          return {
            status: response.status,
            ok: response.ok,
            statusText: response.statusText,
            headers: response.headers,
            body: text,
            bytes,
          }
        },
        catch: (cause) =>
          cause instanceof BodyTooLong
            ? error({
                status: 0,
                message: `${forge} answered with more than ${mebibytes(FORGE_HTTP.maxBodyBytes)} MiB.`,
              })
            : cause instanceof RedirectRefused
              ? error({ status: 0, message: cause.message })
              : error({
                  status: 0,
                  message: transportReason(cause),
                  kind: classifyTlsError(cause),
                }),
      }).pipe(
        Effect.timeoutOrElse({
          duration: FORGE_HTTP.requestMillis,
          orElse: () =>
            Effect.fail(
              error({
                status: 0,
                message: `${forge} did not answer within ${seconds} seconds.`,
                kind: "network",
              }),
            ),
        }),
      ),

    ok,

    decode,

    tooManyPages: (what) =>
      Effect.fail(
        error({
          status: 0,
          message: `${forge} listed more than ${FORGE_HTTP.maxPages} pages of ${what}.`,
        }),
      ),

    list: (what, item, pages) =>
      Effect.suspend(() => {
        const pageOf = Schema.Array(item)
        let listed = 0
        let pagesRead = 0
        let itemsRead = 0
        const counted = (answer: ForgeAnswer) => {
          listed += answer.bytes
          return listed <= FORGE_HTTP.maxListBytes
            ? Effect.succeed(answer)
            : Effect.fail(
                error({
                  status: 0,
                  message: `${forge} listed more than ${mebibytes(FORGE_HTTP.maxListBytes)} MiB of ${what}.`,
                }),
              )
        }
        const readPage = (answer: ForgeAnswer) =>
          ok(answer).pipe(
            Effect.flatMap(counted),
            Effect.flatMap((page) => decode(pageOf, page, `a page of ${what}`)),
            Effect.tap((items) =>
              Effect.sync(() => {
                pagesRead++
                itemsRead += items.length
              }),
            ),
          )
        return pages(readPage).pipe(
          Effect.timeoutOrElse({
            duration: FORGE_HTTP.listMillis,
            orElse: () =>
              Effect.fail(
                error({
                  status: 0,
                  message:
                    `${forge} took more than ${minutes} minutes to list ${what}: Runbooks read ` +
                    `${count(pagesRead)} pages (${count(itemsRead)} ${what}), so the list is ` +
                    `incomplete. Try again.`,
                }),
              ),
          }),
        )
      }),
  }
}
