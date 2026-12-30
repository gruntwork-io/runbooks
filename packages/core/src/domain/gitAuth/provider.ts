import type { EnvPrefix } from "@runbooks/blocks-core/given"
import {
  type Cause,
  Clock,
  Context,
  DateTime,
  Duration,
  Effect,
  Option,
  Redacted,
  Ref,
  Stream,
} from "effect"
import {
  CredentialError,
  MAX_CHECKED_TARGETS,
  type Requirement,
} from "@runbooks/blocks-core/contract"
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
import { CREDENTIAL_LIMITS } from "../../credential/plugin.ts"
import { withFullStop } from "../../cut-text.ts"
import {
  DEVICE_CODE_SECONDS,
  type DeviceFlowStart,
  type OAuthPollResult,
} from "../../services/GitHubClient.ts"
import {
  configuredGhHost,
  DEFAULT_GITHUB_HOST,
  githubEnvBindings,
  githubHostKind,
} from "../git/github-host.ts"
import {
  configuredEnvHost,
  envTokenHost,
  GITLAB_TOKEN_ENV_VARS,
  PREFIXED_GITLAB_TOKEN_ENV_VARS,
  hostToBaseUrl,
  tryNormalizeGitLabHost,
} from "../git/gitlab-host.ts"
import {
  githubEnvCredentialForHost,
  oauthUnavailableMessage,
  resolveOAuthClientId,
} from "../github/auth.ts"
import {
  GIT_PROVIDER_FACTS,
  GIT_PROVIDERS,
  type GitProvider,
  isGitProvider,
} from "../git/providers.ts"
import { mayAutoSendEnvToken } from "../gitlab/auth.ts"
import { redactSecrets } from "../vcs/redact.ts"
import {
  CLI_SOURCE,
  cutHost,
  DEFAULT_OAUTH_SCOPES,
  GIT_PROVIDER_OUTPUT,
  GITHUB_NAMES,
  GITLAB_NAMES,
  LEVELS,
  METHODS,
  normalizeHost,
  NOT_A_HOST,
  oauthClientIdFor,
  SETTINGS,
  TOKEN_FIELD,
  typedHost,
} from "./request.ts"

export interface TokenCheck {
  readonly user: Option.Option<string>
  readonly scopes: Option.Option<ReadonlyArray<string>>
  readonly expiresAt: Option.Option<DateTime.Utc>
}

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

export interface CliHosts {
  readonly hosts: ReadonlyArray<string>
  readonly defaultHost: Option.Option<string>
}

export interface GitAuthServices {
  readonly check: (
    provider: GitProvider,
    host: string,
    token: Redacted.Redacted<string>,
  ) => Effect.Effect<TokenCheck, CredentialError>
  readonly deviceFlow: Option.Option<DeviceFlow>
  readonly cliToken: (
    provider: GitProvider,
    host: string,
    environment: Readonly<Record<string, string>>,
  ) => Effect.Effect<Option.Option<Redacted.Redacted<string>>, Cause.TimeoutError>
  readonly glabMaySend: (
    target: string,
    host: string,
    environment: Readonly<Record<string, string>>,
  ) => Effect.Effect<boolean>
  readonly cliHosts: (
    provider: GitProvider,
    environment: Readonly<Record<string, string>>,
  ) => Effect.Effect<CliHosts>
  readonly runbooksGithubToken: boolean
}

interface Login {
  readonly provider: GitProvider
  readonly host: string
  readonly token: Redacted.Redacted<string>
  readonly user: Option.Option<string>
  readonly identity: Identity
}

interface Candidate {
  readonly provider: GitProvider
  readonly host: string
  readonly token: Redacted.Redacted<string>
  readonly method: string
  readonly unnamed: string
}

/** At least RFC 8628's default interval, 5 seconds, whatever the host asks. */
export const MinPollSeconds = Context.Reference<number>("runbooks/gitAuth/MinPollSeconds", {
  defaultValue: () => 5,
})

const finiteOr = (seconds: number | undefined, otherwise: number): number =>
  seconds !== undefined && Number.isFinite(seconds) ? seconds : otherwise

export const MAX_HOSTS_PER_SOURCE = 5

