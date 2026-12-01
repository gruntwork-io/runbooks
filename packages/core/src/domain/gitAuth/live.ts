/**
 * The two `git` providers the entry points serve (the lead's R1):
 *
 * - `gitCredentialProvider`, for the app and `runbooks mcp`: it checks a
 *   token against its host's API (GitHubClient, GitLabClient), signs in
 *   with GitHub's device flow, and reads gh's and glab's logins.
 * - `faceValueGitCredentialProvider`, for `runbooks test`: it takes a token
 *   from the environment or a block's values at face value and sends it
 *   nowhere, as today's test runner does and as the test CLI fakes every
 *   other provider. It reads no CLI and opens no browser.
 */
import { DateTime, Effect, Layer, Option, Redacted } from "effect"
import { CredentialError } from "@runbooks/blocks-core/contract"
import type { InProcessProvider } from "../../credential/inProcess.ts"
import { cutText } from "../../cut-text.ts"
import { INVISIBLE_CHARACTER } from "../../document/invisible.ts"
import { Environment } from "../../services/Environment.ts"
import { FileSystem } from "../../services/FileSystem.ts"
import type { ForgeApiError, ForgeClientShape } from "../../services/ForgeClient.ts"
import { GitHubClient } from "../../services/GitHubClient.ts"
import { GitLabClient } from "../../services/GitLabClient.ts"
import { ProcessSpawner } from "../../services/ProcessSpawner.ts"
import { detectCliCredentials, detectGhConfigHosts } from "../github/auth.ts"
import {
  detectCliCredentialsForHost,
  detectConfigHosts,
  mayAutoSendGlabToken,
} from "../gitlab/auth.ts"
import { redactSecrets } from "../vcs/redact.ts"
import { type GitAuthServices, makeGitProvider, type TokenCheck } from "./provider.ts"
import { cutHost, type GitProvider, PROVIDER_LABELS } from "./request.ts"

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
 * U+034F, the Hangul filler U+3164), or U+FE0F, which the rule passes for
 * an emoji's sake. A secret check compares words with every one of them
 * gone (`bare`), U+FE0F too: a host may put one inside a token it echoes.
 */
const isFormat = (char: string): boolean => INVISIBLE_CHARACTER.test(char) || char === "\uFE0F"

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
const quoted = (message: string, secret: string | undefined): string => {
  const shown = withoutControls(message)
  const hidden = secret === undefined ? "" : bare(secret)
  if (hidden !== "" && bare(message).includes(hidden))
    return "(what it said held a secret the app sent it, so the app does not show it)"
  const line = redactSecrets(shown).replace(/\s+/g, " ").trim()
  return line.length > MAX_QUOTED ? `${cutText(line, MAX_QUOTED)}…` : line
}

/**
 * What a host's refusal means for the block: a kind it branches on, and
 * words for the person, quoting the error only as `quoted` lets it.
 * `secret` is what the call sent the host: the token checked, or the
 * device code polled with.
 */
const refusalOf =
  (provider: GitProvider, host: string, secret?: string) =>
  (error: ForgeApiError): CredentialError => {
    const at = `${PROVIDER_LABELS[provider]} at ${cutHost(host)}`
    const said = quoted(error.message, secret)
    if (error.kind === "tls" || error.kind === "server-cert")
      return new CredentialError({ kind: "tlsError", message: `${at}: ${said}` })
    if (error.kind === "network" || error.status === 0 || error.status >= 500)
      return new CredentialError({ kind: "network", message: `${at} did not answer: ${said}` })
    if (error.status === 401 || error.status === 403)
      return new CredentialError({ kind: "accessDenied", message: `${at} refused the token.` })
    if (error.status === 400)
      return new CredentialError({ kind: "invalidParams", message: `${at}: ${said}` })
    return new CredentialError({ kind: "internal", message: `${at}: ${said}` })
  }

