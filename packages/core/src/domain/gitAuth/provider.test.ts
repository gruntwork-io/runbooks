import { EnvPrefix } from "@runbooks/blocks-core/given"
import { describe, expect, it } from "bun:test"
import {
  Cause,
  Clock,
  DateTime,
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Redacted,
  Stream,
} from "effect"
import { TestClock } from "effect/testing"
import {
  CredentialError,
  MAX_CHECKED_TARGETS,
  MAX_TARGET_CHARS,
} from "@runbooks/blocks-core/contract"
import type {
  Constraints,
  CredentialProvider,
  ProviderConfig,
  ResolvedSource,
} from "../../credential/provider.ts"
import type { OAuthPollResult } from "../../services/GitHubClient.ts"
import { makeTestEnvironment } from "../../test-utils/TestEnvironment.ts"
import { makeTestFileSystem } from "../../test-utils/TestFileSystem.ts"
import { oauthUnavailableMessage } from "../github/auth.ts"
import { mayAutoSendGlabToken } from "../gitlab/auth.ts"
import { faceValueGitCredentialProvider } from "./live.ts"
import {
  type GitAuthServices,
  makeGitProvider,
  MAX_HOSTS_PER_SOURCE,
  type TokenCheck,
} from "./provider.ts"
import { GIT_PROVIDER_FACTS, type GitProvider } from "../git/providers.ts"
import { normalizeHost } from "./request.ts"

const TOKENS: Readonly<Record<string, string>> = {
  "fake-github-token-0001": "octocat",
  "fake-ghes-token-0001": "hubber",
  "fake-gitlab-token-0001": "tanuki",
  "fake-scoped-token-0001": "scoped",
}

interface Seen {
  readonly checks: Array<readonly [GitProvider, string, string]>
  readonly polls: Array<number>
  readonly started: Array<readonly [string, ReadonlyArray<string>, string]>
  readonly cli: Array<readonly [GitProvider, string]>
  readonly hosts: Array<GitProvider>
}

interface Options {
  readonly settings?: Readonly<Record<string, string>>
  readonly environment?: Readonly<Record<string, string>>
  readonly polls?: ReadonlyArray<OAuthPollResult>
  readonly started?: { readonly interval?: number; readonly expiresIn?: number }
  readonly cliTokens?: Readonly<Record<string, string>>
  readonly silentHosts?: ReadonlyArray<string>
  readonly cliHosts?: Partial<Record<GitProvider, ReadonlyArray<string>>>
  readonly cliDefaultHost?: Partial<Record<GitProvider, string>>
  readonly glabConfig?: string
  readonly expired?: boolean
  readonly scopes?: ReadonlyArray<string>
  readonly faceValue?: boolean
  readonly checkTakes?: Duration.Input
}

const config = (options: Options): ProviderConfig => ({
  stateDir: "/state/s1/git",
  environment: new Map(
    Object.entries(options.environment ?? {}).map(([name, value]) => [name, Redacted.make(value)]),
  ),
  caBundleFile: Option.none(),
  proxy: Option.none(),
  settings: options.settings ?? {},
})

const MAX_FAKE_POLLS = 1_000

const open = async (options: Options = {}) => {
  const seen: Seen = { checks: [], polls: [], started: [], cli: [], hosts: [] }
  const polls = [...(options.polls ?? [])]
  const services: GitAuthServices = {
    check: (provider, host, token) =>
      Effect.gen(function* () {
        seen.checks.push([provider, host, Redacted.value(token)])
        if (options.checkTakes !== undefined) yield* Effect.sleep(options.checkTakes)
        const user = TOKENS[Redacted.value(token)]
        if (user === undefined)
          return yield* new CredentialError({ kind: "accessDenied", message: `${host} refused it` })
        const now = yield* DateTime.now
        return {
          user: Option.some(user),
          scopes: Option.fromUndefinedOr(options.scopes),
          expiresAt:
            options.expired === true
              ? Option.some(DateTime.subtract(now, { hours: 1 }))
              : Option.none(),
        } satisfies TokenCheck
      }),
    deviceFlow: Option.some({
      start: (clientId, scopes, host) =>
        Effect.sync(() => {
          seen.started.push([clientId, scopes, host])
          return {
            deviceCode: "fake-device-code",
            userCode: "ABCD-1234",
            verificationUri: `https://${host}/login/device`,
            interval: options.started?.interval ?? 5,
            expiresIn: options.started?.expiresIn ?? 900,
          }
        }),
      poll: () =>
        Effect.gen(function* () {
          seen.polls.push(yield* Clock.currentTimeMillis)
          if (seen.polls.length > MAX_FAKE_POLLS) return { _tag: "Denied" as const }
          return polls.shift() ?? { _tag: "Pending" }
        }),
    }),
    cliToken: (provider, host) =>
      Effect.suspend(() => {
        seen.cli.push([provider, host])
        return options.silentHosts?.includes(host)
          ? Effect.fail(new Cause.TimeoutError())
          : Effect.succeed(
              Option.map(Option.fromUndefinedOr(options.cliTokens?.[host]), Redacted.make),
            )
      }),
    glabMaySend: (target, host) =>
      mayAutoSendGlabToken(target, host).pipe(
        Effect.provide(
          Layer.merge(
            makeTestEnvironment({ HOME: "/home/u" }),
            makeTestFileSystem(
              options.glabConfig === undefined
                ? {}
                : { "/home/u/.config/glab-cli/config.yml": options.glabConfig },
            ),
          ),
        ),
      ),
    cliHosts: (provider) =>
      Effect.sync(() => {
        seen.hosts.push(provider)
        return {
          hosts: options.cliHosts?.[provider] ?? [],
          defaultHost: Option.fromUndefinedOr(options.cliDefaultHost?.[provider]),
        }
      }),
    runbooksGithubToken: false,
  }
  const build =
    options.faceValue === true
      ? faceValueGitCredentialProvider
      : Effect.succeed(makeGitProvider(services))
  const provider = await Effect.runPromise(
    Effect.scoped(Effect.flatMap(build, (construct) => construct(config(options)))),
  )
  return { provider, seen }
}

const NONE: Constraints = { pins: {}, requirements: [] }
const ENV: ResolvedSource = { kind: "env", prefix: Option.none() }
const CLI: ResolvedSource = { kind: "named", name: "cli" }
const prefixed = (prefix: string): ResolvedSource => ({
  kind: "env",
  prefix: Option.some(EnvPrefix.make(prefix)),
})
const values = (from: string, entries: Record<string, string>): ResolvedSource => ({
  kind: "values",
  from,
  values: Object.fromEntries(
    Object.entries(entries).map(([name, value]) => [
      name,
      { value: Redacted.make(value), secret: name.endsWith("TOKEN") },
    ]),
  ),
})
const pins = (given: Record<string, string>): Constraints => ({ pins: given, requirements: [] })

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.result(effect))

const found = async (
  provider: CredentialProvider,
  sources: ReadonlyArray<ResolvedSource>,
  constraints: Constraints = NONE,
) => {
  const result = await run(provider.detect(sources, constraints))
  if (result._tag === "Failure") return { refused: result.failure.kind }
  return Option.match(result.success, {
    onNone: () => "none" as const,
    onSome: ({ identity, source }) => ({
      source,
      method: identity.method,
      provider: identity.targets.provider?.id,
      host: identity.targets.host?.id,
      principal: identity.principal,
    }),
  })
}

const envOf = async (provider: CredentialProvider) => {
  const env = await Effect.runPromise(provider.env)
  return Object.fromEntries(
    env.values.map((value) => [
      value.name,
      [Redacted.value(value.value), value.sensitive ? "sensitive" : "shown", value.to.join("+")],
    ]),
  )
}

const signInWith = (
  provider: CredentialProvider,
  method: string,
  fields: Record<string, string>,
  constraints: Constraints = NONE,
) =>
  provider.signIn(
    method,
    Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, Redacted.make(value)])),
    constraints,
  )

const kindOf = async (stream: Stream.Stream<unknown, CredentialError>) => {
  const result = await run(Stream.runDrain(stream))
  return result._tag === "Failure" ? result.failure.kind : "succeeded"
}

describe("the git provider's description", () => {
  it("offers Sign in with GitHub and a token, the provider then the host before sign-in, and gh's or glab's login as a source", async () => {
    const { provider } = await open()
    const info = await Effect.runPromise(provider.describe)
    expect(
      info.methods.map(({ name, label, fields }) => [
        name,
        label,
        fields.map((f) => [f.name, f.secret]),
      ]),
    ).toEqual([
      ["oauth", "Sign in with GitHub", []],
      ["pat", "Personal Access Token", [["token", true]]],
    ])
    expect(info.methods.some((method) => method.unavailable !== undefined)).toBe(false)
    expect(info.levels).toEqual([
      { name: "provider", label: "Provider", chosen: "beforeSignIn" },
      {
        name: "host",
        label: "Host",
        chosen: "beforeSignIn",
        typed: { label: "Other instance…", placeholder: "git.example.com" },
      },
    ])
    expect([info.sources, info.requirements]).toEqual([["cli"], []])
  })

  it("offers only a token for GitLab, which has no OAuth sign-in", async () => {
    const { provider } = await open({ settings: { providers: "gitlab" } })
    const info = await Effect.runPromise(provider.describe)
    expect(info.methods.map((method) => method.name)).toEqual(["pat"])
  })

  it("says why Sign in with GitHub can't start at an enterprise host with no OAuth app, and offers it with one", async () => {
    const pinned = { providers: "github", host: "ghes.example.com" }
    const without = await Effect.runPromise((await open({ settings: pinned })).provider.describe)
    expect(without.methods[0]?.unavailable).toEqual(
      new CredentialError({
        kind: "notConfigured",
        message: oauthUnavailableMessage("ghes.example.com"),
      }),
    )
    const withApp = await Effect.runPromise(
      (await open({ settings: { ...pinned, "oauthClientId:ghes.example.com": "Iv1.ghes" } }))
        .provider.describe,
    )
    expect(withApp.methods[0]?.unavailable).toBeUndefined()
  })
})

