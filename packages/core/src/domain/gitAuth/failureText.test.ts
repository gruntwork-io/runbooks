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
  SPLIT_KINDS,
  splitsProblemWith,
} from "../../test-utils/secretLeaks.ts"
import { testFileSystem } from "../../test-utils/TestFileSystem.ts"
import { makeRecordingSpawner } from "../../test-utils/TestSpawner.ts"
import { gitCredentialProvider } from "./live.ts"
import { MinPollSeconds } from "./provider.ts"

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
  readonly github?: GitHubClientShape
  readonly gitlab?: GitLabClientShape
}) =>
  Effect.runPromise(
    Effect.scoped(Effect.flatMap(gitCredentialProvider, (construct) => construct(config))).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(GitHubClient, clients.github ?? ({} as unknown as GitHubClientShape)),
          Layer.succeed(GitLabClient, clients.gitlab ?? ({} as unknown as GitLabClientShape)),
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

/** What a host answers that the provider quotes. */
interface Answer {
  readonly label: string
  readonly status: number
  readonly tls?: true
  readonly rateLimited?: true
  /** The function that writes the provider's message for this answer, with its file. */
  readonly writtenBy: string
}

/** The function that writes the provider's message for a refusal, with its file. */
const REFUSAL_OF = "refusalOf (packages/core/src/domain/gitAuth/live.ts)"

/** A bad request, a missing page, no gateway, a certificate it can't trust, and a rate limit. */
const ANSWERS: ReadonlyArray<Answer> = [
  { label: "400", status: 400, writtenBy: REFUSAL_OF },
  { label: "404", status: 404, writtenBy: REFUSAL_OF },
  { label: "502", status: 502, writtenBy: REFUSAL_OF },
  {
    label: "a certificate it can't trust",
    status: 0,
    tls: true,
    writtenBy: "certificateFailureText (packages/core/src/domain/vcs/forge-failure.ts)",
  },
  {
    label: "a rate limit",
    status: 429,
    rateLimited: true,
    writtenBy: "rateLimitText (packages/core/src/domain/vcs/forge-failure.ts)",
  },
]

/** The error's fields for `answer`, whose message is `message`. */
const fieldsOf = (answer: Answer, message: string) => ({
  status: answer.status,
  message,
  ...(answer.tls === true && { kind: "tls" as const }),
  ...(answer.rateLimited === true && { rateLimited: true, retryAfterMillis: 12 * 60_000 }),
})

/** The error a GitHub sign-in with its device flow ends with, when the host answers a poll with `message`, and the device code is `deviceCode`. */
const deviceFlowError = async (answer: Answer, message: string, deviceCode: string) => {
  const provider = await opened({
    github: {
      startOAuthDeviceFlow: () =>
        Effect.succeed({
          deviceCode,
          userCode: "ABCD-1234",
          verificationUri: "https://github.com/login/device",
          interval: 0,
          expiresIn: 900,
        }),
      pollOAuthToken: () => Effect.fail(new GitHubApiError(fieldsOf(answer, message))),
    } as unknown as GitHubClientShape,
  })
  const result = await Effect.runPromise(
    Effect.result(
      Stream.runDrain(
        provider.signIn("oauth", {}, { pins: { provider: "github" }, requirements: [] }),
      ),
    ).pipe(Effect.provide(Layer.succeed(MinPollSeconds, 0))),
  )
  return result._tag === "Failure" ? Option.some(result.failure) : Option.none()
}

/**
 * The first leak in a sign-in's error, when the host's message is `hidden`'s
 * text, which holds the secret it was sent: the token a check sends to
 * each host, and the device code a poll sends to GitHub.
 */
const firstLeakInSignInErrors = async (hidden: Hidden): Promise<Leak | undefined> => {
  for (const answer of ANSWERS) {
    for (const at of ["github", "gitlab"] as const) {
      const provider = await opened({
        github: github(new GitHubApiError(fieldsOf(answer, hidden.text))),
        gitlab: gitlab(new GitLabApiError(fieldsOf(answer, hidden.text))),
      })
      const error = Option.getOrThrow(await signInError(provider, at, hidden.token))
      const leak = firstLeak(error.message, hidden.secrets)
      if (leak !== undefined)
        return {
          ...leak,
          at: `${at}'s check of a token, answering ${answer.label}`,
          writtenBy: answer.writtenBy,
        }
    }
    const polled = Option.getOrThrow(await deviceFlowError(answer, hidden.text, hidden.token))
    const leak = firstLeak(polled.message, hidden.secrets)
    if (leak !== undefined)
      return {
        ...leak,
        at: `github's poll of a device code, answering ${answer.label}`,
        writtenBy: answer.writtenBy,
      }
  }
  return undefined
}

/**
 * How long a kind's test may take, which grows with its characters: for each
 * one, the provider signs in with every answer, at each host and in a poll.
 * CI ran it at 1.2 to about 1.8 ms a character, so the 4,037 other invisible
 * characters took more than bun's default of 5 s on a loaded runner. 10 ms a
 * character, about 5 times the worst, and no less than that default.
 */
const timeoutOf = (kind: (typeof SPLIT_KINDS)[number]): number =>
  Math.max(5_000, kind.codePoints.length * 10)

const expectNone = (problem: string | undefined): void => {
  if (problem !== undefined) throw new Error(problem)
}

describe("the git credential provider's sign-in error", () => {
  for (const hidden of SCRUBBERS.gitCredentialProvider.cases)
    it(`leaves no run of a secret that is ${hidden.how}, in a host's answer to a check or a poll`, async () => {
      expectNone(
        problemWith("gitCredentialProvider", hidden, await firstLeakInSignInErrors(hidden)),
      )
    })

  // Its length is set by the kind's characters, as many sign-ins each: `timeoutOf`.
  for (const kind of SPLIT_KINDS)
    it(
      `leaves no run of a secret split by ${kind.title}`,
      async () => {
        expectNone(await splitsProblemWith("gitCredentialProvider", kind, firstLeakInSignInErrors))
      },
      timeoutOf(kind),
    )
})
