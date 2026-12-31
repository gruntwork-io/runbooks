import { Clock, Effect, Option, Predicate, Schema } from "effect"
import { type ForgeFailure, RetryAfterMillis } from "@runbooks/core/errors"
import { quoteLines } from "@runbooks/core/services/ProcessSpawner"
import { classifyTlsError, transportReason } from "@runbooks/core/domain/tls/system-ca"

export const FORGE_HTTP = {
  requestMillis: 30_000,
  maxBodyBytes: 8 * 1024 * 1024,
  maxPages: 100,
  listMillis: 2 * 60_000,
  maxListBytes: 64 * 1024 * 1024,
  maxRedirects: 5,
} as const

/** GitHub and GitLab answer 429; GitHub also 403 with x-ratelimit-remaining 0 or a retry-after. */
const rateLimited = (answer: ForgeAnswer): boolean =>
  answer.status === 429 ||
  (answer.status === 403 &&
    (answer.headers.get("x-ratelimit-remaining") === "0" || answer.headers.has("retry-after")))

const within = Schema.decodeUnknownOption(RetryAfterMillis)

/** GitHub's order: retry-after, seconds or an HTTP date; else x-ratelimit-reset, epoch seconds. */
const waitOf = (answer: ForgeAnswer, now: number): Option.Option<RetryAfterMillis> => {
  const retry = answer.headers.get("retry-after") ?? ""
  const retryWait = within(/^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - now)
  if (Option.isSome(retryWait) || answer.headers.get("x-ratelimit-remaining") !== "0")
    return retryWait
  return within(Number(answer.headers.get("x-ratelimit-reset")) * 1000 - now)
}

const rateLimitFields = (
  answer: ForgeAnswer,
  now: number,
): Pick<ForgeFailure, "rateLimited" | "retryAfterMillis"> => {
  if (!rateLimited(answer)) return {}
  return { rateLimited: true, retryAfterMillis: Option.getOrUndefined(waitOf(answer, now)) }
}

const Texts = Schema.Array(Schema.String)
const isTexts = Schema.is(Texts)

const RefusedEntry = Schema.Union([
  Schema.String,
  Schema.Struct({
    message: Schema.optionalKey(Schema.String),
    field: Schema.optionalKey(Schema.String),
    code: Schema.optionalKey(Schema.String),
  }),
])

const Refusal = Schema.Struct({
  message: Schema.optionalKey(
    Schema.Union([Schema.String, Texts, Schema.Record(Schema.String, Texts)]),
  ),
  errors: Schema.optionalKey(Schema.Array(RefusedEntry)),
  error: Schema.optionalKey(Schema.String),
  error_description: Schema.optionalKey(Schema.String),
})

const readRefusal = Schema.decodeUnknownOption(Schema.fromJsonString(Refusal))

const messageTexts = (message: (typeof Refusal.Type)["message"] = []): ReadonlyArray<string> => {
  if (Predicate.isString(message)) return [message]
  if (isTexts(message)) return message
  return Object.entries(message).flatMap(([field, texts]) =>
    texts.map((text) => `${field} ${text}`),
  )
}

const entryText = (entry: typeof RefusedEntry.Type): string => {
  if (Predicate.isString(entry)) return entry
  return entry.message ?? [entry.field, entry.code].filter(Predicate.isNotUndefined).join(" ")
}

const joined = (texts: ReadonlyArray<string | undefined>, by: string): string =>
  texts.filter((text) => text !== undefined && text !== "").join(by)

const refusalWords = (body: string): string => {
  const refusal = Option.getOrUndefined(readRefusal(body))
  if (refusal === undefined) return body
  const message = joined(messageTexts(refusal.message), "; ")
  const errors = joined((refusal.errors ?? []).map(entryText), "; ")
  return (
    joined([message, errors], ": ") ||
    joined([refusal.error, refusal.error_description], ": ") ||
    body
  )
}

export interface ForgeAnswer {
  readonly status: number
  readonly ok: boolean
  readonly statusText: string
  readonly headers: Headers
  readonly body: string
  readonly bytes: number
}

interface ForgeRequest extends Omit<RequestInit, "headers"> {
  readonly headers?: Readonly<Record<string, string>>
}

export interface ForgeHttp<E> {
  readonly send: (url: string, init?: ForgeRequest) => Effect.Effect<ForgeAnswer, E>
  readonly ok: (answer: ForgeAnswer) => Effect.Effect<ForgeAnswer, E>
  readonly decode: <A>(
    schema: Schema.Codec<A, unknown>,
    answer: ForgeAnswer,
    what: string,
  ) => Effect.Effect<A, E>
  readonly list: <A, B>(
    what: string,
    item: Schema.Codec<A, unknown>,
    pages: (
      readPage: (answer: ForgeAnswer) => Effect.Effect<ReadonlyArray<A>, E>,
      tooManyPages: Effect.Effect<never, E>,
    ) => Effect.Effect<B, E>,
  ) => Effect.Effect<B, E>
}

/** Node's fetch drops white space around a value, and quotes one it refuses for any of these. */
const unsendable = (value: string): boolean =>
  /[^\t\x20-\x7e\x80-\xff]/.test(value.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, ""))

