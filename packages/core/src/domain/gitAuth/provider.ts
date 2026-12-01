/**
 * The in-process `git` credential provider, GitAuth's: TypeScript in the
 * app, not a plugin, so the engine runs the same lifecycle for it as for
 * the clouds. It reads the request's vocabulary (`./request.ts`).
 *
 * - Levels: the provider, then the host, both chosen before signing in. A
 *   sign-in is made at the provider and host it is pinned to, so a login
 *   always meets its pins.
 * - Methods: GitHub's device flow (`oauth`), and a personal access token
 *   (`pat`). GitLab has no OAuth sign-in.
 * - Detection: the environment (with gh's and glab's own variables and
 *   host binding: an environment token goes to the one host its variables
 *   name, and a GitLab one only over https), the CLI's login (`cli`: gh or
 *   glab, read for one host at a time), and a block's values. Offered
 *   providers are tried in order within each source, and each host the
 *   source has a token for: a token its host refuses doesn't hide the
 *   next host's.
 * - A token is checked by `check` before it is held: over the network for
 *   the app, at face value for `runbooks test`, which sends it nowhere.
 *
 * It writes no file: the token lives in memory, and signOut drops it.
 */
import { Clock, Context, DateTime, Duration, Effect, Option, Redacted, Ref, Stream } from "effect"
import { CredentialError, type Requirement } from "@runbooks/blocks-core/contract"
import type {
  Constraints,
  CredentialProvider,
  CredentialValue,
  Detected,
  Identity,
  Method,
  ProviderConfig,
  ProviderInfo,
  ResolvedSource,
  SignInEvent,
  Target,
} from "../../credential/provider.ts"
import type { InProcessProvider } from "../../credential/inProcess.ts"
import type { DeviceFlowStart, OAuthPollResult } from "../../services/GitHubClient.ts"
import { DEFAULT_GITHUB_HOST, githubHostKind } from "../git/github-host.ts"
import { hostToBaseUrl, tryNormalizeGitLabHost } from "../git/gitlab-host.ts"
import {
  githubEnvBindings,
  githubEnvCredentialForHost,
  oauthUnavailableMessage,
  resolveOAuthClientId,
} from "../github/auth.ts"
import { GITLAB_TOKEN_ENV_VARS, mayAutoSendEnvToken, envTokenHost } from "../gitlab/auth.ts"
import {
  CLI_SOURCE,
  DEFAULT_HOSTS,
  DEFAULT_OAUTH_SCOPES,
  GIT_PROVIDER_OUTPUT,
  GIT_PROVIDERS,
  GITHUB_NAMES,
  GITLAB_NAMES,
  type GitProvider,
  isGitProvider,
  LEVELS,
  METHODS,
  normalizeHost,
  oauthClientIdFor,
  PROVIDER_LABELS,
  SETTINGS,
  TOKEN_FIELD,
} from "./request.ts"

/** What checking a token at a host learned of it. */
export interface TokenCheck {
  /** The account's login, or none for a token taken at face value. */
  readonly user: Option.Option<string>
  /** Its scopes, when the host says. */
  readonly scopes: Option.Option<ReadonlyArray<string>>
  readonly expiresAt: Option.Option<DateTime.Utc>
}

/** GitHub's device flow, against one host. */
export interface DeviceFlow {
  readonly start: (
    clientId: string,
    scopes: ReadonlyArray<string>,
    host: string,
  ) => Effect.Effect<DeviceFlowStart, CredentialError>
  readonly poll: (
    clientId: string,
    deviceCode: string,
    host: string,
  ) => Effect.Effect<OAuthPollResult, CredentialError>
}

