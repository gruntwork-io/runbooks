/**
 * The `git` provider's two forms (`InProcessForms`), which the entry points
 * serve in process (`@runbooks/blocks/inProcess`):
 *
 * - `gitCredentialProvider`, live, for the app and `runbooks mcp`: it
 *   checks a token against its host's API (GitHubClient, GitLabClient),
 *   signs in with GitHub's device flow, and reads gh's and glab's logins.
 * - `faceValueGitCredentialProvider`, for `runbooks test`, and for the app
 *   and `runbooks mcp` from source with the fake providers on: it takes a
 *   token from the environment or a block's values at face value and sends
 *   it nowhere, as today's test runner does and as the fakes stand in for
 *   every other provider. It reads no CLI and opens no browser.
 */
import { DateTime, Effect, Layer, Option, Redacted } from "effect"
import { CredentialError } from "@runbooks/blocks-core/contract"
import type { InProcessProvider } from "../../credential/inProcess.ts"
import { Environment } from "../../services/Environment.ts"
import { FileSystem } from "../../services/FileSystem.ts"
import type { ForgeApiError, ForgeClientShape } from "../../services/ForgeClient.ts"
import { GitHubClient } from "../../services/GitHubClient.ts"
import { GitLabClient } from "../../services/GitLabClient.ts"
import { ProcessSpawner } from "../../services/ProcessSpawner.ts"
import { SystemTrust, type SystemTrustShape } from "../../services/SystemTrust.ts"
import { detectCliCredentials, detectGhConfigHosts } from "../github/auth.ts"
import {
  detectCliCredentialsForHost,
  detectConfigHosts,
  mayAutoSendGlabToken,
} from "../gitlab/auth.ts"
import {
  certificateFailureText,
  quoted,
  rateLimitText,
  withTrustReread,
} from "../vcs/forge-failure.ts"
import {
  type CliHosts,
  type GitAuthServices,
  makeGitProvider,
  type TokenCheck,
} from "./provider.ts"
import { cutHost, type GitProvider, PROVIDER_LABELS } from "./request.ts"

/** The block's steps that try again, after a failure it can't fix itself. */
const RETRY = "Check again or sign in again"

/**
 * What a host's refusal means for the block: a kind it branches on, and
 * words for the person, quoting the error only as `quoted` lets it.
 * `secret` is what the call sent the host: the token checked, or the
 * device code polled with. A rate limit is `network`, as a host that
 * didn't answer is, with words that say to wait (`rateLimitText`): the
 * host refused the request for now, not the token.
 */
const refusalOf =
  (provider: GitProvider, host: string, trust: Option.Option<SystemTrustShape>, secret?: string) =>
  (error: ForgeApiError): CredentialError => {
    const at = `${PROVIDER_LABELS[provider]} at ${cutHost(host)}`
    const certificate = certificateFailureText(error, at, RETRY, trust, secret)
    if (certificate !== undefined)
      return new CredentialError({ kind: "tlsError", message: certificate })
    const limited = rateLimitText(error, at, RETRY, { secret })
    if (limited !== undefined) return new CredentialError({ kind: "network", message: limited })
    const said = quoted(error.message, secret)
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
 * provider's environment, never the app's own. A call to the host that
 * fails on a certificate no authority Runbooks trusts signed is tried once
 * more after the system's trust store is read again, where the entry point
 * gives `SystemTrust` (`withTrustReread`).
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
  const trust = yield* Effect.serviceOption(SystemTrust)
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
      return withTrustReread(trust, forge.validateToken(Redacted.value(token), host)).pipe(
        Effect.map(checked),
        Effect.mapError(refusalOf(provider, host, trust, Redacted.value(token))),
      )
    },
    deviceFlow: Option.some({
      start: (clientId, scopes, host) =>
        withTrustReread(trust, github.startOAuthDeviceFlow(clientId, [...scopes], host)).pipe(
          Effect.mapError(refusalOf("github", host, trust)),
        ),
      poll: (clientId, deviceCode, host) =>
        withTrustReread(trust, github.pollOAuthToken(clientId, deviceCode, host)).pipe(
          Effect.mapError(refusalOf("github", host, trust, deviceCode)),
        ),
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
        ? Effect.map(detectGhConfigHosts(), (hosts): CliHosts => ({
            hosts,
            defaultHost: Option.none(),
          }))
        : Effect.map(detectConfigHosts(), (info): CliHosts => ({
            hosts: info.hosts,
            defaultHost: Option.some(info.defaultHost),
          }))
      ).pipe(
        Effect.orElseSucceed((): CliHosts => ({ hosts: [], defaultHost: Option.none() })),
        Effect.provide(asProvider(environment)),
      ),
    runbooksGithubToken: false,
  }
  return makeGitProvider(services)
})

/** The face-value `git` provider: tokens at face value, sent nowhere. */
export const faceValueGitCredentialProvider: Effect.Effect<InProcessProvider> = Effect.succeed(
  makeGitProvider({
    check: () =>
      Effect.succeed({ user: Option.none(), scopes: Option.none(), expiresAt: Option.none() }),
    deviceFlow: Option.none(),
    cliToken: () => Effect.succeed(Option.none()),
    glabMaySend: () => Effect.succeed(false),
    cliHosts: () => Effect.succeed({ hosts: [], defaultHost: Option.none() }),
    runbooksGithubToken: true,
  }),
)
