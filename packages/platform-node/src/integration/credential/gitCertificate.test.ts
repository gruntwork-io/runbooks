/**
 * GitAuth's in-process `git` provider, with the real GitHub client, against
 * a host whose certificate no authority this process trusts: a stand-in on
 * 127.0.0.1 serving the committed test CA's leaf, which only the tests that
 * add the CA trust. What the person reads is the real fetch's failure, as
 * the client classifies it and the provider words it: as `runbooks mcp`
 * runs it, with no SystemTrust, and as the app does, with a stub of main's.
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
import { SystemTrust, type SystemTrustShape } from "@runbooks/core/services/SystemTrust"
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

/** The words GitAuth's provider gives for a sign-in at the stand-in, with `trust` where main gives it. */
const signInFailure = (trust?: SystemTrustShape) => {
  const origin = standIn.url.origin
  return Effect.runPromise(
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
          trust === undefined ? Layer.empty : Layer.succeed(SystemTrust, trust),
        ),
      ),
    ),
  )
}

describe("GitAuth's git provider, at a host whose certificate is untrusted", () => {
  it("in `runbooks test` and `runbooks mcp` (no SystemTrust): says to set NODE_EXTRA_CA_CERTS, then quotes the TLS error with its code", async () => {
    const failure = await signInFailure()
    expect(failure.kind).toBe("tlsError")
    expect(failure.message).toStartWith(
      "GitHub at github.com: its certificate isn't signed by an authority Runbooks trusts.",
    )
    expect(failure.message).toContain(
      "Set NODE_EXTRA_CA_CERTS to your organization's CA certificate file, then run it again.",
    )
    expect(failure.message).toEndWith(
      "Error: unable to verify the first certificate (UNABLE_TO_VERIFY_LEAF_SIGNATURE)",
    )
  })

  it("in the app: reads the store again once, tries again, then names the Custom CA setting and the trust store", async () => {
    let reads = 0
    const failure = await signInFailure({
      reread: Effect.sync(() => {
        reads += 1
        return Option.none()
      }),
      caBundleFile: Effect.succeedNone,
    })
    expect(reads).toBe(1)
    expect(failure.kind).toBe("tlsError")
    expect(failure.message).toStartWith(
      "GitHub at github.com: its certificate isn't signed by an authority Runbooks trusts. Add your organization's CA certificate with Custom CA Certificate…, in the Runbooks menu on macOS or the Help menu on Windows and Linux, or install it in the system's trust store, then Check again or sign in again.",
    )
    expect(failure.message).toEndWith(
      "Error: unable to verify the first certificate (UNABLE_TO_VERIFY_LEAF_SIGNATURE)",
    )
  })
})
