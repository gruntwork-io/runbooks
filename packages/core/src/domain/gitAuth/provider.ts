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
 *   next host's. It asks at most MAX_HOSTS_PER_SOURCE hosts for each, and
 *   stops at CREDENTIAL_LIMITS.detect; the error names every host
 *   refused, and each left unchecked with the limit that stopped it.
 * - A token is checked by `check` before it is held: over the network for
 *   the app, at face value for `runbooks test`, which sends it nowhere.
 *
 * It writes no file: the token lives in memory, and signOut drops it.
 */
import { Clock, Context, DateTime, Duration, Effect, Option, Redacted, Ref, Stream } from "effect"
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
import type { DeviceFlowStart, OAuthPollResult } from "../../services/GitHubClient.ts"
import {
  configuredGhHost,
  DEFAULT_GITHUB_HOST,
  githubEnvBindings,
  githubHostKind,
} from "../git/github-host.ts"
import {
  configuredEnvHost,
  envTokenHost,
  hostToBaseUrl,
  tryNormalizeGitLabHost,
} from "../git/gitlab-host.ts"
import {
  githubEnvCredentialForHost,
  oauthUnavailableMessage,
  resolveOAuthClientId,
} from "../github/auth.ts"
import { GITLAB_TOKEN_ENV_VARS, mayAutoSendEnvToken } from "../gitlab/auth.ts"
import { redactSecrets } from "../vcs/redact.ts"
import {
  CLI_SOURCE,
  cutHost,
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
  NOT_A_HOST,
  oauthClientIdFor,
  PROVIDER_LABELS,
  SETTINGS,
  TOKEN_FIELD,
  typedHost,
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

/** The hosts a CLI is logged into, and the one it uses when none is named. */
export interface CliHosts {
  readonly hosts: ReadonlyArray<string>
  readonly defaultHost: Option.Option<string>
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
  /**
   * The hosts the CLI is logged into, and the one it uses when none is
   * named (glab's), its config found by `environment`.
   */
  readonly cliHosts: (
    provider: GitProvider,
    environment: Readonly<Record<string, string>>,
  ) => Effect.Effect<CliHosts>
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

/**
 * The most hosts detection asks one source for one provider's token at:
 * the public host and four others, such as gitlab.com and four
 * self-hosted instances glab is logged into. Each costs a CLI run, up to
 * 5 seconds, and a check with its host, up to 30. The hosts past it are
 * left unchecked, and the error names them: a block reaches one by pinning
 * it, and then asks for that host only.
 */
export const MAX_HOSTS_PER_SOURCE = 5

/** One host a source may hold a provider's token for, and the read that gives it, run in its turn. */
interface Lookup {
  readonly source: ResolvedSource
  readonly host: string
  readonly read: Effect.Effect<Option.Option<Candidate>>
  /** Past MAX_HOSTS_PER_SOURCE for its source and provider: never read. */
  readonly pastLimit: boolean
}

/** A host whose token was refused, and why. */
interface Refusal {
  readonly host: string
  readonly error: CredentialError
}

type Limit = NonNullable<CredentialError["checked"]>["unchecked"][number]["limit"]

/** A host left unchecked, and the limit that stopped it. */
interface Unchecked {
  readonly host: string
  readonly limit: Limit
}

/** The hosts `lookups` left unchecked, `next` the first not done: each past the limit, and each from `next` on. */
const uncheckedOf = (lookups: ReadonlyArray<Lookup>, next: number): ReadonlyArray<Unchecked> =>
  lookups.flatMap((lookup, index): ReadonlyArray<Unchecked> => {
    if (lookup.pastLimit) return [{ host: lookup.host, limit: "count" }]
    return index >= next ? [{ host: lookup.host, limit: "time" }] : []
  })

/** `hosts`, each cut, then how many more were left out, when `more` is any. */
const listed = (hosts: ReadonlyArray<string>, more: number): string => {
  const names = hosts.map(cutHost).join(", ")
  if (more <= 0) return names
  return names === "" ? `${more} host${more === 1 ? "" : "s"}` : `${names}, and ${more} more`
}

/**
 * Why detection found no token it could use, when a host refused one or a
 * limit left hosts unchecked: the first refusal's own words, then the
 * other hosts refused, in the order checked, then the hosts it didn't
 * check, for each limit, and how to reach one. Only the first refusal is
 * quoted: each quotes its host's words, up to 200 characters, and a
 * source can be refused at MAX_HOSTS_PER_SOURCE hosts for each provider.
 * `checked` and the message name at most MAX_CHECKED_TARGETS hosts in
 * each list, each cut by `cutHost`, and count the rest. Its kind is
 * `timedOut` at the deadline, else the first refusal's, else
 * `notSignedIn`.
 */
const notDetected = (
  refused: ReadonlyArray<Refusal>,
  unchecked: ReadonlyArray<Unchecked>,
  timedOut: boolean,
): CredentialError => {
  const refusedNamed = refused.slice(0, MAX_CHECKED_TARGETS)
  const uncheckedNamed = unchecked.slice(0, MAX_CHECKED_TARGETS)
  /** The hosts `limit` stopped, as `checked` names them, and a count of the others it stopped. */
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
  return new CredentialError({
    kind: timedOut ? "timedOut" : (refused[0]?.error.kind ?? "notSignedIn"),
    message: said.map((each) => (/[.!?]$/.test(each) ? each : `${each}.`)).join(" "),
    checked: {
      refused: refusedNamed.map(({ host }) => cutHost(host)),
      ...(more(refused.length) > 0 ? { refusedMore: more(refused.length) } : {}),
      unchecked: uncheckedNamed.map(({ host, limit }) => ({ target: cutHost(host), limit })),
      ...(more(unchecked.length) > 0 ? { uncheckedMore: more(unchecked.length) } : {}),
    },
  })
}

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

/**
 * A host as a target, with where it was found (`Target.foundIn`): `env`,
 * or the provider's CLI by its binary's name, as today's host picker
 * badges it. None for a host found nowhere, such as the public one. Its
 * `default` says a form starts on it.
 */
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

/** A provider's CLI, by the name its binary has, as `Target.foundIn` names it. */
const CLI_BINARIES: Record<GitProvider, string> = { github: "gh", gitlab: "glab" }

/**
 * Whether a source's GitLab host is an instance over plain http://, in any
 * case of the scheme. A token sent there goes unencrypted, so a source
 * gives no token for one: a block's values only at the instance the block
 * pins, which it can over http:// only with `allowPlainHttp`; the
 * environment's never, as it goes only over https. Neither is upgraded to
 * https://: that reaches a server the source didn't name.
 */
const overPlainHttp = (host: string | undefined): boolean =>
  host !== undefined && normalizeHost("gitlab", host)?.startsWith("http://") === true

/** How a runbook reaches an instance over http://, after a refusal to send a token there. */
const PIN_PLAIN_HTTP =
  "The runbook's author can pin an http:// instance with instanceUrl and allowPlainHttp."

/**
 * The host the person typed at the host level, normalized as a `host` pin
 * is, or why it is no host to send their token to: it must be no token
 * (`redactSecrets` leaves it as it is), have a dot in its name unless it
 * is localhost or an IPv6 literal, and be reached over https. A pasted
 * token, as a GitLab `glpat-` one without a `_`, is otherwise a host
 * name. No reason quotes the text.
 */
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
  const { hostname } = new URL(provider === "github" ? `https://${host}` : host)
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
          { name: LEVELS.host, label: "Host", chosen: "beforeSignIn", typed: typedHost(offered) },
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
        // A host variable that names an instance over http:// gives no
        // token: the environment's goes only over https, and is not sent to
        // an https:// the variable didn't name. See `overPlainHttp`.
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

      /** The hosts the CLI is asked for `provider`'s token at: the pinned host, else the default host, then each host it is logged into. */
      const cliHostsAt = (provider: GitProvider, host: string | undefined) =>
        Effect.gen(function* () {
          if (host !== undefined) return [host]
          const hosts = [
            DEFAULT_HOSTS[provider],
            ...(yield* services.cliHosts(provider, environment)).hosts,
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

      /** `host` as `provider`'s hosts are named, if it is one. */
      const hostOf = (provider: GitProvider, host: string | undefined) =>
        host === undefined ? undefined : normalizeHost(provider, host)

      /**
       * A block's values: GitHub's token and host, or GitLab's; refused at a
       * host the pin doesn't name, and at a GitLab instance over http://
       * unless it is the one the block pins (`overPlainHttp`). A token whose
       * values name no host goes to the host the block pins, where the
       * runbook's author sent it, else only to the provider's public host:
       * a host the person picked in the form is not one the author bound it
       * to.
       */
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
        if (
          host !== undefined &&
          valuesHost === undefined &&
          host !== hostOf(provider, pinnedHost) &&
          host !== hostOf(provider, DEFAULT_HOSTS[provider])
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

      /** The hosts `source` may hold `provider`'s token for, in order, each read only in its turn. */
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
          // The first lookup not done: the one being read or checked when the deadline comes.
          let next = 0
          const search = Effect.gen(function* () {
            // A source's hosts for a provider are listed only once the search
            // reaches them: a login found before asks no CLI for the rest.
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
                  const found = yield* lookup.read
                  if (Option.isNone(found)) continue
                  const taken = yield* Effect.result(take(found.value))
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
              orElse: () => Effect.fail(notDetected(refused, uncheckedOf(lookups, next), true)),
            }),
          )
          if (Option.isSome(found)) return found
          const unchecked = uncheckedOf(lookups, next)
          if (refused.length === 0 && unchecked.length === 0) return found
          return yield* notDetected(refused, unchecked, false)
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
            // A token typed in goes over http:// only to the instance the block pins, as a
            // typed host's does not (`typedHostOf`): the CLI may list one, a hand-edited
            // glab configuration's key.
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

      /**
       * The targets at `level`: the providers offered, or the hosts it
       * knows under one. With `typed`, the one host it names, normalized
       * and refused as a `host` pin is, and as `typedHostOf` says: a
       * token the person types goes to a host they typed only over https.
       * An author reaches an http:// GitLab instance by pinning it with
       * `instanceUrl` and setting `allowPlainHttp`. A GitHub host is
       * always reached over https. The host is checked here and nowhere
       * else: no token goes to it, and no CLI is asked about it, until the
       * person signs in there with one of their own.
       */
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
          const bindings = githubEnvBindings(environment)
          const gitlabHost = envTokenHost(environment)
          const fromEnvironment =
            provider === "github"
              ? [bindings.standard, bindings.enterprise]
              : [gitlabHost === undefined ? undefined : hostToBaseUrl(gitlabHost)]
          const { hosts: cliListed, defaultHost: cliDefault } = yield* services.cliHosts(
            provider,
            environment,
          )
          const known = [
            DEFAULT_HOSTS[provider],
            ...fromEnvironment.flatMap((each) => each ?? []),
            ...cliListed,
          ].flatMap((each) => normalizeHost(provider, each) ?? [])
          const hostIds = [...new Set(known)]
          // The host the environment names (GH_HOST, GITLAB_HOST), as today's picker lists it:
          // a GitLab one is signed in at over https whatever scheme the variable gives.
          const envHost = (() => {
            const named =
              provider === "github" ? configuredGhHost(environment) : configuredEnvHost(environment)
            if (named === undefined) return undefined
            if (provider === "github") return normalizeHost(provider, named)
            const bare = tryNormalizeGitLabHost(named)
            return bare === undefined ? undefined : hostToBaseUrl(bare)
          })()
          const cliNamed = new Set(cliListed.flatMap((each) => normalizeHost(provider, each) ?? []))
          // Where a form starts, as today's picker does: the environment's host, else the host the
          // CLI uses by default, else the public host.
          const starts = [
            envHost,
            Option.flatMap(cliDefault, (host) =>
              Option.fromUndefinedOr(normalizeHost(provider, host)),
            ).pipe(Option.getOrUndefined),
            normalizeHost(provider, DEFAULT_HOSTS[provider]),
          ].find((host) => host !== undefined && hostIds.includes(host))
          return hostIds.map((host) =>
            hostTarget(
              host,
              [
                ...(host === envHost ? ["env"] : []),
                ...(cliNamed.has(host) ? [CLI_BINARIES[provider]] : []),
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
