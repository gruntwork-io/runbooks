/**
 * How the forge clients (GitHubHttpClient, GitLabHttpClient) make a request
 * to a forge's REST API: each one cancelled when its call is interrupted,
 * given up after `FORGE_HTTP.requestMillis`, its answer read up to
 * `FORGE_HTTP.maxBodyBytes`, and its JSON decoded by a schema. A list reads
 * at most `FORGE_HTTP.maxPages` pages.
 */
import { Effect, Schema } from "effect"
import type { VcsTransportErrorKind } from "@runbooks/core/errors"
import { errorMessage } from "@runbooks/core/errors/message"
import { classifyTlsError } from "@runbooks/core/domain/tls/system-ca"

/** How far one request to a forge's REST API may go. */
export const FORGE_HTTP = {
  /** How long one request may take, its answer read included. */
  requestMillis: 30_000,
  /** The most bytes of one answer read: one longer fails the request. */
  maxBodyBytes: 8 * 1024 * 1024,
  /** The most pages one list reads: one with more fails, rather than reading on. */
  maxPages: 100,
} as const

/** A forge error's fields: status 0 when no answer came that the app can use, `kind` for a transport failure. */
export interface ForgeErrorFields {
  readonly status: number
  readonly message: string
  readonly kind?: VcsTransportErrorKind | undefined
}

/** An answer, its body read whole. */
export interface ForgeAnswer {
  readonly status: number
  readonly ok: boolean
  readonly statusText: string
  readonly headers: Headers
  readonly body: string
}

export interface ForgeHttp<E> {
  /** One request. An answer of any status succeeds; no answer, or one too long, fails. */
  readonly send: (url: string, init?: RequestInit) => Effect.Effect<ForgeAnswer, E>
  /** `answer` when its status is 2xx; otherwise its status, and its body as the message. */
  readonly ok: (answer: ForgeAnswer) => Effect.Effect<ForgeAnswer, E>
  /** `answer`'s body as `schema` reads it. `what` names it in the error, which quotes none of it. */
  readonly decode: <A>(
    schema: Schema.Codec<A, unknown>,
    answer: ForgeAnswer,
    what: string,
  ) => Effect.Effect<A, E>
  /** The failure of a list of `what` with more than `FORGE_HTTP.maxPages` pages. */
  readonly tooManyPages: (what: string) => Effect.Effect<never, E>
}

/** Read past `FORGE_HTTP.maxBodyBytes`. */
class BodyTooLong extends Error {}

/** The body of `response` as text, failing with `BodyTooLong` past `FORGE_HTTP.maxBodyBytes`. */
async function readBody(response: Response): Promise<string> {
  const declared = Number(response.headers.get("content-length"))
  if (declared > FORGE_HTTP.maxBodyBytes) {
    await response.body?.cancel()
    throw new BodyTooLong()
  }
  if (response.body === null) return ""
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let read = 0
  let text = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return text + decoder.decode()
    read += value.byteLength
    if (read > FORGE_HTTP.maxBodyBytes) {
      await reader.cancel()
      throw new BodyTooLong()
    }
    text += decoder.decode(value, { stream: true })
  }
}

/** Requests to the forge named `forge`, failing with `error`. */
export const makeForgeHttp = <E>(
  forge: string,
  error: (fields: ForgeErrorFields) => E,
): ForgeHttp<E> => {
  const seconds = Math.round(FORGE_HTTP.requestMillis / 1000)
  const mebibytes = Math.round(FORGE_HTTP.maxBodyBytes / (1024 * 1024))
  return {
    send: (url, init = {}) =>
      Effect.tryPromise({
        try: async (signal) => {
          const response = await fetch(url, { ...init, signal })
          return {
            status: response.status,
            ok: response.ok,
            statusText: response.statusText,
            headers: response.headers,
            body: await readBody(response),
          }
        },
        catch: (cause) =>
          cause instanceof BodyTooLong
            ? error({ status: 0, message: `${forge} answered with more than ${mebibytes} MiB.` })
            : error({ status: 0, message: errorMessage(cause), kind: classifyTlsError(cause) }),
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

    ok: (answer) =>
      answer.ok
        ? Effect.succeed(answer)
        : Effect.fail(error({ status: answer.status, message: answer.body || answer.statusText })),

    decode: (schema, answer, what) => {
      const unreadable = () =>
        error({ status: 0, message: `${forge} answered with ${what} this app cannot read.` })
      return Effect.try({ try: (): unknown => JSON.parse(answer.body), catch: unreadable }).pipe(
        Effect.flatMap((json) =>
          Schema.decodeUnknownEffect(schema)(json).pipe(Effect.mapError(unreadable)),
        ),
      )
    },

    tooManyPages: (what) =>
      Effect.fail(
        error({
          status: 0,
          message: `${forge} listed more than ${FORGE_HTTP.maxPages} pages of ${what}.`,
        }),
      ),
  }
}