describe("the git provider's detection", () => {
  it("finds GITHUB_TOKEN for github.com, and checks it there and nowhere else", async () => {
    const { provider, seen } = await open({
      environment: { GITHUB_TOKEN: "fake-github-token-0001" },
    })
    expect(await found(provider, [ENV])).toEqual({
      source: "env",
      method: "env",
      provider: "github",
      host: "github.com",
      principal: "octocat",
    })
    expect(seen.checks).toEqual([["github", "github.com", "fake-github-token-0001"]])
  })

  it("binds an environment token to the host gh's variables name: a ghe.com tenant, or an enterprise server's own token", async () => {
    const tenant = await open({
      environment: { GH_TOKEN: "fake-github-token-0001", GH_HOST: "acme.ghe.com" },
    })
    expect(await found(tenant.provider, [ENV])).toMatchObject({ host: "acme.ghe.com" })
    const server = await open({
      environment: { GH_ENTERPRISE_TOKEN: "fake-ghes-token-0001", GH_HOST: "ghes.example.com" },
    })
    expect(await found(server.provider, [ENV])).toMatchObject({
      host: "ghes.example.com",
      principal: "hubber",
    })
  })

  it("sends GitHub's environment tokens to the host GITHUB_HOST names, whatever GH_HOST does, and to no other", async () => {
    const token = "fake-refused-token-0001"
    const enterprise = "fake-refused-token-0002"
    const server = "ghes.example.com"
    const tenant = "acme.ghe.com"
    const both = { GITHUB_TOKEN: token, GH_ENTERPRISE_TOKEN: enterprise }
    const cases: ReadonlyArray<{
      readonly environment: Record<string, string>
      readonly source?: ResolvedSource
      readonly pin?: string
      readonly sent: ReadonlyArray<readonly [string, string]>
    }> = [
      { environment: { GITHUB_TOKEN: token, GITHUB_HOST: server }, sent: [[server, token]] },
      { environment: { GITHUB_TOKEN: token, GITHUB_HOST: tenant }, sent: [[tenant, token]] },
      {
        environment: { CI_GITHUB_TOKEN: token, CI_GITHUB_HOST: server },
        source: prefixed("CI_"),
        sent: [[server, token]],
      },
      {
        environment: { CI_GITHUB_TOKEN: token, CI_GITHUB_HOST: tenant },
        source: prefixed("CI_"),
        sent: [[tenant, token]],
      },
      {
        environment: { CI_GITHUB_TOKEN: token, GITHUB_HOST: server },
        source: prefixed("CI_"),
        sent: [["github.com", token]],
      },
      {
        environment: { ...both, GITHUB_HOST: server, GH_HOST: "other.example.com" },
        sent: [[server, token]],
      },
      { environment: { ...both, GITHUB_HOST: server, GH_HOST: server }, sent: [[server, token]] },
      { environment: { ...both, GITHUB_HOST: "not a host", GH_HOST: server }, sent: [] },
      {
        environment: { GITHUB_TOKEN: token, GITHUB_HOST: server },
        pin: server,
        sent: [[server, token]],
      },
      { environment: { GITHUB_TOKEN: token, GITHUB_HOST: server }, pin: "github.com", sent: [] },
    ]
    const sent = []
    for (const { environment, source = ENV, pin } of cases) {
      const { provider, seen } = await open({ settings: { providers: "github" }, environment })
      await found(provider, [source], pin === undefined ? NONE : pins({ host: pin }))
      sent.push(seen.checks.map(([, host, checked]) => [host, checked]))
    }
    expect(sent).toEqual(cases.map((each) => each.sent.map((pair) => [...pair])))
  })

  it("finds the login an enterprise server's sign-in exports in the environment again, at that server alone", async () => {
    const server = "ghes.example.com"
    const before = await open()
    await kindOf(
      signInWith(
        before.provider,
        "pat",
        { token: "fake-ghes-token-0001" },
        pins({ provider: "github", host: server }),
      ),
    )
    const exported = Object.fromEntries(
      Object.entries(await envOf(before.provider)).flatMap(([name, [value, , to]]) =>
        value !== undefined && to?.includes("env") === true ? [[name, value]] : [],
      ),
    )
    const after = await open({ environment: exported })
    expect(await found(after.provider, [ENV])).toMatchObject({ host: server, principal: "hubber" })
    expect(after.seen.checks).toEqual([["github", server, "fake-ghes-token-0001"]])
  })

  it("goes past a github.com token its host refuses to the enterprise server's token gh's variables bind", async () => {
    const { provider, seen } = await open({
      environment: {
        GH_HOST: "ghes.example.com",
        GITHUB_TOKEN: "fake-revoked-token",
        GH_ENTERPRISE_TOKEN: "fake-ghes-token-0001",
      },
    })
    expect(await found(provider, [ENV])).toMatchObject({
      source: "env",
      host: "ghes.example.com",
      principal: "hubber",
    })
    expect(seen.checks).toEqual([
      ["github", "github.com", "fake-revoked-token"],
      ["github", "ghes.example.com", "fake-ghes-token-0001"],
    ])
  })

  it("never sends a github.com token to a pinned enterprise host", async () => {
    const { provider, seen } = await open({
      environment: { GITHUB_TOKEN: "fake-github-token-0001" },
    })
    expect(
      await found(provider, [ENV], pins({ provider: "github", host: "ghes.example.com" })),
    ).toBe("none")
    expect(seen.checks).toEqual([])
  })

  it("finds a GitLab token for the host glab's variables name, over https only", async () => {
    const corp = await open({
      settings: { providers: "gitlab" },
      environment: { GITLAB_TOKEN: "fake-gitlab-token-0001", GITLAB_HOST: "gitlab.corp.example" },
    })
    expect(await found(corp.provider, [ENV])).toMatchObject({
      provider: "gitlab",
      host: "https://gitlab.corp.example",
    })
    const insecure = await open({
      settings: { providers: "gitlab" },
      environment: { GITLAB_TOKEN: "fake-gitlab-token-0001", GITLAB_HOST: "gitlab.corp.example" },
    })
    expect(
      await found(
        insecure.provider,
        [ENV],
        pins({ provider: "gitlab", host: "http://gitlab.corp.example" }),
      ),
    ).toBe("none")
    expect(insecure.seen.checks).toEqual([])
  })

  it("refuses a GitLab host pin it can't read, and sends no token to gitlab.com in its place", async () => {
    const token = "fake-gitlab-token-0001"
    const { provider, seen } = await open({ environment: { GITLAB_TOKEN: token } })
    for (const host of ["ftp://gitlab.com", "https://ho%st", "https://[fe80::1%eth0]", ""])
      expect(await found(provider, [ENV], pins({ provider: "gitlab", host })), host).toEqual({
        refused: "invalidParams",
      })
    expect(seen.checks).toEqual([])
    await found(provider, [ENV], pins({ provider: "gitlab" }))
    expect(seen.checks).toEqual([["gitlab", "https://gitlab.com", token]])
  })

  it("reads only the prefixed variables under a prefix, bound by the prefixed host", async () => {
    const { provider } = await open({
      settings: { providers: "gitlab" },
      environment: {
        GITLAB_TOKEN: "fake-unprefixed-token",
        GITLAB_HOST: "gitlab.example.org",
        CORP_GITLAB_TOKEN: "fake-gitlab-token-0001",
        CORP_GITLAB_HOST: "gitlab.corp.example",
      },
    })
    expect(await found(provider, [prefixed("CORP_")])).toMatchObject({
      host: "https://gitlab.corp.example",
      principal: "tanuki",
    })
    expect(await found(provider, [prefixed("NONE_")])).toBe("none")
    const oauthOnly = await open({
      settings: { providers: "gitlab" },
      environment: { CORP_OAUTH_TOKEN: "fake-gitlab-token-0001" },
    })
    expect(await found(oauthOnly.provider, [prefixed("CORP_")])).toBe("none")
  })

  it("tries the offered providers in order within a source, and only the pinned one", async () => {
    const environment = {
      GITHUB_TOKEN: "fake-github-token-0001",
      GITLAB_TOKEN: "fake-gitlab-token-0001",
    }
    const gitlabFirst = await open({ settings: { providers: "gitlab,github" }, environment })
    expect(await found(gitlabFirst.provider, [ENV])).toMatchObject({ provider: "gitlab" })
    const both = await open({ environment })
    expect(await found(both.provider, [ENV])).toMatchObject({ provider: "github" })
    expect(await found(both.provider, [ENV], pins({ provider: "gitlab" }))).toMatchObject({
      provider: "gitlab",
    })
  })

  it("goes past a token its host refuses to the next provider, and answers the refusal when nothing else is found", async () => {
    const past = await open({
      environment: { GITHUB_TOKEN: "fake-revoked-token", GITLAB_TOKEN: "fake-gitlab-token-0001" },
    })
    expect(await found(past.provider, [ENV])).toMatchObject({ provider: "gitlab" })
    const alone = await open({ environment: { GITHUB_TOKEN: "fake-revoked-token" } })
    expect(await found(alone.provider, [ENV])).toEqual({ refused: "accessDenied" })
  })

  it("refuses a token whose host says it has expired", async () => {
    const { provider } = await open({
      environment: { GITHUB_TOKEN: "fake-github-token-0001" },
      expired: true,
    })
    expect(await found(provider, [ENV])).toEqual({ refused: "expired" })
  })

  it("finds the CLI's login at github.com and each host the CLI is logged into, a GitLab host bare as glab takes it", async () => {
    const github = await open({
      cliHosts: { github: ["ghes.example.com"] },
      cliTokens: { "ghes.example.com": "fake-ghes-token-0001" },
    })
    expect(await found(github.provider, [CLI])).toEqual({
      source: "cli",
      method: "cli",
      provider: "github",
      host: "ghes.example.com",
      principal: "hubber",
    })
    expect(github.seen.cli).toEqual([
      ["github", "github.com"],
      ["github", "ghes.example.com"],
    ])
    const gitlab = await open({
      settings: { providers: "gitlab", host: "https://gitlab.corp.example:8443" },
      cliTokens: { "gitlab.corp.example:8443": "fake-gitlab-token-0001" },
    })
    expect(
      await found(
        gitlab.provider,
        [CLI],
        pins({ provider: "gitlab", host: "https://gitlab.corp.example:8443" }),
      ),
    ).toMatchObject({ host: "https://gitlab.corp.example:8443" })
    expect(gitlab.seen.cli).toEqual([["gitlab", "gitlab.corp.example:8443"]])
  })

  it("goes past the CLI's token a host refuses to the next host the CLI is logged into, and reads no other once a host takes one", async () => {
    const cliHosts = { github: ["ghes.example.com"] }
    const past = await open({
      cliHosts,
      cliTokens: { "github.com": "fake-revoked-token", "ghes.example.com": "fake-ghes-token-0001" },
    })
    expect(await found(past.provider, [CLI])).toMatchObject({
      source: "cli",
      host: "ghes.example.com",
      principal: "hubber",
    })
    expect(past.seen.checks.map(([, host]) => host)).toEqual(["github.com", "ghes.example.com"])
    const first = await open({
      cliHosts,
      cliTokens: {
        "github.com": "fake-github-token-0001",
        "ghes.example.com": "fake-ghes-token-0001",
      },
    })
    expect(await found(first.provider, [CLI])).toMatchObject({ host: "github.com" })
    expect(first.seen.cli).toEqual([["github", "github.com"]])
  })

  it("goes past a host the CLI gives no answer for to the next host it is logged into, and says nothing of it", async () => {
    const past = await open({
      cliHosts: { github: ["ghes.example.com"] },
      cliTokens: { "ghes.example.com": "fake-ghes-token-0001" },
      silentHosts: ["github.com"],
    })
    expect(await found(past.provider, [CLI])).toMatchObject({
      source: "cli",
      host: "ghes.example.com",
      principal: "hubber",
    })
    expect(past.seen.cli).toEqual([
      ["github", "github.com"],
      ["github", "ghes.example.com"],
    ])
  })

  const refusingHosts = (count: number) => {
    const others = Array.from({ length: count - 1 }, (_, i) => `gitlab${i + 1}.corp.example`)
    const tokens = Object.fromEntries(
      ["gitlab.com", ...others].map((host, i) => [host, `fake-revoked-glab-token-${i}`]),
    )
    return {
      options: {
        settings: { providers: "gitlab" },
        cliHosts: { gitlab: others },
        cliTokens: tokens,
      },
      hosts: ["https://gitlab.com", ...others.map((host) => `https://${host}`)],
      tokens: Object.values(tokens),
    }
  }

  const failureOf = async (provider: CredentialProvider) => {
    const result = await run(provider.detect([CLI], NONE))
    if (result._tag === "Success")
      throw new Error("detection found a login, or none, and did not fail")
    return result.failure
  }

  it("counts the other hosts refused as one host, or as hosts", async () => {
    const two = refusingHosts(2)
    const one = await failureOf((await open(two.options)).provider)
    expect(one.message).toContain(`The token for 1 more host failed too: ${two.hosts[1]}.`)
    const three = refusingHosts(3)
    const more = await failureOf((await open(three.options)).provider)
    expect(more.message).toContain(
      `The tokens for 2 more hosts failed too: ${three.hosts[1]}, ${three.hosts[2]}.`,
    )
  })

  it("checks every host up to MAX_HOSTS_PER_SOURCE, and names each one refused, in order", async () => {
    const { options, hosts, tokens } = refusingHosts(MAX_HOSTS_PER_SOURCE)
    const { provider, seen } = await open(options)
    const failure = await failureOf(provider)
    expect(failure.kind).toBe("accessDenied")
    expect(failure.checked).toEqual({ refused: hosts, unchecked: [] })
    expect(seen.checks.map(([, host]) => host)).toEqual(hosts)
    expect(failure.message).toStartWith(`${hosts[0]} refused it. `)
    for (const host of hosts) expect(failure.message).toContain(host)
    for (const token of tokens) expect(Bun.inspect(failure)).not.toContain(token)
  })

  it("leaves a host past MAX_HOSTS_PER_SOURCE unchecked and unread, and names it with the limit", async () => {
    const { options, hosts, tokens } = refusingHosts(MAX_HOSTS_PER_SOURCE + 1)
    const { provider, seen } = await open(options)
    const failure = await failureOf(provider)
    const last = hosts.at(-1) ?? ""
    expect(failure.kind).toBe("accessDenied")
    expect(failure.checked).toEqual({
      refused: hosts.slice(0, -1),
      unchecked: [{ target: last, limit: "count" }],
    })
    expect(seen.cli).toHaveLength(MAX_HOSTS_PER_SOURCE)
    expect(seen.checks.map(([, host]) => host)).not.toContain(last)
    expect(failure.message).toContain(last)
    for (const token of tokens) expect(Bun.inspect(failure)).not.toContain(token)
  })

  it("names at most MAX_CHECKED_TARGETS hosts it left unchecked, and counts the rest", async () => {
    const atLimit = refusingHosts(MAX_HOSTS_PER_SOURCE + MAX_CHECKED_TARGETS)
    const full = await failureOf((await open(atLimit.options)).provider)
    const unread = atLimit.hosts.slice(MAX_HOSTS_PER_SOURCE)
    expect(full.checked).toEqual({
      refused: atLimit.hosts.slice(0, MAX_HOSTS_PER_SOURCE),
      unchecked: unread.map((target) => ({ target, limit: "count" })),
    })
    for (const host of unread) expect(full.message).toContain(host)
    expect(full.message).not.toContain(" more.")

    const past = refusingHosts(MAX_HOSTS_PER_SOURCE + MAX_CHECKED_TARGETS + 1)
    const cut = await failureOf((await open(past.options)).provider)
    const last = past.hosts.at(-1) ?? ""
    expect(cut.checked?.unchecked).toEqual(
      past.hosts.slice(MAX_HOSTS_PER_SOURCE, -1).map((target) => ({ target, limit: "count" })),
    )
    expect(cut.checked?.uncheckedMore).toBe(1)
    expect(cut.message).toContain(", and 1 more")
    expect(cut.message).not.toContain(last)
  })

  it("names at most MAX_CHECKED_TARGETS hosts refused, counting the rest, and every one a source refuses for both providers", async () => {
    const ghes = Array.from({ length: MAX_HOSTS_PER_SOURCE - 1 }, (_, i) => `ghes${i + 1}.example`)
    const gitlab = refusingHosts(MAX_HOSTS_PER_SOURCE)
    const options = {
      cliHosts: { github: ghes, gitlab: gitlab.options.cliHosts.gitlab },
      cliTokens: {
        ...gitlab.options.cliTokens,
        ...Object.fromEntries(
          ["github.com", ...ghes].map((host) => [host, `fake-revoked-${host}`]),
        ),
      },
    }
    const github = ["github.com", ...ghes]
    const both = await failureOf((await open(options)).provider)
    expect(both.checked).toEqual({ refused: [...github, ...gitlab.hosts], unchecked: [] })
    const eleven = await open({ ...options, environment: { GITHUB_TOKEN: "fake-revoked-env" } })
    const result = await run(eleven.provider.detect([ENV, CLI], NONE))
    if (result._tag === "Success") throw new Error("detection did not fail")
    expect(result.failure.checked).toEqual({
      refused: ["github.com", ...github, ...gitlab.hosts.slice(0, -1)],
      refusedMore: 1,
      unchecked: [],
    })
    expect(result.failure.message).toContain(", and 1 more")
    expect(result.failure.message).not.toContain(gitlab.hosts.at(-1) ?? "")
  })

  it("names the hosts past MAX_HOSTS_PER_SOURCE when none before them had a token, and fails as not signed in", async () => {
    const others = Array.from(
      { length: MAX_HOSTS_PER_SOURCE },
      (_, i) => `gitlab${i + 1}.corp.example`,
    )
    const last = `https://${others.at(-1) ?? ""}`
    const { provider, seen } = await open({
      settings: { providers: "gitlab" },
      cliHosts: { gitlab: others },
      cliTokens: { [others.at(-1) ?? ""]: "fake-gitlab-token-0001" },
    })
    const failure = await failureOf(provider)
    expect(failure.kind).toBe("notSignedIn")
    expect(failure.checked).toEqual({ refused: [], unchecked: [{ target: last, limit: "count" }] })
    expect(failure.message).toContain(last)
    expect(failure.message).toContain("pin the block to it with host or instanceUrl")
    expect(seen.cli).toHaveLength(MAX_HOSTS_PER_SOURCE)
    expect(seen.checks).toEqual([])
  })

  it("asks the CLI for GitLab's hosts only once GitHub's gave no login", async () => {
    const { provider, seen } = await open({
      cliHosts: { github: ["ghes.example.com"], gitlab: ["gitlab.corp.example"] },
      cliTokens: { "github.com": "fake-github-token-0001" },
    })
    expect(await found(provider, [CLI])).toMatchObject({ host: "github.com" })
    expect(seen.hosts).toEqual(["github"])
  })

  it("cuts an instance URL longer than MAX_TARGET_CHARS where it names it, refused or unchecked", async () => {
    const long = (tag: string) => `${`${tag}`.padEnd(60, "x")}.`.repeat(4) + "example"
    const others = [
      "gitlab1.corp.example",
      long("r"),
      "gitlab3.corp.example",
      "gitlab4.corp.example",
      long("u"),
    ]
    const { provider } = await open({
      settings: { providers: "gitlab" },
      cliHosts: { gitlab: others },
      cliTokens: Object.fromEntries(
        ["gitlab.com", ...others].map((host, i) => [host, `fake-revoked-glab-token-${i}`]),
      ),
    })
    const failure = await failureOf(provider)
    const [refused, unchecked] = [`https://${long("r")}`, `https://${long("u")}`]
    const cut = (host: string) => `${host.slice(0, MAX_TARGET_CHARS - 1)}…`
    expect(failure.checked?.refused[2]).toBe(cut(refused))
    expect(failure.checked?.unchecked).toEqual([{ target: cut(unchecked), limit: "count" }])
    expect(failure.message).toContain(cut(refused))
    expect(failure.message).toContain(cut(unchecked))
    for (const host of [refused, unchecked]) expect(failure.message).not.toContain(host)
  })

  it("stops at its 2-minute deadline, and names the hosts it left unchecked, the one it was checking first", async () => {
    const { options, hosts } = refusingHosts(4)
    const { provider, seen } = await open({ ...options, checkTakes: "50 seconds" })
    const timed = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(Effect.result(provider.detect([CLI], NONE)))
        let seconds = 0
        for (; seconds < 600 && fiber.pollUnsafe() === undefined; seconds += 10)
          yield* TestClock.adjust("10 seconds")
        return { result: yield* Fiber.join(fiber), seconds }
      }).pipe(Effect.provide(TestClock.layer())),
    )
    if (timed.result._tag === "Success") throw new Error("detection did not fail")
    const failure = timed.result.failure
    expect(timed.seconds).toBe(120)
    expect(failure.kind).toBe("timedOut")
    expect(failure.message).toContain("2-minute limit")
    expect(failure.message).toContain("pin the block to it with host or instanceUrl")
    expect(failure.checked).toEqual({
      refused: hosts.slice(0, 2),
      unchecked: hosts.slice(2).map((target) => ({ target, limit: "time" })),
    })
    expect(seen.checks).toHaveLength(3)
    for (const host of hosts.slice(2)) expect(failure.message).toContain(host)
  })

  it("sends glab's token over plain http only to a host glab itself reaches over http, asking glab nothing otherwise", async () => {
    const token = "fake-gitlab-token-0001"
    const plain = await open({
      settings: { providers: "gitlab", host: "http://gitlab.com" },
      cliTokens: { "gitlab.com": token },
    })
    expect(
      await found(plain.provider, [CLI], pins({ provider: "gitlab", host: "http://gitlab.com" })),
    ).toBe("none")
    expect(plain.seen.cli).toEqual([])
    expect(plain.seen.checks).toEqual([])
    const corp = await open({
      settings: { providers: "gitlab", host: "http://git.corp.example" },
      cliTokens: { "git.corp.example": token },
      glabConfig: "hosts:\n    git.corp.example:\n        api_protocol: http\n",
    })
    expect(
      await found(
        corp.provider,
        [CLI],
        pins({ provider: "gitlab", host: "http://git.corp.example" }),
      ),
    ).toMatchObject({ source: "cli", host: "http://git.corp.example" })
    expect(corp.seen.checks).toEqual([["gitlab", "http://git.corp.example", token]])
  })

  it("finds a token in a block's values, at the host they name, and not at a host the pin doesn't", async () => {
    const { provider } = await open()
    const source = values("mint", {
      GITHUB_TOKEN: "fake-ghes-token-0001",
      GITHUB_HOST: "ghes.example.com",
    })
    expect(await found(provider, [source])).toMatchObject({
      source: "mint",
      method: "outputs",
      host: "ghes.example.com",
    })
    expect(await found(provider, [source], pins({ provider: "github", host: "github.com" }))).toBe(
      "none",
    )
    expect(
      await found(provider, [values("mint", { GH_TOKEN: "fake-github-token-0001" })]),
    ).toMatchObject({
      host: "github.com",
    })
  })

  it("sends a token in a block's values to the host any of gh's or glab's variables there names, to none when Runbooks can't read it, and else to the public host", async () => {
    const token = "fake-refused-token-0001"
    const corp = "gitlab.corp.example"
    const lab = "http://gitlab.lab.example"
    const cases: ReadonlyArray<{
      readonly provider: GitProvider
      readonly outputs: Record<string, string>
      readonly pin?: string
      readonly sent: ReadonlyArray<string>
    }> = [
      { provider: "github", outputs: { GH_HOST: "acme.ghe.com" }, sent: ["acme.ghe.com"] },
      {
        provider: "github",
        outputs: { GITHUB_HOST: "ghes.example.com", GH_HOST: "acme.ghe.com" },
        sent: ["ghes.example.com"],
      },
      { provider: "github", outputs: { GH_HOST: "acme.ghe.com" }, pin: "github.com", sent: [] },
      { provider: "github", outputs: { GITHUB_HOST: " " }, sent: ["github.com"] },
      { provider: "github", outputs: { GITHUB_TOKEN: ` ${token} ` }, sent: ["github.com"] },
      { provider: "github", outputs: { GITHUB_HOST: "not a host" }, sent: [] },
      {
        provider: "github",
        outputs: { GITHUB_HOST: "not a host" },
        pin: "ghes.example.com",
        sent: [],
      },
      { provider: "gitlab", outputs: { GITLAB_URI: corp }, sent: [`https://${corp}`] },
      { provider: "gitlab", outputs: { GL_HOST: corp }, sent: [`https://${corp}`] },
      { provider: "gitlab", outputs: { GL_HOST: corp }, pin: "gitlab.com", sent: [] },
      { provider: "gitlab", outputs: { GITLAB_HOST: "not a host" }, sent: [] },
      { provider: "gitlab", outputs: { GITLAB_HOST: "not a host" }, pin: corp, sent: [] },
      { provider: "gitlab", outputs: { GITLAB_URI: lab }, sent: [] },
      { provider: "gitlab", outputs: { GITLAB_URI: lab }, pin: lab, sent: [lab] },
      {
        provider: "gitlab",
        outputs: { GITLAB_URI: lab },
        pin: "https://gitlab.lab.example",
        sent: [],
      },
    ]
    const sent = []
    for (const { provider: name, outputs, pin } of cases) {
      const { provider, seen } = await open({
        settings: { providers: name, ...(pin === undefined ? {} : { host: pin }) },
      })
      const source = values("mint", {
        [GIT_PROVIDER_FACTS[name].tokenVariables[0]]: token,
        ...outputs,
      })
      await found(provider, [source], pin === undefined ? NONE : pins({ host: pin }))
      sent.push(seen.checks)
    }
    expect(sent).toEqual(
      cases.map((each) => each.sent.map((host) => [each.provider, host, token] as const)),
    )
  })

  it("sends each source's token only to the host it is bound to at a host picked: values that name none are the public host's, unless the block pins that host", async () => {
    const token = "fake-gitlab-token-0001"
    const corp = "gitlab.corp.example"
    const bare = values("mint", { GITLAB_TOKEN: token })
    const { provider, seen } = await open({
      settings: { providers: "gitlab" },
      environment: { GITLAB_TOKEN: token },
      cliTokens: { "gitlab.com": token },
    })
    expect(await found(provider, [bare, ENV, CLI], pins({ host: corp }))).toBe("none")
    expect(seen.checks).toEqual([])
    expect(seen.cli).toEqual([["gitlab", corp]])
    for (const source of [bare, ENV, CLI])
      expect(await found(provider, [source], pins({ host: "gitlab.com" }))).toMatchObject({
        host: "https://gitlab.com",
      })
    expect(
      await found(
        provider,
        [values("mint", { GITLAB_TOKEN: token, GITLAB_HOST: corp })],
        pins({ host: corp }),
      ),
    ).toMatchObject({ source: "mint", host: `https://${corp}` })
    expect(seen.checks.map(([, host]) => host)).toEqual([
      "https://gitlab.com",
      "https://gitlab.com",
      "https://gitlab.com",
      `https://${corp}`,
    ])
    const pinned = await open({ settings: { providers: "gitlab", host: corp } })
    expect(await found(pinned.provider, [bare], pins({ host: corp }))).toMatchObject({
      source: "mint",
      host: `https://${corp}`,
    })
    const github = await open({ settings: { providers: "github" } })
    expect(
      await found(
        github.provider,
        [values("mint", { GITHUB_TOKEN: "fake-ghes-token-0001" })],
        pins({ host: "ghes.example.com" }),
      ),
    ).toBe("none")
    expect(github.seen.checks).toEqual([])
  })

  it("finds nothing in a block's values that name no token, whatever else they name", async () => {
    const { provider, seen } = await open()

    expect(
      await found(provider, [
        values("mint", {
          GITHUB_HOST: "github.com",
          GITHUB_USER: "octocat",
          GITLAB_HOST: "gitlab.com",
        }),
      ]),
    ).toBe("none")
    expect(seen.checks).toEqual([])
  })

  it("takes no token from a block's values for a GitLab instance over http://, in any case of the scheme, but at the instance the block pins", async () => {
    const token = "fake-gitlab-token-0001"
    for (const host of [
      "http://gitlab.lab.example",
      "HTTP://gitlab.lab.example",
      "hTtP://gitlab.lab.example:8080",
    ]) {
      const { provider, seen } = await open({ settings: { providers: "gitlab" } })
      expect(
        await found(provider, [values("mint", { GITLAB_TOKEN: token, GITLAB_HOST: host })]),
      ).toBe("none")
      expect(seen.checks).toEqual([])
    }
    const lab = "http://gitlab.lab.example"
    const pinned = await open({ settings: { providers: "gitlab", host: lab } })
    expect(
      await found(
        pinned.provider,
        [values("mint", { GITLAB_TOKEN: token, GITLAB_HOST: "HTTP://gitlab.lab.example" })],
        pins({ provider: "gitlab", host: lab }),
      ),
    ).toMatchObject({ source: "mint", host: lab })
    expect(pinned.seen.checks).toEqual([["gitlab", lab, token]])
    const secure = await open({ settings: { providers: "gitlab" } })
    expect(
      await found(secure.provider, [
        values("mint", { GITLAB_TOKEN: token, GITLAB_HOST: "gitlab.lab.example" }),
      ]),
    ).toMatchObject({ source: "mint", host: "https://gitlab.lab.example" })
    expect(secure.seen.checks).toEqual([["gitlab", "https://gitlab.lab.example", token]])
  })

  it("takes no environment token whose host variable names a GitLab instance over http://, in any case, nor sends it to https:// there", async () => {
    const token = "fake-gitlab-token-0001"
    for (const GITLAB_HOST of ["http://gitlab.lab.example", "HTTP://gitlab.lab.example"]) {
      const { provider, seen } = await open({
        settings: { providers: "gitlab" },
        environment: { GITLAB_TOKEN: token, GITLAB_HOST },
      })
      expect(await found(provider, [ENV])).toBe("none")
      expect(
        await found(
          provider,
          [ENV],
          pins({ provider: "gitlab", host: "https://gitlab.lab.example" }),
        ),
      ).toBe("none")
      expect(seen.checks).toEqual([])
    }
    const ci = await open({
      settings: { providers: "gitlab" },
      environment: { CI_GITLAB_TOKEN: token, CI_GITLAB_HOST: "http://gitlab.lab.example" },
    })
    expect(await found(ci.provider, [prefixed("CI_")])).toBe("none")
    expect(ci.seen.checks).toEqual([])
  })

  it("reads each of glab's host variables for that refusal, prefixed or not, the first one set winning", async () => {
    const token = "fake-gitlab-token-0001"
    const lab = "gitlab.lab.example"
    const cases: ReadonlyArray<readonly [Record<string, string>, ResolvedSource]> = [
      [{ GITLAB_TOKEN: token, GITLAB_URI: `http://${lab}` }, ENV],
      [{ GITLAB_TOKEN: token, GL_HOST: `HTTP://${lab}` }, ENV],
      [{ CI_GITLAB_TOKEN: token, CI_GITLAB_URI: `http://${lab}` }, prefixed("CI_")],
      [{ CI_GITLAB_TOKEN: token, CI_GL_HOST: `http://${lab}` }, prefixed("CI_")],
      // glab's precedence: an https GITLAB_HOST names the instance, so an http:// GITLAB_URI under it changes nothing.
      [{ GITLAB_TOKEN: token, GITLAB_HOST: lab, GITLAB_URI: `http://${lab}` }, ENV],
      [{ GITLAB_TOKEN: token, GITLAB_URI: `http://${lab}`, GL_HOST: lab }, ENV],
      [{ GITLAB_TOKEN: token, GL_HOST: lab }, ENV],
      [{ CI_GITLAB_TOKEN: token, CI_GL_HOST: lab }, prefixed("CI_")],
    ]
    const outcomes = []
    for (const [environment, source] of cases) {
      const { provider, seen } = await open({ settings: { providers: "gitlab" }, environment })
      const result = await found(provider, [source])
      outcomes.push([
        typeof result === "object" && "host" in result ? result.host : result,
        seen.checks.length,
      ])
    }
    expect(outcomes).toEqual([
      ["none", 0],
      ["none", 0],
      ["none", 0],
      ["none", 0],
      [`https://${lab}`, 1],
      ["none", 0],
      [`https://${lab}`, 1],
      [`https://${lab}`, 1],
    ])
  })

  it("refuses a source, a pin or a requirement it doesn't have, before reading anything", async () => {
    const { provider, seen } = await open({
      environment: { GITHUB_TOKEN: "fake-github-token-0001" },
    })
    expect(await found(provider, [{ kind: "named", name: "adc" }])).toEqual({
      refused: "invalidParams",
    })
    expect(await found(provider, [ENV], pins({ org: "acme" }))).toEqual({
      refused: "invalidParams",
    })
    expect(await found(provider, [ENV], pins({ provider: "bitbucket" }))).toEqual({
      refused: "invalidParams",
    })
    expect(await found(provider, [ENV], pins({ host: "github.com" }))).toEqual({
      refused: "invalidParams",
    })
    expect(
      await found(provider, [ENV], {
        pins: {},
        requirements: [{ kind: "scopes", scopes: ["repo"] }],
      }),
    ).toEqual({ refused: "invalidParams" })
    expect(seen.checks).toEqual([])
  })
})