/** What the provider reaches outside itself through. Each entry point gives its own. */
export interface GitAuthServices {
  /** Checks a token at `provider`'s `host`: over the network, or at face value. */
  readonly check: (
    provider: GitProvider,
    host: string,
    token: Redacted.Redacted<string>,
  ) => Effect.Effect<TokenCheck, CredentialError>
  /** The device flow, or none where nobody can enter a code (`runbooks test`). */
  readonly deviceFlow: Option.Option<DeviceFlow>
  /**
   * The CLI's token for one host (gh's for a GitHub host, glab's for a
   * GitLab one, bare), run with `environment`, the provider's, or none.
   */
  readonly cliToken: (
    provider: GitProvider,
    host: string,
    environment: Readonly<Record<string, string>>,
  ) => Effect.Effect<Option.Option<Redacted.Redacted<string>>>
  /**
   * Whether glab's token for `host` may go to `target`, an instance URL:
   * only to that host, and over plain http only where glab itself talks
   * http to it (`mayAutoSendGlabToken`, as today's app gates glab's token).
   * The target can come from a runbook, so `http://gitlab.com` never gets
   * glab's gitlab.com token in cleartext.
   */
  readonly glabMaySend: (
    target: string,
    host: string,
    environment: Readonly<Record<string, string>>,
  ) => Effect.Effect<boolean>
  /** The hosts the CLI is logged into, its config found by `environment`. */
  readonly cliHosts: (
    provider: GitProvider,
    environment: Readonly<Record<string, string>>,
  ) => Effect.Effect<ReadonlyArray<string>>
  /**
   * `runbooks test`'s rule: RUNBOOKS_GITHUB_TOKEN comes first for
   * github.com when an environment source has no prefix, as today's test
   * runner reads it. The app reads no such variable.
   */
  readonly runbooksGithubToken: boolean
}

/** A login the provider holds. */
interface Login {
  readonly provider: GitProvider
  readonly host: string
  readonly token: Redacted.Redacted<string>
  /** The account's login, when the check named one. */
  readonly user: Option.Option<string>
  readonly identity: Identity
}

/** A token found in a source, before it is checked. */
interface Candidate {
  readonly provider: GitProvider
  readonly host: string
  readonly token: Redacted.Redacted<string>
  /** The identity's method: the source's, or the sign-in's. */
  readonly method: string
  /**
   * Who the identity is when the host names nobody, as at face value:
   * where the token came from, such as "the token in GITHUB_TOKEN".
   */
  readonly unnamed: string
}

/**
 * The least time between two polls of the device flow, in seconds, whatever
 * the host asks: GitHub's own (RFC 8628's default), 5, as today's app floors
 * it. A host that answered 0 was polled hundreds of thousands of times a
 * second. Only a test over a stand-in that answers at once lowers it, so
 * that it runs on the wall clock without waiting.
 */
export const MinPollSeconds = Context.Reference<number>("runbooks/gitAuth/MinPollSeconds", {
  defaultValue: () => 5,
})

/**
 * The longest a sign-in waits for its code to be entered, whatever expiry
 * the host gives: GitHub's own, 15 minutes. The host sets it, so it is
 * capped as the pace is floored.
 */
const MAX_CODE_SECONDS = 900

/**
 * A host's number of seconds when it is a finite one, else `otherwise`.
 * GitHub's client parses them, but the provider bounds its loop whatever
 * a DeviceFlow gives: NaN would make every wait 0, and every deadline
 * never.
 */
const finiteOr = (seconds: number | undefined, otherwise: number): number =>
  seconds !== undefined && Number.isFinite(seconds) ? seconds : otherwise

/** The variable RUNBOOKS_GITHUB_TOKEN `runbooks test` reads first, for github.com. */
const RUNBOOKS_GITHUB_TOKEN = "RUNBOOKS_GITHUB_TOKEN"

const refuse = (kind: CredentialError["kind"], message: string) =>
  new CredentialError({ kind, message })

const invalid = (message: string) => refuse("invalidParams", message)

/** Text with something in it, else undefined: a blank variable counts as unset, as gh and glab read it. */
const given = (text: string | undefined): string | undefined =>
  text === undefined || text.trim() === "" ? undefined : text

