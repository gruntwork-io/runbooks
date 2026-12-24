import { Cause, DateTime, Effect, Layer, Option, Redacted } from "effect"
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
  readGlabTokenForHost,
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
import { GIT_PROVIDER_FACTS, type GitProvider } from "../git/providers.ts"
import { cutHost } from "./request.ts"

const RETRY = "Check again or sign in again"

const refusalOf =
  (provider: GitProvider, host: string, trust: Option.Option<SystemTrustShape>, secret?: string) =>
  (error: ForgeApiError): CredentialError => {
    const at = `${GIT_PROVIDER_FACTS[provider].name} at ${cutHost(host)}`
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

const expiryOf = (iso: string | undefined): Option.Option<DateTime.Utc> =>
  iso === undefined ? Option.none() : DateTime.make(iso)

const checked = (validation: {
  readonly user: { readonly login: string }
  readonly scopes?: ReadonlyArray<string> | undefined
  readonly expiresAt?: string | undefined
}): TokenCheck => ({
  user: Option.some(validation.user.login),
  scopes: Option.fromUndefinedOr(validation.scopes),
  expiresAt: expiryOf(validation.expiresAt),
})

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
        : readGlabTokenForHost(host).pipe(
            Effect.flatMap((read) =>
              read.kind === "oauth-stale"
                ? detectCliCredentialsForHost(host)
                : Effect.succeed(read),
            ),
            Effect.flatMap((read) =>
              read.kind === "unanswered"
                ? Effect.fail(new Cause.TimeoutError())
                : Effect.succeed(read.kind === "token" ? read.token : undefined),
            ),
          )
      ).pipe(
        Effect.map((token) => Option.map(Option.fromUndefinedOr(token), Redacted.make)),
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