describe("the git provider's sign-in", () => {
  it("signs in with a token at the host it is pinned to, and env gives the token, the user and the host", async () => {
    const { provider, seen } = await open()
    const at = pins({ provider: "github", host: "ghes.example.com:8443" })
    expect(await kindOf(signInWith(provider, "pat", { token: " fake-ghes-token-0001 " }, at))).toBe(
      "succeeded",
    )
    expect(seen.checks).toEqual([["github", "ghes.example.com:8443", "fake-ghes-token-0001"]])
    expect(await envOf(provider)).toEqual({
      GITHUB_TOKEN: ["fake-ghes-token-0001", "sensitive", "env"],
      GITHUB_USER: ["hubber", "shown", "env+output"],
      GITHUB_HOST: ["ghes.example.com:8443", "shown", "env+output"],
      GH_HOST: ["ghes.example.com:8443", "shown", "env"],
      GH_ENTERPRISE_TOKEN: ["fake-ghes-token-0001", "sensitive", "env"],
      GIT_PROVIDER: ["github", "shown", "output"],
    })
  })

  it("gives GitLab's token, user and host: bare over https, as glab reads it, and the URL over http", async () => {
    const https = await open({ settings: { providers: "gitlab" } })
    await kindOf(signInWith(https.provider, "pat", { token: "fake-gitlab-token-0001" }))
    expect(await envOf(https.provider)).toEqual({
      GITLAB_TOKEN: ["fake-gitlab-token-0001", "sensitive", "env"],
      GITLAB_USER: ["tanuki", "shown", "env+output"],
      GITLAB_HOST: ["gitlab.com", "shown", "env+output"],
      GIT_PROVIDER: ["gitlab", "shown", "output"],
    })
    const http = await open({ settings: { providers: "gitlab", host: "http://gitlab.local:8080" } })
    await kindOf(
      signInWith(
        http.provider,
        "pat",
        { token: "fake-gitlab-token-0001" },
        pins({ provider: "gitlab", host: "http://gitlab.local:8080" }),
      ),
    )
    expect((await envOf(http.provider)).GITLAB_HOST?.[0]).toBe("http://gitlab.local:8080")
  })

  it("refuses an empty token, a field or method it doesn't have, and a token its host refuses", async () => {
    const { provider, seen } = await open()
    expect(await kindOf(signInWith(provider, "pat", { token: "  " }))).toBe("invalidParams")
    expect(
      await kindOf(signInWith(provider, "pat", { token: "fake-github-token-0001", host: "x" })),
    ).toBe("invalidParams")
    expect(await kindOf(signInWith(provider, "sso", {}))).toBe("invalidParams")
    expect(seen.checks).toEqual([])
    expect(await kindOf(signInWith(provider, "pat", { token: "fake-revoked-token" }))).toBe(
      "accessDenied",
    )
    expect(await run(provider.env)).toMatchObject({ failure: { kind: "notSignedIn" } })
  })

  it("warns of a scope the runbook asks for that the token lacks, and of none it has", async () => {
    const lacking = await open({ settings: { oauthScopes: "repo workflow" }, scopes: ["repo"] })
    const events = await Effect.runPromise(
      Stream.runCollect(signInWith(lacking.provider, "pat", { token: "fake-scoped-token-0001" })),
    )
    const last = [...events].at(-1)
    expect(last?._tag === "SignedIn" ? last.identity.warnings : undefined).toEqual([
      { message: "The token lacks the scope the runbook asks for: workflow." },
    ])
    const enough = await open({ scopes: ["repo", "read:org"] })
    const fine = await Effect.runPromise(
      Stream.runCollect(signInWith(enough.provider, "pat", { token: "fake-scoped-token-0001" })),
    )
    const signedIn = [...fine].at(-1)
    expect(signedIn?._tag === "SignedIn" ? signedIn.identity.warnings : "none").toBeUndefined()
  })

  const oauthTimed = (provider: CredentialProvider, constraints: Constraints = NONE) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          Effect.result(Stream.runCollect(signInWith(provider, "oauth", {}, constraints))),
        )
        let minutes = 0
        for (; minutes < 20 && fiber.pollUnsafe() === undefined; minutes++)
          yield* TestClock.adjust("1 minute")
        return { result: yield* Fiber.join(fiber), minutes }
      }).pipe(Effect.provide(TestClock.layer())),
    )
  const oauth = async (provider: CredentialProvider, constraints: Constraints = NONE) =>
    (await oauthTimed(provider, constraints)).result

  it("shows GitHub's code and page, polls at the interval GitHub asks, slower when told, and signs in when the code is entered", async () => {
    const { provider, seen } = await open({
      polls: [
        { _tag: "Pending" },
        { _tag: "SlowDown" },
        { _tag: "Pending" },
        { _tag: "Granted", token: Redacted.make("fake-github-token-0001") },
      ],
    })
    const result = await oauth(provider)
    if (result._tag === "Failure") throw new Error(result.failure.message)
    expect([...result.success].map((event) => event._tag)).toEqual([
      "OpenUrl",
      "Waiting",
      "SignedIn",
    ])
    expect([...result.success][0]).toEqual({
      _tag: "OpenUrl",
      url: "https://github.com/login/device",
      code: Option.some("ABCD-1234"),
    })
    expect(seen.started).toEqual([["Ov23liDbtds8EmGws3np", ["repo"], "github.com"]])
    const gaps = seen.polls.map((at, index) => at - (seen.polls[index - 1] ?? 0))
    expect(gaps).toEqual([5_000, 5_000, 10_000, 10_000])
    expect((await envOf(provider)).GITHUB_USER?.[0]).toBe("octocat")
  })

  it("polls no faster than every 5 seconds, whatever interval the host gives, and 5 seconds slower when told", async () => {
    const { provider, seen } = await open({
      started: { interval: 0 },
      polls: [
        { _tag: "Pending" },
        { _tag: "SlowDown", interval: 0 },
        { _tag: "Pending" },
        { _tag: "SlowDown", interval: 30 },
        { _tag: "Granted", token: Redacted.make("fake-github-token-0001") },
      ],
    })
    expect(await oauth(provider)).toMatchObject({ _tag: "Success" })
    const gaps = seen.polls.map((at, index) => at - (seen.polls[index - 1] ?? 0))
    expect(gaps).toEqual([5_000, 5_000, 10_000, 10_000, 30_000])
  })

  it("waits for the code no longer than 15 minutes, whatever expiry the host gives", async () => {
    const { provider, seen } = await open({ started: { expiresIn: 1_000_000_000 } })
    expect(await oauth(provider)).toMatchObject({ failure: { kind: "timedOut" } })
    expect(seen.polls).toHaveLength(179)
    expect(seen.polls.at(-1)).toBe(895_000)
  })

  it("polls every 5 seconds when the host's interval, or a slow_down's, is no number", async () => {
    const { provider, seen } = await open({
      started: { interval: Number.NaN },
      polls: [
        { _tag: "Pending" },
        { _tag: "SlowDown", interval: Number.NaN },
        { _tag: "Granted", token: Redacted.make("fake-github-token-0001") },
      ],
    })
    expect(await oauth(provider)).toMatchObject({ _tag: "Success" })
    const gaps = seen.polls.map((at, index) => at - (seen.polls[index - 1] ?? 0))
    expect(gaps).toEqual([5_000, 5_000, 10_000])
  })

  it("waits for the code 15 minutes at most when the host's expiry is no number", async () => {
    const { provider, seen } = await open({ started: { expiresIn: Number.NaN } })
    expect(await oauthTimed(provider)).toMatchObject({
      result: { failure: { kind: "timedOut" } },
      minutes: 15,
    })
    expect(seen.polls).toHaveLength(179)
  })

  it("ends at 15 minutes however long the host asks to wait between polls", async () => {
    const started = await open({ started: { interval: 1e9 } })
    expect(await oauthTimed(started.provider)).toMatchObject({
      result: { failure: { kind: "timedOut" } },
      minutes: 15,
    })
    expect(started.seen.polls).toEqual([])
    const slowed = await open({ polls: [{ _tag: "SlowDown", interval: 1e9 }] })
    expect(await oauthTimed(slowed.provider)).toMatchObject({
      result: { failure: { kind: "timedOut" } },
      minutes: 15,
    })
    expect(slowed.seen.polls).toEqual([5_000])
  })

  it("answers a declined sign-in as accessDenied, and a code that expired as timedOut", async () => {
    const declined = await open({ polls: [{ _tag: "Denied" }] })
    expect(await oauth(declined.provider)).toMatchObject({ failure: { kind: "accessDenied" } })
    const expired = await open({ polls: [{ _tag: "Pending" }, { _tag: "Expired" }] })
    expect(await oauth(expired.provider)).toMatchObject({ failure: { kind: "timedOut" } })
    const silent = await open()
    expect(await oauth(silent.provider)).toMatchObject({ failure: { kind: "timedOut" } })
  })

  it("asks an enterprise host's own OAuth app for the scopes named, and refuses a host with none, and GitLab", async () => {
    const { provider, seen } = await open({
      settings: { "oauthClientId:ghes.example.com": "Iv1.ghes", oauthScopes: "repo read:org" },
      polls: [{ _tag: "Granted", token: Redacted.make("fake-ghes-token-0001") }],
    })
    await oauth(provider, pins({ provider: "github", host: "ghes.example.com" }))
    expect(seen.started).toEqual([["Iv1.ghes", ["repo", "read:org"], "ghes.example.com"]])
    expect(
      await kindOf(
        signInWith(provider, "oauth", {}, pins({ provider: "github", host: "other.example.com" })),
      ),
    ).toBe("invalidParams")
    expect(await kindOf(signInWith(provider, "oauth", {}, pins({ provider: "gitlab" })))).toBe(
      "invalidParams",
    )
  })
})

