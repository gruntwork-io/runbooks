/**
 * A forge call's failure as the person reads it, wherever one is shown:
 * GitAuth's sign-in and the pull request block's request. `quoted` is the
 * error's own words, fit to show; `certificateFailureText` says what a
 * certificate failure means and how to fix it, where it is read;
 * `withTrustReread` tries a call that failed on an untrusted chain once
 * more, after the system's trust store is read again.
 *
 * Where the words are read is told by `SystemTrust`, which only the app's
 * main gives: the app, with its menus and a trust store it reads again; or,
 * with none, the `runbooks` command, whose Bun reads NODE_EXTRA_CA_CERTS
 * only as it starts. They show there in `runbooks mcp`: `runbooks test`
 * sends GitAuth's token nowhere, and skips a pull request.
 */
import { Effect, Option } from "effect"
import { cutText } from "../../cut-text.ts"
import { INVISIBLE_CHARACTER } from "../../document/invisible.ts"
import { GitHubApiError, GitLabApiError } from "../../errors/index.ts"
import type { ForgeApiError } from "../../services/ForgeClient.ts"
import type { SystemTrustShape } from "../../services/SystemTrust.ts"
import { redactSecrets } from "./redact.ts"

/** The most of an error's own words a message quotes: a host's answer can be a whole page. */
const MAX_QUOTED = 200

/**
 * Whether `char` is a control character a terminal acts on: C0 (ESC
 * starts an escape sequence, and BEL ends OSC 52, which sets the
 * clipboard), DEL, or C1 (0x9b is an 8-bit CSI). By character code: a
 * regex that matches them trips no-control-regex.
 */
const isControl = (char: string): boolean => {
  const code = char.charCodeAt(0)
  return code < 0x20 || (code >= 0x7f && code <= 0x9f)
}

/**
 * Whether `char` is invisible (`INVISIBLE_CHARACTER`: a zero-width space, a
 * bidi override that reorders a line, the combining grapheme joiner
 * U+034F, the Hangul filler U+3164, U+FE0F on its own). A secret check
 * compares words with every one of them gone (`bare`): a host may put one
 * inside a token it echoes.
 */
const isFormat = (char: string): boolean => INVISIBLE_CHARACTER.test(char)

/**
 * Whether `char` shows as a blank: whitespace, or U+2800, the blank Braille
 * pattern, which is neither whitespace nor default-ignorable.
 */
const isBlank = (char: string): boolean => /[\s\u2800]/u.test(char)

/** `text` with each blank a space, and every control or format character gone. */
const withoutControls = (text: string): string =>
  Array.from(text, (char) =>
    isBlank(char) ? " " : isControl(char) || isFormat(char) ? "" : char,
  ).join("")

/** `text` with no blank, control or format character: what a secret check compares. */
const bare = (text: string): string =>
  Array.from(text)
    .filter((char) => !isBlank(char) && !isControl(char) && !isFormat(char))
    .join("")

/**
 * An error's own words, fit to show the person. A client's error carries
 * the host's answer as it came, and `runbooks test` prints it to a
 * terminal, so its control and format characters go (`withoutControls`).
 * A host can echo the token it was sent (fetch, too, quotes a header it
 * refuses), so words that hold `secret` are not shown at all, both
 * compared `bare`: a blank, control or format character the host put
 * inside the token, or one the token held, hides nothing.
 * Other tokens' shapes are redacted, and the rest is put on one line and
 * cut to MAX_QUOTED, after the whole was scanned.
 */
export const quoted = (message: string, secret: string | undefined): string => {
  const shown = withoutControls(message)
  const hidden = secret === undefined ? "" : bare(secret)
  if (hidden !== "" && bare(message).includes(hidden))
    return "(what it said held a secret the app sent it, so the app does not show it)"
  const line = redactSecrets(shown).replace(/\s+/g, " ").trim()
  return line.length > MAX_QUOTED ? `${cutText(line, MAX_QUOTED)}…` : line
}

/**
 * The Custom CA Certificate… item, where the app's menus put it on each
 * platform (customCaMenu, packages/app-main/src/system/customCaChoice.ts,
 * whose test holds the two to each other).
 */
export const CUSTOM_CA_ITEM =
  "Custom CA Certificate…, in the Runbooks menu on macOS or the Help menu on Windows and Linux"

/**
 * How the `runbooks` command takes a CA certificate: Bun reads
 * NODE_EXTRA_CA_CERTS as it starts, and trusts the file's certificates
 * beside its own roots (as Node does). It has no Custom CA setting and reads
 * nothing again: a Check again, which `runbooks mcp` takes, trusts no new
 * certificate until the server starts again.
 */
