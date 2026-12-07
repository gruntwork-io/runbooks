import { describe, it } from "bun:test"
import { Effect, Layer, Option, Redacted, Stream } from "effect"
import type { ProviderConfig } from "../../credential/provider.ts"
import { GitHubApiError, GitLabApiError } from "../../errors/index.ts"
import { Environment } from "../../services/Environment.ts"
import { FileSystem } from "../../services/FileSystem.ts"
import { GitHubClient, type GitHubClientShape } from "../../services/GitHubClient.ts"
import { GitLabClient, type GitLabClientShape } from "../../services/GitLabClient.ts"
import {
  firstLeak,
  type Hidden,
  type Leak,
  problemWith,
  SCRUBBERS,
  splitsProblemWith,
} from "../../test-utils/secretLeaks.ts"
import { testFileSystem } from "../../test-utils/TestFileSystem.ts"
import { makeRecordingSpawner } from "../../test-utils/TestSpawner.ts"
import { gitCredentialProvider } from "./live.ts"

// The git credential provider's sign-in error leaves no run of 8 characters
// of the token the host was sent, whichever way the host's answer holds it:
// the answer reaches the person in the error's message (a sign-in block's
// view, the engine's errors and its logs). The forms of the token and what is
// known to leak are in test-utils/secretLeaks.ts, as for the scrubbers in
// vcs/secretScrubbers.test.ts, which the answer goes through.
//
// The provider that signs in with no call to a host, faceValueGitCredentialProvider,
// has no host's answer to quote, so it has no failure text and is not here.

/** A GitHub client whose validation fails with `error`; the rest is never called. */
const github = (error: GitHubApiError) =>
  ({ validateToken: () => Effect.fail(error) }) as unknown as GitHubClientShape
const gitlab = (error: GitLabApiError) =>
  ({ validateToken: () => Effect.fail(error) }) as unknown as GitLabClientShape

const config: ProviderConfig = {
  stateDir: "/state/s1/git",
  environment: new Map(),
  caBundleFile: Option.none(),
  proxy: Option.none(),
  settings: {},
}

const opened = (clients: {
  readonly github: GitHubClientShape
  readonly gitlab: GitLabClientShape
}) =>
  Effect.runPromise(
    Effect.scoped(Effect.flatMap(gitCredentialProvider, (construct) => construct(config))).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(GitHubClient, clients.github),
          Layer.succeed(GitLabClient, clients.gitlab),
          makeRecordingSpawner(() => ({ lines: [], exitCode: 1 })).layer,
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

/** The error a token sign-in at `provider`'s default host ends with, if any. */
const signInError = async (
  provider: Awaited<ReturnType<typeof opened>>,
  at: "github" | "gitlab",
  token: string,
) => {
  const result = await Effect.runPromise(
    Effect.result(
      Stream.runDrain(
        provider.signIn(
          "pat",
          { token: Redacted.make(token) },
          { pins: { provider: at }, requirements: [] },
        ),
      ),
    ),
  )
  return result._tag === "Failure" ? Option.some(result.failure) : Option.none()
}

/** The answers a host gives that the provider quotes: a bad request, a missing page, no gateway, and a certificate it can't trust. */
const ANSWERS = [
  { status: 400, tls: false },
  { status: 404, tls: false },
  { status: 502, tls: false },
  { status: 0, tls: true },
] as const

/**
 * The first leak in the sign-in error for each host and answer, when the
 * host's message is `hidden`'s text, which holds the token it was sent.
 */
const firstLeakInSignInErrors = async (hidden: Hidden): Promise<Leak | undefined> => {
  for (const { status, tls } of ANSWERS)
    for (const at of ["github", "gitlab"] as const) {
      const message = hidden.text
      const provider = await opened({
        github: github(
          new GitHubApiError({ status, message, ...(tls && { kind: "tls" as const }) }),
        ),
        gitlab: gitlab(
          new GitLabApiError({ status, message, ...(tls && { kind: "tls" as const }) }),
        ),
      })
      const error = Option.getOrThrow(await signInError(provider, at, hidden.token))
      const leak = firstLeak(error.message, hidden.secrets)
      if (leak !== undefined)
        return { ...leak, at: `${at} answering ${status}${tls ? " (tls)" : ""}` }
    }
  return undefined
}

const expectNone = (problem: string | undefined): void => {
  if (problem !== undefined) throw new Error(problem)
}

describe("the git credential provider's sign-in error", () => {
  for (const hidden of SCRUBBERS.gitCredentialProvider.cases)
    it(`leaves no run of a token that is ${hidden.how}, in a host's answer to a check of it`, async () => {
      expectNone(
        problemWith("gitCredentialProvider", hidden, await firstLeakInSignInErrors(hidden)),
      )
    })

  it("leaves no run of a token split by a character a reader doesn't see", async () => {
    expectNone(await splitsProblemWith("gitCredentialProvider", firstLeakInSignInErrors))
  })
})
