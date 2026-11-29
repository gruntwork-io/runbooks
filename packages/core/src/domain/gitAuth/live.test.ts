import { describe, expect, it } from "bun:test"
import { Effect, Layer, Option, Redacted, Stream } from "effect"
import type { ProviderConfig } from "../../credential/provider.ts"
import { GitHubApiError, GitLabApiError } from "../../errors/index.ts"
import { Environment } from "../../services/Environment.ts"
import { FileSystem } from "../../services/FileSystem.ts"
import { GitHubClient, type GitHubClientShape } from "../../services/GitHubClient.ts"
import { GitLabClient, type GitLabClientShape } from "../../services/GitLabClient.ts"
import { testFileSystem } from "../../test-utils/TestFileSystem.ts"
import { makeRecordingSpawner } from "../../test-utils/TestSpawner.ts"
import { gitCredentialProvider } from "./live.ts"

// The app's git provider over clients of the test's own: what each host's
// answer means for the block, and that gh runs with the provider's
// environment. The real clients over a stand-in are in
// packages/platform-node/src/integration/credential/git.test.ts.

/** A GitHub client whose validation answers `answer`; the rest is never called. */
const github = (
  answer: Effect.Effect<{ readonly user: { readonly login: string } }, GitHubApiError>,
) => ({ validateToken: () => answer }) as unknown as GitHubClientShape
const gitlab = (
  answer: Effect.Effect<{ readonly user: { readonly login: string } }, GitLabApiError>,
) => ({ validateToken: () => answer }) as unknown as GitLabClientShape

const config = (environment: Record<string, string> = {}): ProviderConfig => ({
  stateDir: "/state/s1/git",
  environment: new Map(
    Object.entries(environment).map(([name, value]) => [name, Redacted.make(value)]),
  ),
  caBundleFile: Option.none(),
  proxy: Option.none(),
  settings: {},
})

const opened = (
  clients: { readonly github?: GitHubClientShape; readonly gitlab?: GitLabClientShape },
  environment: Record<string, string> = {},
  spawner = makeRecordingSpawner(() => ({ lines: [], exitCode: 1 })),
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(gitCredentialProvider, (construct) => construct(config(environment))),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(
            GitHubClient,
            clients.github ?? github(Effect.succeed({ user: { login: "octocat" } })),
          ),
          Layer.succeed(
            GitLabClient,
            clients.gitlab ?? gitlab(Effect.succeed({ user: { login: "tanuki" } })),
          ),
          spawner.layer,
          Layer.succeed(FileSystem, testFileSystem({}, ["/home/app"])),
          Layer.succeed(Environment, {
            get: (key) => Effect.succeed(key === "GITHUB_TOKEN" ? "fake-app-token" : undefined),
            getAll: () => Effect.succeed({ GITHUB_TOKEN: "fake-app-token", PATH: "/app/bin" }),
            platform: "linux",
          }),
        ),
      ),
    ),
  )

/** The kind a token sign-in at `provider`'s default host ends with. */
const signInKind = async (
  provider: Awaited<ReturnType<typeof opened>>,
  at: "github" | "gitlab",
) => {
  const result = await Effect.runPromise(
    Effect.result(
      Stream.runDrain(
        provider.signIn(
          "pat",
          { token: Redacted.make("fake-token-0001") },
          { pins: { provider: at }, requirements: [] },
        ),
      ),
    ),
  )
  return result._tag === "Failure" ? result.failure.kind : "succeeded"
}