const HEADLESS_CA = "Set NODE_EXTRA_CA_CERTS to your organization's CA certificate file"

/** The step after setting it, for the command: `runbooks mcp`'s server started again too. */
const HEADLESS_RETRY = "run it again"

/**
 * What a forge call that failed on the host's certificate means, and how
 * to fix it, for `classifyTlsError`'s two certificate kinds: "tls", a chain
 * no authority Runbooks trusts signed, which adding the authority fixes;
 * and "server-cert", a certificate that is itself wrong, which no added
 * authority fixes: the host's administrator does, unless it is this
 * computer's clock that puts the certificate out of date. `at` names the host, as "GitLab at gitlab.example.com".
 *
 * Where `trust` is the app's (`SystemTrust`), the authority goes in with
 * the Custom CA setting or in the system's trust store, then `retry`, the
 * app's step that tries again, such as "Check again or sign in again".
 * When the store could not be read again before the failure was given
 * (`trustNotRead`), a certificate installed there is trusted only after a
 * restart, and the words say so. Where there is none (the `runbooks`
 * command), it goes in NODE_EXTRA_CA_CERTS, then "run it again": those
 * words name no menu and no Check again.
 *
 * The error's own words follow, `quoted` with `secret`, what the call
 * sent. Undefined for any other failure.
 */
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

/**
 * A rate limit's wait in words: "less than a minute", then minutes up to
 * an hour, rounded up (a wait is better long than short), then hours,
 * rounded. Relative, as the app's other durations are ("after 10
 * minutes"): its one absolute time, a token's expiry, is ISO.
 */
const waitText = (millis: number): string => {
  if (millis < 60_000) return "less than a minute"
  const minutes = Math.ceil(millis / 60_000)
  if (minutes <= 60) return `about ${minutes} minute${minutes === 1 ? "" : "s"}`
  const hours = Math.round(millis / 3_600_000)
  return `about ${hours} hour${hours === 1 ? "" : "s"}`
}

/**
 * What a forge's rate limit means (`rateLimited`: its answer that it takes
 * no more requests for now), wherever a forge call's failure is shown:
 * GitAuth's check of a token, and the pull request block's request. It is
 * no fault of the token's, so the words say to wait, never to sign in
 * again. `at` names the forge and host, as "GitHub at github.com";
 * `outcome`, when given, what didn't happen, as "the pull request was not
 * opened"; `again`, the step after the wait. The error's own words follow,
 * `quoted` with `secret`, what the call sent. The wait says about how long
 * when the forge's headers did (`retryAfterMillis`). Undefined for any
 * other failure.
 */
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
  return `${at} takes no more requests for now${outcome === undefined ? "" : `, so ${outcome}`}: ${said}${/[.!?]$/.test(said) ? "" : "."} Wait${error.retryAfterMillis === undefined ? "" : ` ${waitText(error.retryAfterMillis)}`}, then ${again}.`
}

/**
 * A failed lookup of a forge's data for a form, in the words the person
 * acts on, as GitClone's repository browsers and GitPullRequest's labels
 * give them: a rate limit's (wait, then try again), a certificate's, else
 * the status and the host's own words, `quoted` with `secret`, the token
 * the call sent. A status of 0 is a host that could not be reached. A
 * refusal (401 or 403) adds `scopeHint`, the scope the lookup's read needs,
 * when the caller names one. `at` names the forge and host, as "GitHub at
 * github.com".
 */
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
  if (error.status === 0) return `${at} could not be reached: ${said}`
  const scope = error.status === 401 || error.status === 403 ? (scopeHint ?? "") : ""
  return `${at} answered ${error.status}${said === "" ? "" : `: ${said}`}${scope}`
}

/** `error`, saying why the trust store was not read again before it was given. */
const notReread = (error: ForgeApiError, trustNotRead: string): ForgeApiError => {
  const fields = { status: error.status, message: error.message, kind: error.kind, trustNotRead }
  return error._tag === "GitHubApiError" ? new GitHubApiError(fields) : new GitLabApiError(fields)
}

/**
 * `call`, and once more if it fails on a chain no authority Runbooks
 * trusts signed ("tls"), after `trust` reads the system's trust store
 * again: a CA certificate installed there since Runbooks started is
 * trusted then. A "tls" failure is the TLS handshake's, before the request
 * was sent, so the second try repeats nothing the host saw. When the read
 * failed, trust is as it was: the call isn't tried again, and its failure
 * says why (`trustNotRead`). Any other failure, and every failure where
 * nothing reads the store again (`trust` none: the CLI), is `call`'s own.
 */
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