/** The host as a person reads it: a GitLab instance URL without https. */
const shownHost = (host: string) => host.replace(/^https:\/\//, "")

const providerTarget = (provider: GitProvider): Target => ({
  id: provider,
  name: PROVIDER_LABELS[provider],
})

const hostTarget = (host: string): Target => ({ id: host, name: shownHost(host) })

/**
 * The provider as `config` asks for it: the offered providers, the scopes
 * the device flow asks for, and the OAuth app each host signs in with.
 */
export const makeGitProvider =
  (services: GitAuthServices): InProcessProvider =>
  (config: ProviderConfig) =>
    Effect.gen(function* () {
      const settings = config.settings
      const environment: Readonly<Record<string, string>> = Object.fromEntries(
        [...config.environment].map(([name, value]) => [name, Redacted.value(value)]),
      )
      const offered: ReadonlyArray<GitProvider> = (() => {
        const named = (settings[SETTINGS.providers] ?? "")
          .split(",")
          .map((name) => name.trim())
          .filter(isGitProvider)
        return named.length === 0 ? GIT_PROVIDERS : [...new Set(named)]
      })()
      const scopes = (settings[SETTINGS.oauthScopes] ?? "").split(/\s+/).filter((s) => s !== "")
      const pinnedHost = settings[SETTINGS.host]
      const login = yield* Ref.make(Option.none<Login>())

      /** Why OAuth can't sign in at `host`, or undefined when it can. */
      const oauthRefusal = (host: string): string | undefined => {
        if (Option.isNone(services.deviceFlow))
          return "tokens are taken at face value here, with no browser. Use a personal access token."
        return resolveOAuthClientId(host, oauthClientIdFor(settings, host)) === undefined
          ? oauthUnavailableMessage(host)
          : undefined
      }

      /**
       * Why Sign in with GitHub can't start before any host is chosen, or
       * undefined while it may: never without a device flow, and at a pinned
       * host only with an OAuth app there.
       */
      const oauthUnavailable = (): string | undefined => {
        if (Option.isNone(services.deviceFlow)) return oauthRefusal(DEFAULT_GITHUB_HOST)
        const host = offered.length === 1 ? pinnedHost : undefined
        return host === undefined ? undefined : oauthRefusal(host)
      }
      const oauthWhy = oauthUnavailable()

      const methods: ReadonlyArray<Method> = [
        ...(offered.includes("github")
          ? [
              {
                name: METHODS.oauth,
                label: "Sign in with GitHub",
                fields: [],
                ...(oauthWhy === undefined
                  ? {}
                  : { unavailable: refuse("notConfigured", oauthWhy) }),
              } satisfies Method,
            ]
          : []),
        {
          name: METHODS.pat,
          label: "Personal Access Token",
          fields: [
            { name: TOKEN_FIELD, label: "Personal Access Token", required: true, secret: true },
          ],
        },
      ]

      const info: ProviderInfo = {
        methods,
        levels: [
          { name: LEVELS.provider, label: "Provider", chosen: "beforeSignIn" },
          { name: LEVELS.host, label: "Host", chosen: "beforeSignIn" },
        ],
        sources: [CLI_SOURCE],
        requirements: [],
        names: [...GITHUB_NAMES, ...GITLAB_NAMES, GIT_PROVIDER_OUTPUT],
      }

      /** The provider and host the pins name, each checked; a host pin names its provider's host. */
      const pinned = (constraints: Constraints) =>
        Effect.gen(function* () {
          const unknown = Object.keys(constraints.pins).filter(
            (level) => level !== LEVELS.provider && level !== LEVELS.host,
          )
          if (unknown.length > 0)
            return yield* invalid(
              `GitAuth has no level ${unknown.join(", ")}: it has provider and host.`,
            )
          if (constraints.requirements.length > 0)
            return yield* invalid(
              `GitAuth checks no requirement: ${constraints.requirements.map((r: Requirement) => r.kind).join(", ")}.`,
            )
          const provider = constraints.pins[LEVELS.provider]
          if (provider !== undefined && !(isGitProvider(provider) && offered.includes(provider)))
            return yield* invalid(`The block offers no provider ${provider}.`)
          const rawHost = constraints.pins[LEVELS.host]
          if (rawHost === undefined) return { provider, host: undefined }
          const owner = provider ?? (offered.length === 1 ? offered[0] : undefined)
          if (owner === undefined)
            return yield* invalid(
              "A host pin needs the provider pinned too: a host is one provider's.",
            )
          const host = normalizeHost(owner, rawHost)
          if (host === undefined)
            return yield* invalid(`The host pin is not a ${PROVIDER_LABELS[owner]} host.`)
          return { provider: owner, host }
        })

      /** The identity a checked candidate has. */
      const identityOf = (candidate: Candidate, check: TokenCheck): Identity => {
        const asked =
          candidate.provider === "github" && scopes.length === 0 ? DEFAULT_OAUTH_SCOPES : scopes
        const missing = Option.match(check.scopes, {
          onNone: () => [] as ReadonlyArray<string>,
          onSome: (has) => asked.filter((scope) => !has.includes(scope)),
        })
        return {
          principal: Option.getOrElse(check.user, () => candidate.unnamed),
          kind: "user",
          method: candidate.method,
          targets: {
            [LEVELS.provider]: providerTarget(candidate.provider),
            [LEVELS.host]: hostTarget(candidate.host),
          },
          ...Option.match(check.expiresAt, {
            onNone: () => ({}),
            onSome: (expiresAt) => ({ expiresAt }),
          }),
          ...(missing.length === 0
            ? {}
            : {
                warnings: [
                  {
                    message: `The token lacks ${missing.length === 1 ? "the scope" : "scopes"} the runbook asks for: ${missing.join(", ")}.`,
                  },
                ],
              }),
        }
      }

      /** Checks a candidate and holds it: refused when its host refuses it or it has expired. */
      const take = (candidate: Candidate) =>
        Effect.gen(function* () {
          const check = yield* services.check(candidate.provider, candidate.host, candidate.token)
          const now = yield* DateTime.now
          if (Option.exists(check.expiresAt, (at) => DateTime.isLessThanOrEqualTo(at, now)))
            return yield* refuse(
              "expired",
              `The ${PROVIDER_LABELS[candidate.provider]} token has expired: make a new one.`,
            )
          const identity = identityOf(candidate, check)
          yield* Ref.set(
            login,
            Option.some({
              provider: candidate.provider,
              host: candidate.host,
              token: candidate.token,
              user: check.user,
              identity,
            }),
          )
          return identity
        })

      /** The environment's tokens for `provider`, under `prefix`, each at the host its variables bind it to: GitHub's for github.com, then an enterprise server; GitLab's for one instance. */
      const fromEnv = (
        provider: GitProvider,
        prefix: string,
        host: string | undefined,
      ): ReadonlyArray<Candidate> => {
        if (provider === "github") {
          if (
            services.runbooksGithubToken &&
            prefix === "" &&
            (host ?? DEFAULT_GITHUB_HOST) === DEFAULT_GITHUB_HOST
          ) {
            const token = given(environment[RUNBOOKS_GITHUB_TOKEN])
            if (token !== undefined)
              return [
                {
                  provider,
                  host: DEFAULT_GITHUB_HOST,
                  token: Redacted.make(token),
                  method: "env",
                  unnamed: `the token in ${RUNBOOKS_GITHUB_TOKEN}`,
                },
              ]
          }
          const bindings = githubEnvBindings(environment, prefix)
          const hosts =
            host === undefined
              ? [bindings.standard, bindings.enterprise].flatMap((each) => each ?? [])
              : [host]
          return hosts.flatMap((each) => {
            const found = githubEnvCredentialForHost(each, environment, prefix)
            return found === undefined
              ? []
              : [
                  {
                    provider,
                    host: each,
                    token: Redacted.make(found.token),
                    method: "env",
                    unnamed: `the token in ${found.envVar}`,
                  },
                ]
          })
        }
        const names =
          prefix === ""
            ? GITLAB_TOKEN_ENV_VARS
            : GITLAB_TOKEN_ENV_VARS.filter((name) => name !== "OAUTH_TOKEN").map(
                (name) => `${prefix}${name}`,
              )
        const name = names.find((each) => given(environment[each]) !== undefined)
        const bound = envTokenHost(environment, prefix)
        if (name === undefined || bound === undefined) return []
        const target = host ?? hostToBaseUrl(bound)
        if (!mayAutoSendEnvToken(target, environment, prefix)) return []
        return [
          {
            provider,
            host: target,
            token: Redacted.make(environment[name] ?? ""),
            method: "env",
            unnamed: `the token in ${name}`,
          },
        ]
      }

      /** The hosts the CLI is asked for `provider`'s token at: the pinned host, else the default host, then each host it is logged into. */
      const cliHostsAt = (provider: GitProvider, host: string | undefined) =>
        Effect.gen(function* () {
          if (host !== undefined) return [host]
          const hosts = [
            DEFAULT_HOSTS[provider],
            ...(yield* services.cliHosts(provider, environment)),
          ].flatMap((each) => normalizeHost(provider, each) ?? [])
          return [...new Set(hosts)]
        })

      /** The CLI's token for `provider` at `host`: gh's, or glab's for the bare host, when glab's token may go to `host`. */
      const fromCli = (provider: GitProvider, host: string) =>
        Effect.gen(function* () {
          const cliHost = provider === "github" ? host : tryNormalizeGitLabHost(host)
          if (cliHost === undefined) return Option.none<Candidate>()
          if (provider === "gitlab" && !(yield* services.glabMaySend(host, cliHost, environment)))
            return Option.none<Candidate>()
          const token = yield* services.cliToken(provider, cliHost, environment)
          return Option.map(token, (value): Candidate => ({
            provider,
            host,
            token: value,
            method: CLI_SOURCE,
            unnamed: `${provider === "github" ? "gh" : "glab"}'s token`,
          }))
        })

      /** A block's values: GitHub's token and host, or GitLab's; refused at a host the pin doesn't name. */
      const fromValues = (
        provider: GitProvider,
        values: { readonly [name: string]: { readonly value: Redacted.Redacted<string> } },
        from: string,
        host: string | undefined,
      ): Option.Option<Candidate> => {
        const [tokenNames, hostName] =
          provider === "github"
            ? [["GITHUB_TOKEN", "GH_TOKEN"], "GITHUB_HOST"]
            : [["GITLAB_TOKEN"], "GITLAB_HOST"]
        const token = tokenNames
          .map((name) => values[name]?.value)
          .find((value) => value !== undefined && given(Redacted.value(value)) !== undefined)
        if (token === undefined) return Option.none()
        const named = values[hostName]
        const valuesHost =
          named === undefined ? undefined : normalizeHost(provider, Redacted.value(named.value))
        const target = host ?? valuesHost ?? DEFAULT_HOSTS[provider]
        if (host !== undefined && valuesHost !== undefined && valuesHost !== host)
          return Option.none()
        return Option.some({
          provider,
          host: target,
          token,
          method: "outputs",
          unnamed: `the token in ${from}'s outputs`,
        })
      }

      const detect = (sources: ReadonlyArray<ResolvedSource>, constraints: Constraints) =>
        Effect.gen(function* () {
          const pins = yield* pinned(constraints)
          const providers = pins.provider === undefined ? offered : [pins.provider]
          let refused: CredentialError | undefined
          for (const source of sources) {
            if (source.kind === "named" && source.name !== CLI_SOURCE)
              return yield* invalid(`GitAuth names no source ${source.name}: it has cli.`)
            for (const provider of providers) {
              const host = pins.provider === provider ? pins.host : undefined
              // One read per host the source may hold a token for, each run only
              // when the hosts before it gave none their host takes.
              const lookups: ReadonlyArray<Effect.Effect<Option.Option<Candidate>>> =
                source.kind === "env"
                  ? fromEnv(
                      provider,
                      Option.getOrElse(source.prefix, () => ""),
                      host,
                    ).map((each) => Effect.succeedSome(each))
                  : source.kind === "named"
                    ? (yield* cliHostsAt(provider, host)).map((each) => fromCli(provider, each))
                    : [Effect.succeed(fromValues(provider, source.values, source.from, host))]
              for (const lookup of lookups) {
                const found = yield* lookup
                if (Option.isNone(found)) continue
                const taken = yield* Effect.result(take(found.value))
                if (taken._tag === "Success")
                  return Option.some<Detected>({
                    identity: taken.success,
                    source:
                      source.kind === "env"
                        ? "env"
                        : source.kind === "named"
                          ? source.name
                          : source.from,
                  })
                refused ??= taken.failure
              }
            }
          }
          if (refused !== undefined) return yield* refused
          return Option.none<Detected>()
        })

      /** The provider and host a sign-in is made at: the pinned ones, else the first offered at its default host. */
      const signInAt = (constraints: Constraints) =>
        Effect.map(pinned(constraints), (pins) => {
          const provider = pins.provider ?? offered[0] ?? "github"
          return { provider, host: pins.host ?? DEFAULT_HOSTS[provider] }
        })

      /** Polls until the person enters the code, declines it, or it expires. */
      const awaitGrant = (
        flow: DeviceFlow,
        clientId: string,
        started: DeviceFlowStart,
        host: string,
      ): Effect.Effect<Redacted.Redacted<string>, CredentialError> => {
        const poll = (
          seconds: number,
          deadline: number,
        ): Effect.Effect<Redacted.Redacted<string>, CredentialError> =>
          Effect.gen(function* () {
            // Never past the deadline, however long the host asks to wait.
            const left = deadline - (yield* Clock.currentTimeMillis)
            yield* Effect.sleep(Duration.millis(Math.max(0, Math.min(seconds * 1000, left))))
            if ((yield* Clock.currentTimeMillis) >= deadline)
              return yield* refuse(
                "timedOut",
                "The code expired before it was entered: sign in again.",
              )
            const answer = yield* flow.poll(clientId, started.deviceCode, host)
            switch (answer._tag) {
              case "Pending":
                return yield* poll(seconds, deadline)
              case "SlowDown":
                // RFC 8628 §3.5: 5 seconds slower, or the host's new interval if that is longer.
                return yield* poll(Math.max(seconds + 5, finiteOr(answer.interval, 0)), deadline)
              case "Granted":
                return answer.token
              case "Denied":
                return yield* refuse("accessDenied", "The sign-in was declined on GitHub.")
              case "Expired":
                return yield* refuse(
                  "timedOut",
                  "The code expired before it was entered: sign in again.",
                )
            }
          })
        return Effect.gen(function* () {
          const floor = yield* MinPollSeconds
          const now = yield* Clock.currentTimeMillis
          return yield* poll(
            Math.max(finiteOr(started.interval, floor), floor),
            now + Math.min(finiteOr(started.expiresIn, MAX_CODE_SECONDS), MAX_CODE_SECONDS) * 1000,
          )
        })
      }

      const signIn = (
        method: string,
        fields: { readonly [name: string]: Redacted.Redacted<string> },
        constraints: Constraints,
      ): Stream.Stream<SignInEvent, CredentialError> =>
        Stream.unwrap(
          Effect.gen(function* (): Effect.fn.Return<
            Stream.Stream<SignInEvent, CredentialError>,
            CredentialError
          > {
            const known = methods.find((each) => each.name === method)
            if (known === undefined)
              return yield* invalid(
                `GitAuth has no sign-in method ${method}: it has ${methods.map((each) => each.name).join(", ")}.`,
              )
            const extra = Object.keys(fields).filter(
              (name) => !known.fields.some((field) => field.name === name),
            )
            if (extra.length > 0)
              return yield* invalid(`The ${known.label} sign-in has no field ${extra.join(", ")}.`)
            const { provider, host } = yield* signInAt(constraints)
            if (method === METHODS.pat) {
              const token = fields[TOKEN_FIELD]
              if (token === undefined || Redacted.value(token).trim() === "")
                return yield* invalid("Enter a personal access token.")
              const identity = yield* take({
                provider,
                host,
                token: Redacted.make(Redacted.value(token).trim()),
                method,
                unnamed: "the token typed in",
              })
              return Stream.make({
                _tag: "SignedIn",
                identity,
              } satisfies SignInEvent as SignInEvent)
            }
            if (provider !== "github")
              return yield* invalid(
                "GitLab has no Sign in with GitHub: use a personal access token.",
              )
            const why = oauthRefusal(host)
            if (why !== undefined || Option.isNone(services.deviceFlow))
              return yield* invalid(why ?? oauthUnavailableMessage(host))
            const flow = services.deviceFlow.value
            const clientId = resolveOAuthClientId(host, oauthClientIdFor(settings, host)) ?? ""
            const asked = scopes.length === 0 ? DEFAULT_OAUTH_SCOPES : scopes
            const started = yield* flow.start(clientId, asked, host)
            return Stream.concat(
              Stream.make<ReadonlyArray<SignInEvent>>(
                {
                  _tag: "OpenUrl",
                  url: started.verificationUri,
                  code: Option.some(started.userCode),
                },
                { _tag: "Waiting" },
              ),
              Stream.fromEffect(
                Effect.gen(function* () {
                  const token = yield* awaitGrant(flow, clientId, started, host)
                  const identity = yield* take({
                    provider,
                    host,
                    token,
                    method,
                    unnamed: "the token GitHub gave",
                  })
                  return { _tag: "SignedIn", identity } satisfies SignInEvent
                }),
              ),
            )
          }),
        )

      const held = Effect.flatMap(Ref.get(login), (current) =>
        Option.match(current, {
          onNone: () => Effect.fail(refuse("notSignedIn", "Sign in first.")),
          onSome: Effect.succeed,
        }),
      )

      const targets = (level: string, parent: Option.Option<string>) =>
        Effect.gen(function* () {
          if (level === LEVELS.provider) return offered.map(providerTarget)
          if (level !== LEVELS.host)
            return yield* invalid(`GitAuth has no level ${level}: it has provider and host.`)
          const provider = Option.getOrUndefined(parent)
          if (provider === undefined || !isGitProvider(provider) || !offered.includes(provider))
            return yield* invalid("A host is listed under its provider: name GitHub or GitLab.")
          if (pinnedHost !== undefined && offered.length === 1) return [hostTarget(pinnedHost)]
          const bindings = githubEnvBindings(environment)
          const gitlabHost = envTokenHost(environment)
          const fromEnvironment =
            provider === "github"
              ? [bindings.standard, bindings.enterprise]
              : [gitlabHost === undefined ? undefined : hostToBaseUrl(gitlabHost)]
          const known = [
            DEFAULT_HOSTS[provider],
            ...fromEnvironment.flatMap((each) => each ?? []),
            ...(yield* services.cliHosts(provider, environment)),
          ].flatMap((each) => normalizeHost(provider, each) ?? [])
          return [...new Set(known)].map(hostTarget)
        })

      const select = (chosen: { readonly [level: string]: string | null }) =>
        Effect.gen(function* () {
          const current = yield* held
          for (const [level, id] of Object.entries(chosen)) {
            const target = current.identity.targets[level]
            if (target === undefined)
              return yield* invalid(`GitAuth has no level ${level}: it has provider and host.`)
            if (target?.id !== id)
              return yield* refuse(
                "pinMismatch",
                `The login is for ${current.identity.targets[LEVELS.provider]?.name ?? ""} at ${shownHost(current.host)}.`,
              )
          }
          return current.identity
        })

      const env = Effect.gen(function* () {
        const current = yield* held
        const now = yield* DateTime.now
        const expiresAt = Option.fromUndefinedOr(current.identity.expiresAt)
        if (Option.exists(expiresAt, (at) => DateTime.isLessThanOrEqualTo(at, now)))
          return yield* refuse(
            "expired",
            `The ${PROVIDER_LABELS[current.provider]} token has expired.`,
          )
        const value = (
          name: string,
          text: string | Redacted.Redacted<string>,
          sensitive: boolean,
          to: CredentialValue["to"],
        ): CredentialValue => ({
          name,
          value: typeof text === "string" ? Redacted.make(text) : text,
          sensitive,
          to,
          file: false,
        })
        const user = (name: string) =>
          Option.match(current.user, {
            onNone: () => [],
            onSome: (account) => [value(name, account, false, ["env", "output"])],
          })
        const values: Array<CredentialValue> =
          current.provider === "github"
            ? [
                value("GITHUB_TOKEN", current.token, true, ["env"]),
                ...user("GITHUB_USER"),
                value("GITHUB_HOST", current.host, false, ["env", "output"]),
                value("GH_HOST", current.host, false, ["env"]),
                ...(githubHostKind(current.host) === "ghes"
                  ? [value("GH_ENTERPRISE_TOKEN", current.token, true, ["env"])]
                  : []),
              ]
            : [
                value("GITLAB_TOKEN", current.token, true, ["env"]),
                ...user("GITLAB_USER"),
                value(
                  "GITLAB_HOST",
                  current.host.startsWith("https://")
                    ? (tryNormalizeGitLabHost(current.host) ?? current.host)
                    : current.host,
                  false,
                  ["env", "output"],
                ),
              ]
        return {
          values: [...values, value(GIT_PROVIDER_OUTPUT, current.provider, false, ["output"])],
          expiresAt,
        }
      })

      return {
        describe: Effect.succeed(info),
        detect,
        signIn,
        targets,
        select,
        env,
        signOut: Ref.set(login, Option.none()),
      } satisfies CredentialProvider
    })
