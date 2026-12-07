/**
 * The credential contract suite against GitAuth's in-process `git`
 * provider, as the app builds it (`gitCredentialProvider`): the real GitHub
 * and GitLab HTTP clients, sending every request to a local stand-in for
 * GitHub, GitLab and GitHub's device flow instead of the hosts, and gh's
 * login answered by a test spawner. No real token, no network: the stand-in
 * listens on 127.0.0.1, and the offline cases get one that never answers.
 *
 * The account group has no pinMismatch case: a git sign-in is made at the
 * provider and host it is pinned to, as the contract suite's doc says.
 */
import { afterAll } from "bun:test"
import { Effect, Layer, Option } from "effect"
import { withInProcess } from "@runbooks/core/credential/inProcess"
import { CredentialError } from "@runbooks/blocks-core/contract"
import { CredentialProviders, type ProviderConfig } from "@runbooks/core/credential/provider"
import { gitCredentialProvider } from "@runbooks/core/domain/gitAuth/live"
import { MinPollSeconds } from "@runbooks/core/domain/gitAuth/provider"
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

/** The tokens the stand-in takes, and who each is. */
const USERS: Readonly<Record<string, string>> = {
  "fake-github-token-0001": "octocat",
  "fake-ghes-token-0001": "hubber",
  "fake-gitlab-token-0001": "tanuki",
  "fake-granted-token-0001": "octocat",
  "fake-cli-token-0001": "octocat",
}
/** A token the stand-in takes, and says has expired. */
const EXPIRED = "fake-expired-token-0001"

const json = (body: unknown, headers: Record<string, string> = {}) =>
  Response.json(body, { headers })

const tokenOf = (request: Request) =>
  (request.headers.get("authorization") ?? request.headers.get("private-token") ?? "").replace(
    /^(Bearer|token) /,
    "",
  )

/**
 * GitHub's API and device flow under /github/<host>/, and GitLab's API under
 * /gitlab/<host>/, for any host: each answers as the real one does for the
 * calls the provider makes.
 */
const standIn = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request) => {
    const url = new URL(request.url)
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
    if (/^\/github\/[^/]+\/api\/user$/.test(url.pathname)) {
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

/** A stand-in that takes each request and never answers: the offline cases' network. */
const silent = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => new Promise<Response>(() => {}),
})

afterAll(() => {
  void standIn.stop(true)
  void silent.stop(true)
})

/** The app's git provider, its clients sending each host's requests to `origin`. */
const served = (origin: string) =>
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
            api: `${origin}/github/${host}/api`,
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

const open = async (reach: Reach) => {
  const files = testFileSystem({}, ["/home/contract"])
  const origin = (reach === "offline" ? silent : standIn).url.origin
  const config: ProviderConfig = {
    stateDir: "/state/s1/git",
    environment: new Map(),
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
  // A token checked against a host that never answers.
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
        sources: [{ kind: "env", prefix: "CORP_" }],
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
          { kind: "env", prefix: "NONE_" },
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