describe("the app's git provider", () => {
  it("answers a token the host refuses as accessDenied, a TLS failure as tlsError, no answer as network, a bad host as invalidParams", async () => {
    const answers = [
      [new GitHubApiError({ status: 401, message: "Bad credentials" }), "accessDenied"],
      [new GitHubApiError({ status: 403, message: "Forbidden" }), "accessDenied"],
      [
        new GitHubApiError({ status: 0, message: "self-signed certificate", kind: "tls" }),
        "tlsError",
      ],
      [new GitHubApiError({ status: 0, message: "unknown CA", kind: "server-cert" }), "tlsError"],
      [new GitHubApiError({ status: 0, message: "ECONNREFUSED", kind: "network" }), "network"],
      [new GitHubApiError({ status: 502, message: "Bad Gateway" }), "network"],
      [new GitHubApiError({ status: 400, message: "invalid GitHub host" }), "invalidParams"],
      [new GitHubApiError({ status: 404, message: "Not Found" }), "internal"],
    ] as const
    const kinds = []
    for (const [error] of answers)
      kinds.push(await signInKind(await opened({ github: github(Effect.fail(error)) }), "github"))
    expect(kinds).toEqual(answers.map(([, kind]) => kind))
    const gitlabRefused = await opened({
      gitlab: gitlab(Effect.fail(new GitLabApiError({ status: 401, message: "401 Unauthorized" }))),
    })
    expect(await signInKind(gitlabRefused, "gitlab")).toBe("accessDenied")
  })

  it("takes the expiry a host gives as the login's, and refuses one that has passed", async () => {
    const later = await opened({
      github: github(
        Effect.succeed({ user: { login: "octocat" }, expiresAt: "2999-01-01T00:00:00.000Z" }),
      ),
    })
    expect(await signInKind(later, "github")).toBe("succeeded")
    const env = await Effect.runPromise(later.env)
    expect(Option.map(env.expiresAt, (at) => at.epochMilliseconds)).toEqual(
      Option.some(Date.parse("2999-01-01T00:00:00.000Z")),
    )
    const past = await opened({
      github: github(
        Effect.succeed({ user: { login: "octocat" }, expiresAt: "2001-01-01T00:00:00.000Z" }),
      ),
    })
    expect(await signInKind(past, "github")).toBe("expired")
  })

  it("reads no RUNBOOKS_GITHUB_TOKEN, which only runbooks test takes as a login", async () => {
    const provider = await opened({}, { RUNBOOKS_GITHUB_TOKEN: "fake-ci-token-0001" })
    const found = await Effect.runPromise(
      provider.detect([{ kind: "env", prefix: Option.none() }], { pins: {}, requirements: [] }),
    )
    expect(found).toEqual(Option.none())
  })

  it("sends glab's gitlab.com token to http://gitlab.com never: glab isn't asked, and nothing is checked", async () => {
    const spawner = makeRecordingSpawner((command, args) =>
      command === "glab" && args.slice(0, 3).join(" ") === "config get token"
        ? { lines: [{ line: "fake-glab-token-0001", source: "stdout" }], exitCode: 0 }
        : { lines: [], exitCode: 1 },
    )
    const checked: Array<string | undefined> = []
    const client = {
      validateToken: (_token: string, host?: string) => {
        checked.push(host)
        return Effect.succeed({ user: { login: "tanuki" } })
      },
    } as unknown as GitLabClientShape
    const provider = await opened({ gitlab: client }, { HOME: "/home/person" }, spawner)
    const found = await Effect.runPromise(
      provider.detect([{ kind: "named", name: "cli" }], {
        pins: { provider: "gitlab", host: "http://gitlab.com" },
        requirements: [],
      }),
    )
    expect(found).toEqual(Option.none())
    expect(spawner.calls).toEqual([])
    expect(checked).toEqual([])
  })

  it("runs gh with the provider's environment, without its token variables, and never the app's own", async () => {
    const spawner = makeRecordingSpawner((command, args) =>
      command === "gh" && args.join(" ") === "auth token --hostname github.com"
        ? { lines: [{ line: "fake-cli-token-0001", source: "stdout" }], exitCode: 0 }
        : { lines: [], exitCode: 1 },
    )
    const provider = await opened(
      {},
      { PATH: "/usr/bin", HOME: "/home/person", GITHUB_TOKEN: "fake-env-token-0001" },
      spawner,
    )
    const found = await Effect.runPromise(
      provider.detect([{ kind: "named", name: "cli" }], {
        pins: { provider: "github", host: "github.com" },
        requirements: [],
      }),
    )
    expect(Option.map(found, (each) => each.source)).toEqual(Option.some("cli"))
    const [call] = spawner.calls
    expect(call?.env?.PATH).toBe("/usr/bin")
    expect(call?.env?.HOME).toBe("/home/person")
    expect(call?.env?.GITHUB_TOKEN).toBeUndefined()
    expect(JSON.stringify(spawner.calls)).not.toContain("fake-app-token")
    expect(JSON.stringify(spawner.calls)).not.toContain("/app/bin")
  })
})