describe("the git provider's targets and login", () => {
  it("lists the providers offered, then the hosts it knows under one, the default, the environment's and the CLI's, each with where it found it", async () => {
    const { provider } = await open({
      environment: { GH_HOST: "acme.ghe.com", GITLAB_HOST: "gitlab.corp.example" },
      cliHosts: {
        github: ["github.com", "ghes.example.com", "ACME.ghe.com"],
        gitlab: ["gitlab.corp.example"],
      },
    })
    expect(
      await Effect.runPromise(provider.targets("provider", Option.none(), Option.none())),
    ).toEqual([
      { id: "github", name: "GitHub" },
      { id: "gitlab", name: "GitLab" },
    ])
    expect(
      await Effect.runPromise(provider.targets("host", Option.some("github"), Option.none())),
    ).toEqual([
      { id: "github.com", name: "github.com", foundIn: ["gh"] },
      { id: "acme.ghe.com", name: "acme.ghe.com", foundIn: ["env", "gh"], default: true },
      { id: "ghes.example.com", name: "ghes.example.com", foundIn: ["gh"] },
    ])
    expect(
      await Effect.runPromise(provider.targets("host", Option.some("gitlab"), Option.none())),
    ).toEqual([
      { id: "https://gitlab.com", name: "gitlab.com" },
      {
        id: "https://gitlab.corp.example",
        name: "gitlab.corp.example",
        foundIn: ["env", "glab"],
        default: true,
      },
    ])
    expect(await run(provider.targets("host", Option.none(), Option.none()))).toMatchObject({
      failure: { kind: "invalidParams" },
    })
    expect(await run(provider.targets("org", Option.none(), Option.none()))).toMatchObject({
      failure: { kind: "invalidParams" },
    })
  })

  const listing = async (under: GitProvider, options: Options) =>
    (
      await Effect.runPromise(
        (await open(options)).provider.targets("host", Option.some(under), Option.none()),
      )
    ).map((host) => [host.name, host.foundIn ?? [], host.default === true] as const)

  it("marks the host the picker starts on: the environment's, else the CLI's own default, else the public host", async () => {
    expect(await listing("gitlab", {})).toEqual([["gitlab.com", [], true]])
    expect(await listing("github", {})).toEqual([["github.com", [], true]])
    expect(
      await listing("gitlab", {
        cliHosts: { gitlab: ["gitlab.corp.example"] },
        cliDefaultHost: { gitlab: "gitlab.corp.example" },
      }),
    ).toEqual([
      ["gitlab.com", [], false],
      ["gitlab.corp.example", ["glab"], true],
    ])
    expect(
      await listing("gitlab", {
        cliHosts: { gitlab: ["gitlab.com", "gitlab.corp.example"] },
        cliDefaultHost: { gitlab: "gitlab.com" },
      }),
    ).toEqual([
      ["gitlab.com", ["glab"], true],
      ["gitlab.corp.example", ["glab"], false],
    ])
    expect(
      await listing("gitlab", {
        environment: { GITLAB_HOST: "gitlab.env.example" },
        cliHosts: { gitlab: ["gitlab.corp.example"] },
        cliDefaultHost: { gitlab: "gitlab.corp.example" },
      }),
    ).toEqual([
      ["gitlab.com", [], false],
      ["gitlab.env.example", ["env"], true],
      ["gitlab.corp.example", ["glab"], false],
    ])
    expect(
      await listing("github", {
        environment: { GH_HOST: "ghes.example.com" },
        cliHosts: { github: ["github.com"] },
      }),
    ).toEqual([
      ["github.com", ["gh"], false],
      ["ghes.example.com", ["env"], true],
    ])
    expect(
      await listing("github", {
        environment: { GITHUB_HOST: "ghes.example.com" },
        cliHosts: { github: ["github.com"] },
        cliDefaultHost: { github: "github.com" },
      }),
    ).toEqual([
      ["github.com", ["gh"], false],
      ["ghes.example.com", ["env"], true],
    ])
    expect(
      await listing("github", {
        environment: { GH_HOST: "acme.ghe.com", GITHUB_HOST: "ghes.example.com" },
      }),
    ).toEqual([
      ["github.com", [], false],
      ["ghes.example.com", ["env"], true],
      ["acme.ghe.com", ["env"], false],
    ])
    expect(
      await listing("gitlab", { cliDefaultHost: { gitlab: "gitlab.unlisted.example" } }),
    ).toEqual([["gitlab.com", [], true]])
    expect(
      await listing("gitlab", {
        cliHosts: { gitlab: ["gitlab.corp.example"] },
        cliDefaultHost: { gitlab: "not a host" },
      }),
    ).toEqual([
      ["gitlab.com", [], true],
      ["gitlab.corp.example", ["glab"], false],
    ])
  })

  it("lists the host a GITLAB_HOST over http:// names as the https one it is signed in at, badged env and the default", async () => {
    expect(
      await listing("gitlab", { environment: { GITLAB_HOST: "http://gitlab.plain.example" } }),
    ).toEqual([
      ["gitlab.com", [], false],
      ["gitlab.plain.example", ["env"], true],
    ])
  })

  it("refuses a token typed in for an http:// instance the CLI lists, as for one typed, sending it nowhere, and signs in at one only where the block pins it", async () => {
    const plain = "http://gitlab.plain.example"
    const token = "fake-gitlab-token-0001"
    const listed = await open({ settings: { providers: "gitlab" }, cliHosts: { gitlab: [plain] } })
    expect(await listing("gitlab", { cliHosts: { gitlab: [plain] } })).toContainEqual([
      "http://gitlab.plain.example",
      ["glab"],
      false,
    ])
    const result = await run(
      Stream.runDrain(
        signInWith(listed.provider, "pat", { token }, pins({ provider: "gitlab", host: plain })),
      ),
    )
    if (result._tag === "Success")
      throw new Error("signed in at an http:// instance the block did not pin")
    expect(result.failure.kind).toBe("invalidParams")
    expect(result.failure.message).toBe(
      "http://gitlab.plain.example is an http:// instance, and Runbooks sends a token you type in only over https://. The runbook's author can pin an http:// instance with instanceUrl and allowPlainHttp.",
    )
    expect(Bun.inspect(result.failure)).not.toContain(token)
    expect(listed.seen.checks).toEqual([])
    const pinned = await open({ settings: { providers: "gitlab", host: plain } })
    expect(
      await kindOf(
        signInWith(pinned.provider, "pat", { token }, pins({ provider: "gitlab", host: plain })),
      ),
    ).toBe("succeeded")
    expect(pinned.seen.checks).toEqual([["gitlab", plain, token]])
  })

  it("lists only the pinned host", async () => {
    const { provider } = await open({
      settings: { providers: "gitlab", host: "https://gitlab.corp.example" },
    })
    expect(
      await Effect.runPromise(provider.targets("host", Option.some("gitlab"), Option.none())),
    ).toEqual([{ id: "https://gitlab.corp.example", name: "gitlab.corp.example" }])
  })

  it("selects the login's own targets, refuses others, and drops the login on sign-out", async () => {
    const { provider } = await open()
    expect(await run(provider.select({ provider: "github" }))).toMatchObject({
      failure: { kind: "notSignedIn" },
    })
    await kindOf(signInWith(provider, "pat", { token: "fake-github-token-0001" }))
    expect(await run(provider.select({ provider: "github", host: "github.com" }))).toMatchObject({
      success: { principal: "octocat" },
    })
    expect(await run(provider.select({ host: "ghes.example.com" }))).toMatchObject({
      failure: { kind: "pinMismatch" },
    })
    await Effect.runPromise(provider.signOut)
    expect(await run(provider.env)).toMatchObject({ failure: { kind: "notSignedIn" } })
  })

  it("names a login's host whole, as long as DNS allows, when it refuses another target", async () => {
    const host = `${"x".repeat(62)}.`.repeat(4) + "e"
    const { provider } = await open({ settings: { providers: "gitlab" } })
    const at = pins({ provider: "gitlab", host: `https://${host}` })
    expect(await kindOf(signInWith(provider, "pat", { token: "fake-gitlab-token-0001" }, at))).toBe(
      "succeeded",
    )
    const result = await run(provider.select({ host: "https://gitlab.com" }))
    if (result._tag === "Success") throw new Error("select took another host")
    expect(host).toHaveLength(MAX_TARGET_CHARS)
    expect(result.failure.message).toBe(`The login is for GitLab at ${host}.`)
  })
})

