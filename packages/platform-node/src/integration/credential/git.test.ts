import { EnvPrefix } from "@runbooks/blocks-core/given"
import { afterAll, expect, it } from "bun:test"
import { Effect, Exit, Layer, Option, Redacted, Stream } from "effect"
import { withInProcess } from "@runbooks/core/credential/inProcess"
import { CredentialError } from "@runbooks/blocks-core/contract"
import { CredentialProviders, type ProviderConfig } from "@runbooks/core/credential/provider"
import { gitCredentialProvider } from "@runbooks/core/domain/gitAuth/live"
import { MinPollSeconds } from "@runbooks/core/domain/gitAuth/provider"
import { githubEndpoints } from "@runbooks/core/domain/git/github-host"
import { Environment } from "@runbooks/core/services/Environment"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { GitHubClient } from "@runbooks/core/services/GitHubClient"
import { GitLabClient } from "@runbooks/core/services/GitLabClient"
import {
  type ContractScenarios,
  credentialProviderContract,
  type Reach,
} from "@runbooks/core/test-utils/credentialProviderContract"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { makeGitHubHttpClient } from "../../layers/GitHubHttpClient.ts"
import { makeGitLabHttpClient } from "../../layers/GitLabHttpClient.ts"
import { blackhole } from "./offline.ts"

const USERS: Readonly<Record<string, string>> = {
  "fake-github-token-0001": "octocat",
  "fake-ghes-token-0001": "hubber",
  "fake-gitlab-token-0001": "tanuki",
  "fake-granted-token-0001": "octocat",
  "fake-cli-token-0001": "octocat",
  "fake-typed-token-0001": "hubber",
}
const EXPIRED = "fake-expired-token-0001"

const json = (body: unknown, headers: Record<string, string> = {}) =>
  Response.json(body, { headers })

const tokenOf = (request: Request) =>
  (request.headers.get("authorization") ?? request.headers.get("private-token") ?? "").replace(
    /^(Bearer|token) /,
    "",
  )

const sent: Array<readonly [string, string | null]> = []
const standIn = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request) => {
    const url = new URL(request.url)
    sent.push([`${url.pathname}${url.search}`, request.headers.get("authorization")])
    const token = tokenOf(request)
    const user = USERS[token] ?? (token === EXPIRED ? "expired" : undefined)
    if (/^\/github\/[^/]+\/login\/device\/code$/.test(url.pathname))
      return json({
        device_code: "fake-device-code",
        user_code: "ABCD-1234",
        verification_uri: "https://github.com/login/device",
        interval: 0,
        expires_in: 900,
      })
    if (/^\/github\/[^/]+\/login\/oauth\/access_token$/.test(url.pathname))
      return json({ access_token: "fake-granted-token-0001", token_type: "bearer", scope: "repo" })
    if (/^\/github\/[^/]+\/api(\/v3)?\/user$/.test(url.pathname)) {
      if (user === undefined)
        return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 })
      return json(
        { login: user, name: user },
        {
          "x-oauth-scopes": "repo, read:org",
          ...(token === EXPIRED
            ? { "github-authentication-token-expiration": "2020-01-01 00:00:00 UTC" }
            : {}),
        },
      )
    }
    if (/^\/gitlab\/[^/]+\/api\/v4\/user$/.test(url.pathname))
      return user === undefined
        ? new Response(JSON.stringify({ message: "401 Unauthorized" }), { status: 401 })
        : json({ id: 1, username: user, name: user })
    if (/^\/gitlab\/[^/]+\/api\/v4\/personal_access_tokens\/self$/.test(url.pathname))
      return json({ scopes: ["api"], expires_at: null })
    return new Response(null, { status: 404 })
  },
})

const silent = await blackhole()

afterAll(() => {
  void standIn.stop(true)
  return silent.close()
})

const served = (origin: string, apiPathOf: (host: string) => string = () => "/api") =>
  withInProcess(
    { git: gitCredentialProvider },
    Layer.succeed(CredentialProviders, {
      open: (provider) =>
        Effect.fail(
          new CredentialError({ kind: "providerFailed", message: `no ${provider} here` }),
        ),
    }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          GitHubClient,
          makeGitHubHttpClient((host) => ({
            host,
            web: `${origin}/github/${host}`,
            api: `${origin}/github/${host}${apiPathOf(host)}`,
          })),
        ),
        Layer.succeed(
          GitLabClient,
          makeGitLabHttpClient((instance) => `${origin}/gitlab/${new URL(instance).host}`),
        ),
        makeTestSpawner([
          {
            command: "gh",
            args: ["auth", "token", "--hostname", "github.com"],
            outputLines: ["fake-cli-token-0001"],
            exitCode: 0,
          },
        ]),
        Layer.succeed(Environment, {
          get: () => Effect.succeed(undefined),
          getAll: () => Effect.succeed({}),
          platform: "linux",
        }),
      ),
    ),
  )

const NAMED_HOSTS = [
  ["GH_HOST", Redacted.make("ghes.example.com")],
  ["GITLAB_HOST", Redacted.make("gitlab.corp.example")],
] as const