interface Lookup {
  readonly source: ResolvedSource
  readonly provider: GitProvider
  readonly host: string
  readonly read: Effect.Effect<Option.Option<Candidate>, Cause.TimeoutError>
  readonly pastLimit: boolean
}

interface Refusal {
  readonly host: string
  readonly error: CredentialError
}

type Limit = NonNullable<CredentialError["checked"]>["unchecked"][number]["limit"]

interface Unchecked {
  readonly host: string
  readonly limit: Limit
}

const uncheckedOf = (lookups: ReadonlyArray<Lookup>, next: number): ReadonlyArray<Unchecked> =>
  lookups.flatMap((lookup, index): ReadonlyArray<Unchecked> => {
    if (lookup.pastLimit) return [{ host: lookup.host, limit: "count" }]
    return index >= next ? [{ host: lookup.host, limit: "time" }] : []
  })

const listed = (hosts: ReadonlyArray<string>, more: number): string => {
  const names = hosts.map(cutHost).join(", ")
  if (more <= 0) return names
  return names === "" ? `${more} host${more === 1 ? "" : "s"}` : `${names}, and ${more} more`
}

const notDetected = (
  refused: ReadonlyArray<Refusal>,
  unanswered: ReadonlyArray<Lookup>,
  unchecked: ReadonlyArray<Unchecked>,
  timedOut: boolean,
): CredentialError => {
  const refusedNamed = refused.slice(0, MAX_CHECKED_TARGETS)
  const uncheckedNamed = unchecked.slice(0, MAX_CHECKED_TARGETS)
  const left = (limit: Limit) => {
    const all = unchecked.filter((each) => each.limit === limit).length
    const named = uncheckedNamed.flatMap((each) => (each.limit === limit ? [each.host] : []))
    return all === 0 ? undefined : listed(named, all - named.length)
  }
  const [time, count] = [left("time"), left("count")]
  const minutes = Math.round(CREDENTIAL_LIMITS.detect / 60_000)
  const [first, ...others] = refusedNamed
  const failed = refused.length - 1
  const s = failed === 1 ? "" : "s"
  const said = [
    ...(first === undefined ? [] : [first.error.message]),
    ...(failed <= 0
      ? []
      : [
          `The token${s} for ${failed} more host${s} failed too: ${listed(
            others.map(({ host }) => host),
            refused.length - refusedNamed.length,
          )}.`,
        ]),
    ...GIT_PROVIDERS.flatMap((provider) => {
      const hosts = unanswered.flatMap((each) => (each.provider === provider ? [each.host] : []))
      return hosts.length === 0
        ? []
        : [
            `${GIT_PROVIDER_FACTS[provider].cli} did not answer when asked for its login at ${listed(hosts, 0)}.`,
          ]
    }),
    ...(timedOut
      ? [
          `Detection stopped at its ${minutes}-minute limit${time === undefined ? "." : `, leaving ${time} unchecked.`}`,
        ]
      : []),
    ...(count === undefined
      ? []
      : [
          `It checks at most ${MAX_HOSTS_PER_SOURCE} hosts for a provider in a source, counting the default host, so it didn't check ${count}.`,
        ]),
    ...(timedOut || count !== undefined
      ? ["To use a host it didn't check, pin the block to it with host or instanceUrl."]
      : []),
  ]
  const more = (all: number) => all - MAX_CHECKED_TARGETS
  const notChecked = [
    ...unanswered.map(({ host }): Unchecked => ({ host, limit: "time" })),
    ...unchecked,
  ]
  return new CredentialError({
    kind: timedOut
      ? "timedOut"
      : (refused[0]?.error.kind ?? (unanswered.length > 0 ? "timedOut" : "notSignedIn")),
    message: said.map(withFullStop).join(" "),
    checked: {
      refused: refusedNamed.map(({ host }) => cutHost(host)),
      ...(more(refused.length) > 0 ? { refusedMore: more(refused.length) } : {}),
      unchecked: notChecked
        .slice(0, MAX_CHECKED_TARGETS)
        .map(({ host, limit }) => ({ target: cutHost(host), limit })),
      ...(more(notChecked.length) > 0 ? { uncheckedMore: more(notChecked.length) } : {}),
    },
  })
}

const RUNBOOKS_GITHUB_TOKEN = "RUNBOOKS_GITHUB_TOKEN"

