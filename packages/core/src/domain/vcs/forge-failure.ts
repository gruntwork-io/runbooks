import { Effect, Option } from "effect"
import { cutText, withFullStop } from "../../cut-text.ts"
import { INVISIBLE_CHARACTER } from "../../document/invisible.ts"
import { GitHubApiError, GitLabApiError } from "../../errors/index.ts"
import type { ForgeApiError } from "../../services/ForgeClient.ts"
import type { SystemTrustShape } from "../../services/SystemTrust.ts"
import { redactSecrets } from "./redact.ts"

const MAX_QUOTED = 200

/** A terminal acts on C0, DEL and C1: ESC and 0x9b start sequences, BEL ends OSC 52 (clipboard). */
const isControl = (char: string): boolean => {
  const code = char.charCodeAt(0)
  return code < 0x20 || (code >= 0x7f && code <= 0x9f)
}

const isFormat = (char: string): boolean => INVISIBLE_CHARACTER.test(char)

/** U+2800, the blank Braille pattern, is neither whitespace nor default-ignorable. */
const isBlank = (char: string): boolean => /[\s\u2800]/u.test(char)

const withoutControls = (text: string): string =>
  Array.from(text, (char) =>
    isBlank(char) ? " " : isControl(char) || isFormat(char) ? "" : char,
  ).join("")

const bare = (text: string): string =>
  Array.from(text)
    .filter((char) => !isBlank(char) && !isControl(char) && !isFormat(char))
    .join("")

export const quoted = (message: string, secret: string | undefined): string => {
  const shown = withoutControls(message)
  const hidden = secret === undefined ? "" : bare(secret)
  if (hidden !== "" && bare(message).includes(hidden))
    return "(what it said held a secret the app sent it, so the app does not show it)"
  const line = redactSecrets(shown).replace(/\s+/g, " ").trim()
  return line.length > MAX_QUOTED ? `${cutText(line, MAX_QUOTED)}…` : line
}

export const CUSTOM_CA_ITEM = "Custom CA Certificate…, in the Menu at the top right of the window"

/** Bun reads NODE_EXTRA_CA_CERTS only as it starts, so a new CA needs the command run again. */
const HEADLESS_CA = "Set NODE_EXTRA_CA_CERTS to your organization's CA certificate file"

const HEADLESS_RETRY = "run it again"

export const certificateFailureText = (
  error: ForgeApiError,
  at: string,
  retry: string,
  trust: Option.Option<SystemTrustShape>,
  secret?: string,
): string | undefined => {
  const said = quoted(error.message, secret)
  const again = Option.isSome(trust) ? retry : HEADLESS_RETRY
  switch (error.kind) {
    case "tls": {
      const untrusted = `${at}: its certificate isn't signed by an authority Runbooks trusts.`
      if (Option.isNone(trust)) return `${untrusted} ${HEADLESS_CA}, then ${again}. Error: ${said}`
      return error.trustNotRead === undefined
        ? `${untrusted} Add your organization's CA certificate with ${CUSTOM_CA_ITEM}, or install it in the system's trust store, then ${again}. Error: ${said}`
        : `${untrusted} Add your organization's CA certificate with ${CUSTOM_CA_ITEM}, then ${again}. If you install it in the system's trust store instead, restart Runbooks: it couldn't read the store again (${quoted(error.trustNotRead, secret)}). Error: ${said}`
    }
    case "server-cert":
      return `${at}: its certificate is invalid: it has expired, isn't valid yet, was revoked or was issued for another host. Adding a CA certificate won't fix it: check this computer's date and time, or ask the host's administrator to fix its certificate, then ${again}. Error: ${said}`
    case "network":
    case undefined:
      return undefined
  }
}

const waitText = (millis: number): string => {
  if (millis < 60_000) return "less than a minute"
  const minutes = Math.ceil(millis / 60_000)
  if (minutes <= 60) return `about ${minutes} minute${minutes === 1 ? "" : "s"}`
  const hours = Math.round(millis / 3_600_000)
  return `about ${hours} hour${hours === 1 ? "" : "s"}`
}

export const rateLimitText = (
  error: ForgeApiError,
  at: string,
  again: string,
  {
    outcome,
    secret,
  }: { readonly outcome?: string | undefined; readonly secret?: string | undefined } = {},
): string | undefined => {
  if (error.rateLimited !== true) return undefined
  const said = quoted(error.message, secret)
  return `${at} takes no more requests for now${outcome === undefined ? "" : `, so ${outcome}`}: ${withFullStop(said)} Wait${error.retryAfterMillis === undefined ? "" : ` ${waitText(error.retryAfterMillis)}`}, then ${again}.`
}

export const lookupFailureText = (
  error: ForgeApiError,
  {
    at,
    secret,
    trust,
    scopeHint,
  }: {
    readonly at: string
    readonly secret?: string | undefined
    readonly trust: Option.Option<SystemTrustShape>
    readonly scopeHint?: string | undefined
  },
): string => {
  const limited = rateLimitText(error, at, "try again", { secret })
  if (limited !== undefined) return limited
  const certificate = certificateFailureText(error, at, "try again", trust, secret)
  if (certificate !== undefined) return certificate
  const said = quoted(error.message, secret)
  if (error.answer !== undefined) return `${at}: ${said}`
  if (error.status === 0) return `${at} could not be reached: ${said}`
  const scope = error.status === 401 || error.status === 403 ? (scopeHint ?? "") : ""
  return `${at} answered ${error.status}${said === "" ? "" : `: ${said}`}${scope}`
}

const notReread = (error: ForgeApiError, trustNotRead: string): ForgeApiError => {
  const fields = { status: 0, message: error.message, kind: "tls", trustNotRead } as const
  return error._tag === "GitHubApiError" ? new GitHubApiError(fields) : new GitLabApiError(fields)
}

/** A tls failure ends the handshake before a request is sent, so the retry repeats nothing. */
export const withTrustReread = <A, R>(
  trust: Option.Option<SystemTrustShape>,
  call: Effect.Effect<A, ForgeApiError, R>,
): Effect.Effect<A, ForgeApiError, R> =>
  Option.match(trust, {
    onNone: () => call,
    onSome: ({ reread }) =>
      call.pipe(
        Effect.catchIf(
          (error) => error.kind === "tls",
          (error) =>
            Effect.flatMap(reread, (notRead) =>
              Option.match(notRead, {
                onNone: () => call,
                onSome: ({ message }) => Effect.fail(notReread(error, message)),
              }),
            ),
        ),
      ),
  })
