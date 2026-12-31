import { describe, it } from "bun:test"
import { Effect, Layer, Option, Redacted, Stream } from "effect"
import type { ProviderConfig } from "../../credential/provider.ts"
import {
  type ForgeFailure,
  GitHubApiError,
  GitLabApiError,
  RetryAfterMillis,
} from "../../errors/index.ts"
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

interface Answer {
  readonly label: string
  readonly status: number
  readonly tls?: true
  readonly rateLimited?: true
  readonly answer?: "unusable" | "neverAsked"
  readonly writtenBy: string
}

const REFUSAL_OF = "refusalOf (packages/core/src/domain/gitAuth/live.ts)"

const ANSWERS: ReadonlyArray<Answer> = [
  { label: "400", status: 400, writtenBy: REFUSAL_OF },
  { label: "404", status: 404, writtenBy: REFUSAL_OF },
  { label: "502", status: 502, writtenBy: REFUSAL_OF },
  { label: "an answer it can't use", status: 200, answer: "unusable", writtenBy: REFUSAL_OF },
  { label: "a request never sent", status: 0, answer: "neverAsked", writtenBy: REFUSAL_OF },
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

const failureOf = (answer: Answer, message: string): ForgeFailure => {
  if (answer.tls === true) return { status: 0, message, kind: "tls" }
  if (answer.answer === "unusable") return { status: answer.status, message, answer: "unusable" }
  if (answer.answer === "neverAsked") return { status: 0, message, answer: "neverAsked" }
  return {
    status: answer.status,
    message,
    ...(answer.rateLimited === true && {
      rateLimited: true,
      retryAfterMillis: RetryAfterMillis.make(12 * 60_000),
    }),
  }
}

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
      pollOAuthToken: () => Effect.fail(new GitHubApiError(failureOf(answer, message))),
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

const firstLeakInSignInErrors = async (hidden: Hidden): Promise<Leak | undefined> => {
  for (const answer of ANSWERS) {
    for (const at of ["github", "gitlab"] as const) {
      const provider = await opened({
        github: github(new GitHubApiError(failureOf(answer, hidden.text))),
        gitlab: gitlab(new GitLabApiError(failureOf(answer, hidden.text))),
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

const SPLIT_KIND_TIMEOUT_MILLIS = 60_000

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

  // The 4,037 other invisible characters take about 1.2 s on a laptop, and over 5 s on CI.
  for (const kind of SPLIT_KINDS)
    it(
      `leaves no run of a secret split by ${kind.title}`,
      async () => {
        expectNone(await splitsProblemWith("gitCredentialProvider", kind, firstLeakInSignInErrors))
      },
      SPLIT_KIND_TIMEOUT_MILLIS,
    )
})