const open = async (reach: Reach) => {
  const files = testFileSystem({}, ["/home/contract"])
  const origin = reach === "offline" ? silent.url : standIn.url.origin
  const config: ProviderConfig = {
    stateDir: "/state/s1/git",
    environment: new Map(reach === "offline" ? NAMED_HOSTS : []),
    caBundleFile: Option.none(),
    proxy: Option.none(),
    settings: {},
  }
  return {
    // The stand-in answers at once, so the sign-in polls without waiting GitHub's 5 seconds.
    layer: Layer.mergeAll(
      served(origin),
      Layer.succeed(FileSystem, files),
      Layer.succeed(MinPollSeconds, 0),
    ).pipe(Layer.provide(Layer.succeed(FileSystem, files))),
    provider: "git",
    config,
    release: async () => {},
  }
}

const GITHUB = { provider: "github", host: "github.com" }

const SCENARIOS: ContractScenarios = {
  invalidSignIns: [
    { method: "pat", fields: {} },
    { method: "pat", fields: { token: "fake-github-token-0001", host: "github.com" } },
    { method: "oauth", fields: {}, pins: { provider: "gitlab" } },
    { method: "pat", fields: { token: "fake-github-token-0001" }, pins: { provider: "bitbucket" } },
  ],
  waitingSignIn: { method: "pat", fields: { token: "fake-github-token-0001" }, pins: GITHUB },
  account: {
    signIn: { method: "pat", fields: { token: "fake-github-token-0001" }, pins: GITHUB },
    expired: { method: "pat", fields: { token: EXPIRED }, pins: GITHUB },
    secretNames: ["GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITLAB_TOKEN"],
    signIns: [
      {
        name: "an enterprise server's token",
        method: "pat",
        fields: { token: "fake-ghes-token-0001" },
        pins: { provider: "github", host: "ghes.example.com" },
      },
      {
        name: "a token for a self-hosted GitLab",
        method: "pat",
        fields: { token: "fake-gitlab-token-0001" },
        pins: { provider: "gitlab", host: "https://gitlab.corp.example" },
      },
      { name: "GitHub's device flow", method: "oauth", fields: {}, pins: GITHUB },
    ],
    detections: [
      {
        name: "GITHUB_TOKEN in the environment",
        sources: [{ kind: "env" }],
        environment: { GITHUB_TOKEN: "fake-github-token-0001" },
        expect: { source: "env", method: "env" },
      },
      {
        name: "an enterprise token gh's variables bind to its server",
        sources: [{ kind: "env" }],
        environment: { GH_ENTERPRISE_TOKEN: "fake-ghes-token-0001", GH_HOST: "ghes.example.com" },
        expect: { source: "env", method: "env" },
      },
      {
        name: "a GitLab token under a prefix, for the instance it names",
        sources: [{ kind: "env", prefix: EnvPrefix.make("CORP_") }],
        environment: {
          CORP_GITLAB_TOKEN: "fake-gitlab-token-0001",
          CORP_GITLAB_HOST: "gitlab.corp.example",
        },
        pins: { provider: "gitlab" },
        expect: { source: "env", method: "env" },
      },
      {
        name: "gh's login",
        sources: [{ kind: "named", name: "cli" }],
        pins: GITHUB,
        expect: { source: "cli", method: "cli" },
      },
      {
        name: "a block's outputs, after a source with none",
        sources: [
          { kind: "env", prefix: EnvPrefix.make("NONE_") },
          {
            kind: "values",
            from: "mint",
            values: { GITHUB_TOKEN: { value: "fake-github-token-0001", secret: true } },
          },
        ],
        expect: { source: "mint", method: "outputs" },
      },
    ],
  },
}

credentialProviderContract("git, in process, over stand-ins for GitHub and GitLab", {
  scenarios: SCENARIOS,
  open,
})

it("sends a token typed for a host to that host, at its own API paths, and nowhere else, whatever tokens the environment holds", async () => {
  const files = Layer.succeed(FileSystem, testFileSystem({}, ["/home/contract"]))
  const environment = [
    ["GITHUB_TOKEN", "fake-github-token-0001"],
    ["GH_TOKEN", "fake-gh-token-0001"],
    ["GH_ENTERPRISE_TOKEN", "fake-ghes-token-0001"],
    ["GITLAB_TOKEN", "fake-gitlab-token-0001"],
  ] as const
  const signIn = (provider: string, host: string) =>
    Effect.gen(function* () {
      const git = yield* (yield* CredentialProviders).open("git", {
        stateDir: "/state/s1/git",
        environment: new Map(environment.map(([name, token]) => [name, Redacted.make(token)])),
        caBundleFile: Option.none(),
        proxy: Option.none(),
        settings: {},
      })
      yield* Stream.runDrain(
        git.signIn(
          "pat",
          { token: Redacted.make("fake-typed-token-0001") },
          { pins: { provider, host }, requirements: [] },
        ),
      )
    }).pipe(
      Effect.scoped,
      Effect.provide(
        served(standIn.url.origin, (at) => new URL(githubEndpoints(at).api).pathname).pipe(
          Layer.provide(files),
        ),
      ),
    )
  sent.length = 0
  const github = await Effect.runPromiseExit(signIn("github", "ghes.typed.example"))
  const gitlab = await Effect.runPromiseExit(signIn("gitlab", "https://gitlab.typed.example"))
  const bearer = "Bearer fake-typed-token-0001"
  expect(sent).toEqual([
    ["/github/ghes.typed.example/api/v3/user", bearer],
    ["/gitlab/gitlab.typed.example/api/v4/user", bearer],
    ["/gitlab/gitlab.typed.example/oauth/token/info", bearer],
    ["/gitlab/gitlab.typed.example/api/v4/personal_access_tokens/self", bearer],
  ])
  expect([github, gitlab].map(Exit.isSuccess)).toEqual([true, true])
})