/** An ISO time a client gave, as the identity's expiry. */
const expiryOf = (iso: string | undefined): Option.Option<DateTime.Utc> =>
  iso === undefined ? Option.none() : DateTime.make(iso)

/** The checked login a client's validation gives. */
const checked = (validation: {
  readonly user: { readonly login: string }
  readonly scopes?: ReadonlyArray<string> | undefined
  readonly expiresAt?: string | undefined
}): TokenCheck => ({
  user: Option.some(validation.user.login),
  scopes: Option.fromUndefinedOr(validation.scopes),
  expiresAt: expiryOf(validation.expiresAt),
})

/**
 * The app's `git` provider: tokens checked over the network, GitHub's
 * device flow, and gh's and glab's logins, each CLI run with the
 * provider's environment, never the app's own.
 */
export const gitCredentialProvider: Effect.Effect<
  InProcessProvider,
  never,
  GitHubClient | GitLabClient | ProcessSpawner | FileSystem | Environment
> = Effect.gen(function* () {
  const github = yield* GitHubClient
  const gitlab = yield* GitLabClient
  const spawner = yield* ProcessSpawner
  const files = yield* FileSystem
  const { platform } = yield* Environment
  /** The CLI readers' services: the app's spawner and files, and the provider's environment. */
  const asProvider = (environment: Readonly<Record<string, string>>) =>
    Layer.mergeAll(
      Layer.succeed(ProcessSpawner, spawner),
      Layer.succeed(FileSystem, files),
      Layer.succeed(Environment, {
        get: (key) => Effect.succeed(environment[key]),
        getAll: () => Effect.succeed({ ...environment }),
        platform,
      }),
    )
  const services: GitAuthServices = {
    check: (provider, host, token) => {
      const forge: ForgeClientShape<ForgeApiError> = provider === "github" ? github : gitlab
      return forge
        .validateToken(Redacted.value(token), host)
        .pipe(
          Effect.map(checked),
          Effect.mapError(refusalOf(provider, host, Redacted.value(token))),
        )
    },
    deviceFlow: Option.some({
      start: (clientId, scopes, host) =>
        github
          .startOAuthDeviceFlow(clientId, [...scopes], host)
          .pipe(Effect.mapError(refusalOf("github", host))),
      poll: (clientId, deviceCode, host) =>
        github
          .pollOAuthToken(clientId, deviceCode, host)
          .pipe(Effect.mapError(refusalOf("github", host, deviceCode))),
    }),
    cliToken: (provider, host, environment) =>
      (provider === "github"
        ? detectCliCredentials(host)
        : Effect.map(detectCliCredentialsForHost(host), (read) =>
            read.kind === "token" ? read.token : undefined,
          )
      ).pipe(
        Effect.map((token) => Option.map(Option.fromUndefinedOr(token), Redacted.make)),
        Effect.orElseSucceed(() => Option.none<Redacted.Redacted<string>>()),
        Effect.provide(asProvider(environment)),
      ),
    glabMaySend: (target, host, environment) =>
      mayAutoSendGlabToken(target, host).pipe(Effect.provide(asProvider(environment))),
    cliHosts: (provider, environment) =>
      (provider === "github"
        ? detectGhConfigHosts()
        : Effect.map(detectConfigHosts(), (info) => info.hosts)
      ).pipe(
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
        Effect.provide(asProvider(environment)),
      ),
    runbooksGithubToken: false,
  }
  return makeGitProvider(services)
})

/** `runbooks test`'s `git` provider: tokens at face value, sent nowhere. */
export const faceValueGitCredentialProvider: Effect.Effect<InProcessProvider> = Effect.succeed(
  makeGitProvider({
    check: () =>
      Effect.succeed({ user: Option.none(), scopes: Option.none(), expiresAt: Option.none() }),
    deviceFlow: Option.none(),
    cliToken: () => Effect.succeed(Option.none()),
    glabMaySend: () => Effect.succeed(false),
    cliHosts: () => Effect.succeed([]),
    runbooksGithubToken: true,
  }),
)