class BodyTooLong extends Error {}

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

class RedirectRefused extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])

/** Bun's and Node's fetch send a header such as PRIVATE-TOKEN on to a redirect's other origin. */
async function fetchWithinOrigin(
  forge: string,
  url: string,
  init: ForgeRequest,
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
        response.status,
        `${forge} at ${origin} redirected a request ${next === undefined ? "to no URL" : `to ${next.origin}`}: Runbooks follows a redirect only within the same https:// origin, so a token goes nowhere else.`,
      )
    if (method !== "GET" && method !== "HEAD" && response.status !== 307 && response.status !== 308)
      throw new RedirectRefused(
        response.status,
        `${forge} at ${origin} answered a ${method} request with ${response.status}, which would resend it as a GET: Runbooks follows only a 307 or 308 for it.`,
      )
    if (followed === FORGE_HTTP.maxRedirects)
      throw new RedirectRefused(
        response.status,
        `${forge} at ${origin} redirected a request more than ${FORGE_HTTP.maxRedirects} times.`,
      )
    at = next.href
  }
}

export const makeForgeHttp = <E>(
  forge: string,
  error: (failure: ForgeFailure) => E,
): ForgeHttp<E> => {
  const seconds = Math.round(FORGE_HTTP.requestMillis / 1000)
  const minutes = Math.round(FORGE_HTTP.listMillis / 60_000)
  const mebibytes = (bytes: number) => Math.round(bytes / (1024 * 1024))
  const count = (n: number) => n.toLocaleString("en-US")
  const unusable = (status: number, message: string) =>
    error({ status, message, answer: "unusable" })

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
                  : quoteLines(refusalWords(answer.body).split(/\r?\n/u)).join("\n"),
              ...rateLimitFields(answer, now),
            }),
          ),
        )

  const decode: ForgeHttp<E>["decode"] = (schema, answer, what) => {
    const unreadable = () =>
      unusable(answer.status, `${forge} answered with ${what} this app cannot read.`)
    return Effect.try({ try: (): unknown => JSON.parse(answer.body), catch: unreadable }).pipe(
      Effect.flatMap((json) =>
        Schema.decodeUnknownEffect(schema)(json).pipe(Effect.mapError(unreadable)),
      ),
    )
  }

  return {
    send: (url, init = {}) =>
      Effect.suspend(() => {
        if (Object.values(init.headers ?? {}).some(unsendable))
          return Effect.fail(
            error({
              status: 0,
              answer: "neverAsked",
              message: `Runbooks sent ${forge} no request: the token has a character that a request can't carry.`,
            }),
          )
        let answered: number | undefined
        return Effect.tryPromise({
          try: async (signal) => {
            const response = await fetchWithinOrigin(forge, url, init, signal)
            answered = response.status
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
          catch: (cause) => {
            if (cause instanceof RedirectRefused) return unusable(cause.status, cause.message)
            if (answered === undefined)
              return error({
                status: 0,
                message: transportReason(cause),
                kind: classifyTlsError(cause),
              })
            return unusable(
              answered,
              cause instanceof BodyTooLong
                ? `${forge} answered with more than ${mebibytes(FORGE_HTTP.maxBodyBytes)} MiB.`
                : `${forge}'s answer broke off: ${transportReason(cause)}`,
            )
          },
        }).pipe(
          Effect.timeoutOrElse({
            duration: FORGE_HTTP.requestMillis,
            orElse: () =>
              Effect.fail(
                answered === undefined
                  ? error({
                      status: 0,
                      message: `${forge} did not answer within ${seconds} seconds.`,
                      kind: "network",
                    })
                  : unusable(
                      answered,
                      `${forge}'s answer wasn't complete within ${seconds} seconds.`,
                    ),
              ),
          }),
        )
      }),

    ok,

    decode,

    list: (what, item, pages) =>
      Effect.suspend(() => {
        const pageOf = Schema.Array(item)
        let listed = 0
        let pagesRead = 0
        let itemsRead = 0
        let status = 0
        const counted = (answer: ForgeAnswer) => {
          listed += answer.bytes
          return listed <= FORGE_HTTP.maxListBytes
            ? Effect.succeed(answer)
            : Effect.fail(
                unusable(
                  answer.status,
                  `${forge} listed more than ${mebibytes(FORGE_HTTP.maxListBytes)} MiB of ${what}.`,
                ),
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
                status = answer.status
              }),
            ),
          )
        const tooManyPages = Effect.suspend(() =>
          Effect.fail(
            unusable(status, `${forge} listed more than ${FORGE_HTTP.maxPages} pages of ${what}.`),
          ),
        )
        return pages(readPage, tooManyPages).pipe(
          Effect.timeoutOrElse({
            duration: FORGE_HTTP.listMillis,
            orElse: () => {
              const message =
                `${forge} took more than ${minutes} minutes to list ${what}: Runbooks read ` +
                `${count(pagesRead)} pages (${count(itemsRead)} ${what}), so the list is ` +
                `incomplete. Try again.`
              return Effect.fail(
                pagesRead === 0 ? error({ status: 0, message }) : unusable(status, message),
              )
            },
          }),
        )
      }),
  }
}