const refuse = (kind: CredentialError["kind"], message: string) =>
  new CredentialError({ kind, message })

const invalid = (message: string) => refuse("invalidParams", message)

/** As gh and glab do, an empty variable counts as unset. */
const given = (text: string | undefined): string | undefined =>
  text === undefined || text.trim() === "" ? undefined : text

const shownHost = (host: string) => host.replace(/^https:\/\//, "")

const providerTarget = (provider: GitProvider): Target => ({
  id: provider,
  name: GIT_PROVIDER_FACTS[provider].name,
})

const hostTarget = (
  host: string,
  foundIn: ReadonlyArray<string> = [],
  isDefault = false,
): Target => ({
  id: host,
  name: shownHost(host),
  ...(foundIn.length === 0 ? {} : { foundIn }),
  ...(isDefault ? { default: true as const } : {}),
})

const overPlainHttp = (host: string | undefined): boolean =>
  host !== undefined && normalizeHost("gitlab", host)?.startsWith("http://") === true

const PIN_PLAIN_HTTP =
  "The runbook's author can pin an http:// instance with instanceUrl and allowPlainHttp."

const typedHostOf = (
  provider: GitProvider,
  text: string,
): { readonly host: string } | { readonly refused: string } => {
  if (redactSecrets(text) !== text)
    return {
      refused: `That looks like a token, ${NOT_A_HOST[provider]}. Paste a token under Personal Access Token.`,
    }
  const host = normalizeHost(provider, text)
  if (host === undefined) return { refused: `That is ${NOT_A_HOST[provider]}.` }
  const { hostname } = new URL(GIT_PROVIDER_FACTS[provider].webBase(host))
  if (!hostname.includes(".") && hostname !== "localhost" && !hostname.startsWith("["))
    return {
      refused: `That is ${NOT_A_HOST[provider]}: a host typed here has a dot in its name, or is localhost.`,
    }
  if (host.startsWith("http://"))
    return {
      refused: `Runbooks sends a typed host's token only over https://. ${PIN_PLAIN_HTTP}`,
    }
  return { host }
}

const environmentHosts = (
  provider: GitProvider,
  environment: Readonly<Record<string, string>>,
): { readonly hosts: ReadonlyArray<string | undefined>; readonly named: string | undefined } => {
  switch (provider) {
    case "github": {
      const bindings = githubEnvBindings(environment)
      const named = configuredGhHost(environment)
      return {
        hosts: [bindings.standard, bindings.enterprise],
        named: named === undefined ? undefined : normalizeHost(provider, named),
      }
    }
    case "gitlab": {
      const tokenHost = envTokenHost(environment)
      const named = configuredEnvHost(environment)
      const bare = named === undefined ? undefined : tryNormalizeGitLabHost(named)
      return {
        hosts: [tokenHost === undefined ? undefined : hostToBaseUrl(tokenHost)],
        named: bare === undefined ? undefined : hostToBaseUrl(bare),
      }
    }
  }
}

const valuesOf = (
  current: Login,
  value: (
    name: string,
    text: string | Redacted.Redacted<string>,
    sensitive: boolean,
    to: CredentialValue["to"],
  ) => CredentialValue,
  user: (name: string) => ReadonlyArray<CredentialValue>,
): ReadonlyArray<CredentialValue> => {
  switch (current.provider) {
    case "github":
      return [
        value("GITHUB_TOKEN", current.token, true, ["env"]),
        ...user("GITHUB_USER"),
        value("GITHUB_HOST", current.host, false, ["env", "output"]),
        value("GH_HOST", current.host, false, ["env"]),
        ...(githubHostKind(current.host) === "ghes"
          ? [value("GH_ENTERPRISE_TOKEN", current.token, true, ["env"])]
          : []),
      ]
    case "gitlab":
      return [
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
  }
}

const principalOf = (user: Option.Option<string>, unnamed: string) =>
  Option.match(user, {
    onNone: () => ({ principal: unnamed, unnamed: true as const }),
    onSome: (principal) => ({ principal }),
  })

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

      const oauthRefusal = (host: string): string | undefined => {
        if (Option.isNone(services.deviceFlow))
          return "tokens are taken at face value here, with no browser. Use a personal access token."
        return resolveOAuthClientId(host, oauthClientIdFor(settings, host)) === undefined
          ? oauthUnavailableMessage(host)
          : undefined
      }

      const oauthUnavailable = (): string | undefined => {
        if (Option.isNone(services.deviceFlow)) return oauthRefusal(DEFAULT_GITHUB_HOST)
        const host = offered.length === 1 ? pinnedHost : undefined
        return host === undefined ? undefined : oauthRefusal(host)
      }
      const oauthWhy = oauthUnavailable()

      const methods: ReadonlyArray<Method> = [
        ...(offered.some((provider) => GIT_PROVIDER_FACTS[provider].signsInByOAuth)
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
          { name: LEVELS.host, label: "Host", chosen: "beforeSignIn", typed: typedHost(offered) },
        ],
        sources: [CLI_SOURCE],
        requirements: [],
        names: [...GITHUB_NAMES, ...GITLAB_NAMES, GIT_PROVIDER_OUTPUT],
      }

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
            return yield* invalid(`The host pin is not a ${GIT_PROVIDER_FACTS[owner].name} host.`)
          return { provider: owner, host }
        })

      const identityOf = (candidate: Candidate, check: TokenCheck): Identity => {
        const asked =
          GIT_PROVIDER_FACTS[candidate.provider].signsInByOAuth && scopes.length === 0
            ? DEFAULT_OAUTH_SCOPES
            : scopes
        const missing = Option.match(check.scopes, {
          onNone: () => [] as ReadonlyArray<string>,
          onSome: (has) => asked.filter((scope) => !has.includes(scope)),
        })
        return {
          ...principalOf(check.user, candidate.unnamed),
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

      const take = (candidate: Candidate) =>
        Effect.gen(function* () {
          const check = yield* services.check(candidate.provider, candidate.host, candidate.token)
          const now = yield* DateTime.now
          if (Option.exists(check.expiresAt, (at) => DateTime.isLessThanOrEqualTo(at, now)))
            return yield* refuse(
              "expired",
              `The ${GIT_PROVIDER_FACTS[candidate.provider].name} token has expired: make a new one.`,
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

      const fromEnv = (
        provider: GitProvider,
        prefix: EnvPrefix | "",
        host: string | undefined,
      ): ReadonlyArray<Candidate> => {
        switch (provider) {
          case "github":
            return githubFromEnv(provider, prefix, host)
          case "gitlab":
            return gitlabFromEnv(provider, prefix, host)
        }
      }

      const githubFromEnv = (
        provider: GitProvider,
        prefix: EnvPrefix | "",
        host: string | undefined,
      ): ReadonlyArray<Candidate> => {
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

      const gitlabFromEnv = (
        provider: GitProvider,
        prefix: EnvPrefix | "",
        host: string | undefined,
      ): ReadonlyArray<Candidate> => {
        const names =
          prefix === ""
            ? GITLAB_TOKEN_ENV_VARS
            : PREFIXED_GITLAB_TOKEN_ENV_VARS.map((name) => `${prefix}${name}`)
        const name = names.find((each) => given(environment[each]) !== undefined)
        const bound = envTokenHost(environment, prefix)
        if (name === undefined || bound === undefined) return []
        if (overPlainHttp(configuredEnvHost(environment, prefix))) return []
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

      const cliHostsAt = (provider: GitProvider, host: string | undefined) =>
        Effect.gen(function* () {
          if (host !== undefined) return [host]
          const hosts = [
            GIT_PROVIDER_FACTS[provider].defaultHost,
            ...(yield* services.cliHosts(provider, environment)).hosts,
          ].flatMap((each) => normalizeHost(provider, each) ?? [])
          return [...new Set(hosts)]
        })

      const cliHostFor = (
        provider: GitProvider,
        host: string,
      ): Effect.Effect<string | undefined> => {
        switch (provider) {
          case "github":
            return Effect.succeed(host)
          case "gitlab": {
            const bare = tryNormalizeGitLabHost(host)
            if (bare === undefined) return Effect.succeed(undefined)
            return Effect.map(services.glabMaySend(host, bare, environment), (may) =>
              may ? bare : undefined,
            )
          }
        }
      }

      const fromCli = (provider: GitProvider, host: string) =>
        Effect.gen(function* () {
          const cliHost = yield* cliHostFor(provider, host)
          if (cliHost === undefined) return Option.none<Candidate>()
          const token = yield* services.cliToken(provider, cliHost, environment)
          return Option.map(token, (value): Candidate => ({
            provider,
            host,
            token: value,
            method: CLI_SOURCE,
            unnamed: `${GIT_PROVIDER_FACTS[provider].cli}'s token`,
          }))
        })

      const hostOf = (provider: GitProvider, host: string | undefined) =>
        host === undefined ? undefined : normalizeHost(provider, host)

      const fromValues = (
        provider: GitProvider,
        values: { readonly [name: string]: { readonly value: Redacted.Redacted<string> } },
        from: string,
        host: string | undefined,
      ): Option.Option<Candidate> => {
        const hostName = GIT_PROVIDER_FACTS[provider].hostVariable
        const token = GIT_PROVIDER_FACTS[provider].tokenVariables
          .map((name) => values[name]?.value)
          .find((value) => value !== undefined && given(Redacted.value(value)) !== undefined)
        if (token === undefined) return Option.none()
        const named = values[hostName]
        const valuesHost =
          named === undefined ? undefined : normalizeHost(provider, Redacted.value(named.value))
        const target = host ?? valuesHost ?? GIT_PROVIDER_FACTS[provider].defaultHost
        if (host !== undefined && valuesHost !== undefined && valuesHost !== host)
          return Option.none()
        if (
          host !== undefined &&
          valuesHost === undefined &&
          host !== hostOf(provider, pinnedHost) &&
          host !== hostOf(provider, GIT_PROVIDER_FACTS[provider].defaultHost)
        )
          return Option.none()
        if (host === undefined && overPlainHttp(valuesHost)) return Option.none()
        return Option.some({
          provider,
          host: target,
          token,
          method: "outputs",
          unnamed: `the token in ${from}'s outputs`,
        })
      }

      const lookupsAt = (source: ResolvedSource, provider: GitProvider, host: string | undefined) =>
        Effect.gen(function* () {
          const found = (candidate: Candidate) => ({
            host: candidate.host,
            read: Effect.succeedSome(candidate),
          })
          const reads =
            source.kind === "env"
              ? fromEnv(
                  provider,
                  Option.getOrElse(source.prefix, () => ""),
                  host,
                ).map(found)
              : source.kind === "named"
                ? (yield* cliHostsAt(provider, host)).map((each) => ({
                    host: each,
                    read: fromCli(provider, each),
                  }))
                : Option.toArray(fromValues(provider, source.values, source.from, host)).map(found)
          return reads.map((each, index): Lookup => ({
            ...each,
            source,
            provider,
            pastLimit: index >= MAX_HOSTS_PER_SOURCE,
          }))
        })

      const detect = (sources: ReadonlyArray<ResolvedSource>, constraints: Constraints) =>
        Effect.gen(function* () {
          const pins = yield* pinned(constraints)
          const providers = pins.provider === undefined ? offered : [pins.provider]
          for (const source of sources)
            if (source.kind === "named" && source.name !== CLI_SOURCE)
              return yield* invalid(`GitAuth names no source ${source.name}: it has cli.`)
          const lookups: Array<Lookup> = []
          const refused: Array<Refusal> = []
          const unanswered: Array<Lookup> = []
          let next = 0
          const search = Effect.gen(function* () {
            for (const source of sources)
              for (const provider of providers) {
                lookups.push(
                  ...(yield* lookupsAt(
                    source,
                    provider,
                    pins.provider === provider ? pins.host : undefined,
                  )),
                )
                for (; next < lookups.length; next++) {
                  const lookup = lookups[next]
                  if (lookup === undefined || lookup.pastLimit) continue
                  const found = yield* Effect.result(lookup.read)
                  if (found._tag === "Failure") {
                    unanswered.push(lookup)
                    continue
                  }
                  if (Option.isNone(found.success)) continue
                  const taken = yield* Effect.result(take(found.success.value))
                  if (taken._tag === "Success")
                    return Option.some<Detected>({
                      identity: taken.success,
                      source:
                        lookup.source.kind === "env"
                          ? "env"
                          : lookup.source.kind === "named"
                            ? lookup.source.name
                            : lookup.source.from,
                    })
                  refused.push({ host: lookup.host, error: taken.failure })
                }
              }
            return Option.none<Detected>()
          })
          const found = yield* search.pipe(
            Effect.timeoutOrElse({
              duration: CREDENTIAL_LIMITS.detect,
              orElse: () =>
                Effect.fail(notDetected(refused, unanswered, uncheckedOf(lookups, next), true)),
            }),
          )
          if (Option.isSome(found)) return found
          const unchecked = uncheckedOf(lookups, next)
          if (refused.length === 0 && unanswered.length === 0 && unchecked.length === 0)
            return found
          return yield* notDetected(refused, unanswered, unchecked, false)
        })

      const signInAt = (constraints: Constraints) =>
        Effect.map(pinned(constraints), (pins) => {
          const provider = pins.provider ?? offered[0] ?? "github"
          return { provider, host: pins.host ?? GIT_PROVIDER_FACTS[provider].defaultHost }
        })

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
                // RFC 8628 §3.5: slow_down adds 5 seconds, or takes the host's longer interval.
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
            now +
              Math.min(finiteOr(started.expiresIn, DEVICE_CODE_SECONDS), DEVICE_CODE_SECONDS) *
                1000,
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
            if (
              host.startsWith("http://") &&
              host !== (pinnedHost === undefined ? undefined : normalizeHost(provider, pinnedHost))
            )
              return yield* invalid(
                `${cutHost(host)} is an http:// instance, and Runbooks sends a token you type in only over https://. ${PIN_PLAIN_HTTP}`,
              )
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
            const { name, signsInByOAuth } = GIT_PROVIDER_FACTS[provider]
            if (!signsInByOAuth)
              return yield* invalid(
                `${name} has no Sign in with GitHub: use a personal access token.`,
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

      const targets = (
        level: string,
        parent: Option.Option<string>,
        typed: Option.Option<string>,
      ) =>
        Effect.gen(function* () {
          if (level === LEVELS.provider)
            return Option.isNone(typed)
              ? offered.map(providerTarget)
              : yield* invalid("Only a host can be typed: choose GitHub or GitLab.")
          if (level !== LEVELS.host)
            return yield* invalid(`GitAuth has no level ${level}: it has provider and host.`)
          const provider = Option.getOrUndefined(parent)
          if (provider === undefined || !isGitProvider(provider) || !offered.includes(provider))
            return yield* invalid("A host is listed under its provider: name GitHub or GitLab.")
          if (Option.isSome(typed)) {
            if (pinnedHost !== undefined)
              return yield* invalid("The block pins its host, so no other can be typed.")
            const named = typedHostOf(provider, typed.value)
            if ("refused" in named) return yield* invalid(named.refused)
            return [hostTarget(named.host)]
          }
          if (pinnedHost !== undefined && offered.length === 1) return [hostTarget(pinnedHost)]
          const fromEnvironment = environmentHosts(provider, environment)
          const { hosts: cliListed, defaultHost: cliDefault } = yield* services.cliHosts(
            provider,
            environment,
          )
          const known = [
            GIT_PROVIDER_FACTS[provider].defaultHost,
            ...fromEnvironment.hosts.flatMap((each) => each ?? []),
            ...cliListed,
          ].flatMap((each) => normalizeHost(provider, each) ?? [])
          const hostIds = [...new Set(known)]
          const envHost = fromEnvironment.named
          const cliNamed = new Set(cliListed.flatMap((each) => normalizeHost(provider, each) ?? []))
          const starts = [
            envHost,
            Option.flatMap(cliDefault, (host) =>
              Option.fromUndefinedOr(normalizeHost(provider, host)),
            ).pipe(Option.getOrUndefined),
            normalizeHost(provider, GIT_PROVIDER_FACTS[provider].defaultHost),
          ].find((host) => host !== undefined && hostIds.includes(host))
          return hostIds.map((host) =>
            hostTarget(
              host,
              [
                ...(host === envHost ? ["env"] : []),
                ...(cliNamed.has(host) ? [GIT_PROVIDER_FACTS[provider].cli] : []),
              ],
              host === starts,
            ),
          )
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
                `The login is for ${current.identity.targets[LEVELS.provider]?.name ?? ""} at ${cutHost(shownHost(current.host))}.`,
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
            `The ${GIT_PROVIDER_FACTS[current.provider].name} token has expired.`,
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
        const values = valuesOf(current, value, user)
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