describe("a host typed at the host level", () => {
  const typed = (provider: CredentialProvider, under: GitProvider, text: string) =>
    run(provider.targets("host", Option.some(under), Option.some(text)))
  const hostOf = async (provider: CredentialProvider, under: GitProvider, text: string) => {
    const answer = await typed(provider, under, text)
    if (answer._tag === "Failure") throw new Error(`${text}: ${answer.failure.message}`)
    const [only, ...more] = answer.success
    if (only === undefined || more.length > 0) throw new Error(`${text}: not one host`)
    return only
  }
  const signedInAt = async (
    provider: CredentialProvider,
    under: GitProvider,
    text: string,
    token: string,
  ) =>
    kindOf(
      signInWith(
        provider,
        "pat",
        { token },
        pins({ provider: under, host: (await hostOf(provider, under, text)).id }),
      ),
    )

  it("is offered as Other instance… with an example of the providers' hosts", async () => {
    const levelOf = async (settings: Record<string, string>) =>
      (await Effect.runPromise((await open({ settings })).provider.describe)).levels[1]?.typed
    expect([
      await levelOf({}),
      await levelOf({ providers: "github" }),
      await levelOf({ providers: "gitlab" }),
    ]).toEqual([
      { label: "Other instance…", placeholder: "git.example.com" },
      { label: "Other instance…", placeholder: "github.example.com" },
      { label: "Other instance…", placeholder: "gitlab.example.com" },
    ])
  })

  it("names the one host it is, normalized as a host pin is, a GitHub one over https whatever it is written with, asking no host and no CLI", async () => {
    const { provider, seen } = await open({
      environment: {
        GITHUB_TOKEN: "fake-github-token-0001",
        GITLAB_TOKEN: "fake-gitlab-token-0001",
      },
      cliTokens: { "github.com": "fake-github-token-0001", "gitlab.com": "fake-gitlab-token-0001" },
      cliHosts: { github: ["github.com"], gitlab: ["gitlab.com"] },
    })
    const cases = [
      ["github", "GHES.Example.com", { id: "ghes.example.com", name: "ghes.example.com" }],
      ["github", "https://acme.ghe.com/org/repo", { id: "acme.ghe.com", name: "acme.ghe.com" }],
      ["github", "http://ghes.example.com", { id: "ghes.example.com", name: "ghes.example.com" }],
      ["gitlab", "gitlab.acme.dev", { id: "https://gitlab.acme.dev", name: "gitlab.acme.dev" }],
      [
        "gitlab",
        "https://gitlab.internal:8443/group",
        { id: "https://gitlab.internal:8443", name: "gitlab.internal:8443" },
      ],
    ] as const
    for (const [under, text, host] of cases) {
      expect(await hostOf(provider, under, text)).toEqual(host)
      expect(normalizeHost(under, text)).toBe(host.id)
    }
    expect(seen).toEqual({ checks: [], polls: [], started: [], cli: [], hosts: [] })
  })

  it("refuses what is not a host, in the props check's words and quoting none of it, a GitLab instance over http://, a typed provider, and one at a pinned host, as invalidParams", async () => {
    const { provider, seen } = await open()
    const pasted = "glpat-SECRET0000000000 oops"
    const OVER_HTTP =
      "Runbooks sends a typed host's token only over https://. The runbook's author can pin an http:// instance with instanceUrl and allowPlainHttp."
    const refusals = [
      await typed(provider, "github", pasted),
      await typed(provider, "gitlab", "ftp://gitlab.acme.dev"),
      await typed(provider, "gitlab", "https://user@gitlab.acme.dev"),
      await typed(provider, "gitlab", "http://gitlab.internal:8080/group"),
      await typed(provider, "gitlab", "HTTP://Gitlab.Internal"),
      await run(provider.targets("provider", Option.none(), Option.some("bitbucket"))),
      await typed(
        (await open({ settings: { providers: "github", host: "ghes.example.com" } })).provider,
        "github",
        "ghes.other.dev",
      ),
    ].map((answer) =>
      answer._tag === "Failure" ? [answer.failure.kind, answer.failure.message] : "taken",
    )
    expect(refusals).toEqual([
      [
        "invalidParams",
        "That looks like a token, not a GitHub host, such as github.com, acme.ghe.com or github.example.com. Paste a token under Personal Access Token.",
      ],
      ["invalidParams", "That is not a GitLab host or instance URL, such as gitlab.example.com."],
      ["invalidParams", "That is not a GitLab host or instance URL, such as gitlab.example.com."],
      ["invalidParams", OVER_HTTP],
      ["invalidParams", OVER_HTTP],
      ["invalidParams", "Only a host can be typed: choose GitHub or GitLab."],
      ["invalidParams", "The block pins its host, so no other can be typed."],
    ])
    expect(JSON.stringify(refusals)).not.toContain("SECRET")
    expect(JSON.stringify(refusals).toLowerCase()).not.toContain("gitlab.internal")
    expect(refusals.filter((r) => JSON.stringify(r).includes("instanceUrl"))).toEqual([
      ["invalidParams", OVER_HTTP],
      ["invalidParams", OVER_HTTP],
    ])
    expect(seen.checks).toEqual([])
  })

  it("refuses a token pasted as a host, a dotless host but localhost, and one over DNS's limits, quoting none of it", async () => {
    const { provider, seen } = await open()
    // Built here, so no secret scanner reads a token in the source.
    const GLPAT = `glpat-${"Abcde01234".repeat(2)}`
    const HEX = "0123456789abcdef".repeat(4)
    const LONG_LABEL = `${"a".repeat(64)}.example.com`
    const cases = [
      ["github", "ghp_" + "a".repeat(36)],
      ["gitlab", GLPAT],
      ["gitlab", `https://${GLPAT}`],
      ["gitlab", HEX],
      ["gitlab", HEX.slice(0, 32)],
      ["github", "ghes"],
      ["gitlab", "https://gitlab:8443"],
      ["github", LONG_LABEL],
      ["gitlab", `${"a.".repeat(125)}example`],
    ] as const
    const refusals = await Promise.all(
      cases.map(async ([under, text]) => {
        const answer = await typed(provider, under, text)
        return answer._tag === "Failure" ? answer.failure.kind : "taken"
      }),
    )
    expect(refusals).toEqual(cases.map(() => "invalidParams"))
    const said = await Promise.all(
      cases.map(async ([under, text]) => {
        const answer = await typed(provider, under, text)
        return answer._tag === "Failure" ? answer.failure.message : ""
      }),
    )
    for (const [, text] of cases) expect(said.join("\n")).not.toContain(text)
    const NOT_GITHUB = "not a GitHub host, such as github.com, acme.ghe.com or github.example.com"
    const NOT_GITLAB = "not a GitLab host or instance URL, such as gitlab.example.com"
    const TOKEN = ". Paste a token under Personal Access Token."
    const DOTLESS = ": a host typed here has a dot in its name, or is localhost."
    expect(said).toEqual([
      `That looks like a token, ${NOT_GITHUB}${TOKEN}`,
      `That looks like a token, ${NOT_GITLAB}${TOKEN}`,
      `That looks like a token, ${NOT_GITLAB}${TOKEN}`,
      `That is ${NOT_GITLAB}.`,
      `That is ${NOT_GITLAB}${DOTLESS}`,
      `That is ${NOT_GITHUB}${DOTLESS}`,
      `That is ${NOT_GITLAB}${DOTLESS}`,
      `That is ${NOT_GITHUB}.`,
      `That is ${NOT_GITLAB}.`,
    ])
    expect([
      await hostOf(provider, "github", "localhost:8443"),
      await hostOf(provider, "gitlab", "https://localhost:8443"),
      await hostOf(provider, "gitlab", "https://[fd00::1]"),
    ]).toEqual([
      { id: "localhost:8443", name: "localhost:8443" },
      { id: "https://localhost:8443", name: "localhost:8443" },
      { id: "https://[fd00::1]", name: "[fd00::1]" },
    ])
    expect(seen.checks).toEqual([])
  })

  it("never gets an environment token that belongs to another host: only the token typed for it goes there", async () => {
    const { provider, seen } = await open({
      settings: { providers: "gitlab" },
      environment: {
        GITLAB_TOKEN: "fake-gitlab-token-0001",
        GITLAB_ACCESS_TOKEN: "fake-github-token-0001",
      },
    })
    expect(await found(provider, [ENV], NONE)).toMatchObject({ host: "https://gitlab.com" })
    expect(await signedInAt(provider, "gitlab", "gitlab.acme.dev", "fake-scoped-token-0001")).toBe(
      "succeeded",
    )
    expect(seen.checks).toEqual([
      ["gitlab", "https://gitlab.com", "fake-gitlab-token-0001"],
      ["gitlab", "https://gitlab.acme.dev", "fake-scoped-token-0001"],
    ])
    expect(await envOf(provider)).toMatchObject({
      GITLAB_TOKEN: ["fake-scoped-token-0001", "sensitive", "env"],
      GITLAB_HOST: ["gitlab.acme.dev", "shown", "env+output"],
    })
  })

  it("never gets gh's or glab's token for another host: only the token typed for it goes there", async () => {
    const { provider, seen } = await open({
      cliTokens: { "github.com": "fake-github-token-0001", "gitlab.com": "fake-gitlab-token-0001" },
      cliHosts: { github: ["github.com"], gitlab: ["gitlab.com"] },
    })
    expect(await found(provider, [CLI], pins({ provider: "gitlab" }))).toMatchObject({
      host: "https://gitlab.com",
    })
    expect(await signedInAt(provider, "gitlab", "gitlab.com", "fake-scoped-token-0001")).toBe(
      "succeeded",
    )
    expect(await signedInAt(provider, "gitlab", "gitlab.acme.dev", "fake-scoped-token-0001")).toBe(
      "succeeded",
    )
    expect(await signedInAt(provider, "github", "ghes.acme.dev", "fake-ghes-token-0001")).toBe(
      "succeeded",
    )
    expect(seen.cli).toEqual([["gitlab", "gitlab.com"]])
    expect(seen.checks).toEqual([
      ["gitlab", "https://gitlab.com", "fake-gitlab-token-0001"],
      ["gitlab", "https://gitlab.com", "fake-scoped-token-0001"],
      ["gitlab", "https://gitlab.acme.dev", "fake-scoped-token-0001"],
      ["github", "ghes.acme.dev", "fake-ghes-token-0001"],
    ])
  })

  it("signs in with GitHub there only with that host's own OAuth app, else refuses before any device flow", async () => {
    const firstOf = async (settings: Record<string, string>) => {
      const { provider, seen } = await open({ settings })
      const at = pins({
        provider: "github",
        host: (await hostOf(provider, "github", "ghes.acme.dev")).id,
      })
      const first = await run(
        Stream.runCollect(Stream.take(signInWith(provider, "oauth", {}, at), 1)),
      )
      return {
        first:
          first._tag === "Failure"
            ? [first.failure.kind, first.failure.message]
            : first.success.map((e) => e._tag),
        started: seen.started,
      }
    }
    expect(await firstOf({ "oauthClientId:ghes.acme.dev": "Iv1.own" })).toEqual({
      first: ["OpenUrl"],
      started: [["Iv1.own", ["repo"], "ghes.acme.dev"]],
    })
    const refused = {
      first: [
        "invalidParams",
        "Sign-in with GitHub isn't set up for ghes.acme.dev: it needs the client ID of an OAuth app registered on that instance, and the block's oauthClientId gives none for ghes.acme.dev. Use a personal access token instead, or run: gh auth login --hostname ghes.acme.dev",
      ],
      started: [],
    }
    expect(await firstOf({ "oauthClientId:ghes.other.dev": "Iv1.other" })).toEqual(refused)
    expect(await firstOf({ "oauthClientId:github.com": "Iv1.dotcom" })).toEqual(refused)
    expect(await firstOf({})).toEqual(refused)
  })

  it("is the host a resumed session finds its login at again, from the block's own values, with the token typed for it", async () => {
    const before = await open({ settings: { providers: "gitlab" } })
    await signedInAt(before.provider, "gitlab", "gitlab.acme.dev", "fake-scoped-token-0001")
    const saved = Object.fromEntries(
      Object.entries(await envOf(before.provider)).map(([name, [value]]) => [name, value ?? ""]),
    )
    const after = await open({
      settings: { providers: "gitlab" },
      environment: { GITLAB_TOKEN: "fake-gitlab-token-0001" },
    })
    expect(await found(after.provider, [values("git", saved)], NONE)).toEqual({
      source: "git",
      method: "outputs",
      provider: "gitlab",
      host: "https://gitlab.acme.dev",
      principal: "scoped",
    })
    expect(after.seen.checks).toEqual([
      ["gitlab", "https://gitlab.acme.dev", "fake-scoped-token-0001"],
    ])
  })
})

