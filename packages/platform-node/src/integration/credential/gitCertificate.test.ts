/**
 * GitAuth's in-process `git` provider, with the real GitHub client, against
 * a host whose certificate no authority this process trusts: a stand-in on
 * 127.0.0.1 serving the committed test CA's leaf, which only the tests that
 * add the CA trust. What the person reads is the real fetch's failure, as
 * the client classifies it and the provider words it.
 */
import { afterAll, describe, expect, it } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { Effect, Layer, Option, Redacted, Stream } from "effect"
import { gitCredentialProvider } from "@runbooks/core/domain/gitAuth/live"
import { Environment } from "@runbooks/core/services/Environment"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { GitHubClient } from "@runbooks/core/services/GitHubClient"
import { GitLabClient } from "@runbooks/core/services/GitLabClient"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { makeRecordingSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { makeGitHubHttpClient } from "../../layers/GitHubHttpClient.ts"
import { makeGitLabHttpClient } from "../../layers/GitLabHttpClient.ts"

const FIXTURES = path.resolve(import.meta.dir, "../../../../../test/fixtures/tls")

/** GitHub's API on 127.0.0.1, with a leaf the test CA issued: it would take any token. */
const standIn = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  tls: {
    key: fs.readFileSync(path.join(FIXTURES, "localhost-key.pem")),
    cert: fs.readFileSync(path.join(FIXTURES, "localhost-cert.pem")),
  },
  fetch: () => Response.json({ login: "octocat" }),
})

afterAll(() => {
  void standIn.stop(true)
})

describe("the app's git provider, at a host whose certificate is untrusted", () => {
  it("says the authority isn't trusted and how to add it, then quotes the TLS error with its code", async () => {
    const origin = standIn.url.origin
    const failure = await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(gitCredentialProvider, (construct) =>
          construct({
            stateDir: "/state/s1/git",
            environment: new Map(),
            caBundleFile: Option.none(),
            proxy: Option.none(),
            settings: {},
          }),
        ).pipe(
          Effect.flatMap((provider) =>
            Stream.runDrain(
              provider.signIn(
                "pat",
                { token: Redacted.make("fake-github-token-0001") },
                { pins: { provider: "github" }, requirements: [] },
              ),
            ),
          ),
          Effect.flip,
        ),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(
              GitHubClient,
              makeGitHubHttpClient((host) => ({ host, web: origin, api: `${origin}/api` })),
            ),
            Layer.succeed(
              GitLabClient,
              makeGitLabHttpClient(() => origin),
            ),
            makeRecordingSpawner(() => ({ lines: [], exitCode: 1 })).layer,
            Layer.succeed(FileSystem, testFileSystem({}, ["/home/app"])),
            Layer.succeed(Environment, {
              get: () => Effect.succeed(undefined),
              getAll: () => Effect.succeed({}),
              platform: "linux",
            }),
          ),
        ),
      ),
    )
    expect(failure.kind).toBe("tlsError")
    expect(failure.message).toStartWith(
      "GitHub at github.com: its certificate isn't signed by an authority Runbooks trusts. Add your organization's CA certificate with Custom CA Certificate…",
    )
    expect(failure.message).toEndWith(
      "Error: unable to verify the first certificate (UNABLE_TO_VERIFY_LEAF_SIGNATURE)",
    )
  })
})