describe("runbooks test's git provider, at face value", () => {
  it("takes RUNBOOKS_GITHUB_TOKEN first for github.com, and names no user", async () => {
    const { provider } = await open({
      faceValue: true,
      environment: {
        RUNBOOKS_GITHUB_TOKEN: "fake-ci-token-0001",
        GITHUB_TOKEN: "fake-github-token-0001",
      },
    })
    expect(await found(provider, [ENV])).toEqual({
      source: "env",
      method: "env",
      provider: "github",
      host: "github.com",
      principal: "the token in RUNBOOKS_GITHUB_TOKEN",
    })
    expect(await envOf(provider)).toEqual({
      GITHUB_TOKEN: ["fake-ci-token-0001", "sensitive", "env"],
      GITHUB_HOST: ["github.com", "shown", "env+output"],
      GH_HOST: ["github.com", "shown", "env"],
      GIT_PROVIDER: ["github", "shown", "output"],
    })
  })

  it("names a login by where its token came from: a variable, the token typed in, a block's outputs", async () => {
    const { provider } = await open({
      faceValue: true,
      environment: { CI_GITLAB_TOKEN: "fake-gitlab-token-0001" },
      settings: { providers: "gitlab" },
    })
    expect(await found(provider, [prefixed("CI_")])).toMatchObject({
      principal: "the token in CI_GITLAB_TOKEN",
    })
    for (const name of ["GITHUB_TOKEN", "GH_TOKEN"]) {
      const github = await open({
        faceValue: true,
        environment: { [name]: "fake-github-token-0001" },
      })
      expect(await found(github.provider, [ENV])).toMatchObject({
        provider: "github",
        principal: `the token in ${name}`,
      })
    }
    const minted = {
      kind: "values" as const,
      from: "mint",
      values: { GITLAB_TOKEN: { value: Redacted.make("fake-gitlab-token-0001"), secret: true } },
    }
    expect(await found(provider, [minted])).toMatchObject({
      principal: "the token in mint's outputs",
    })
    await kindOf(signInWith(provider, "pat", { token: "fake-gitlab-token-0001" }))
    expect(await run(provider.select({ provider: "gitlab" }))).toMatchObject({
      success: { principal: "the token typed in" },
    })
  })

  it("reads no CLI, and Sign in with GitHub can't start", async () => {
    const { provider } = await open({ faceValue: true })
    expect(await found(provider, [CLI])).toBe("none")
    const info = await Effect.runPromise(provider.describe)
    expect(info.methods[0]?.unavailable).toMatchObject({
      kind: "notConfigured",
      message: "tokens are taken at face value here, with no browser. Use a personal access token.",
    })
    expect(await kindOf(signInWith(provider, "oauth", {}))).toBe("invalidParams")
  })
})
