import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import {
  GitError,
  GitHubApiError,
  GitLabApiError,
  MAX_RETRY_AFTER_MILLIS,
  RenderError,
  RetryAfterMillis,
} from "./index.ts"

const message = "refused"

describe("a forge's failure", () => {
  it("has a transport kind only where no answer came, and a wait only within its bounds", () => {
    const wait = RetryAfterMillis.make(60_000)
    for (const Failed of [GitHubApiError, GitLabApiError]) {
      expect(new Failed({ status: 0, message, kind: "tls" }).kind).toBe("tls")
      expect(new Failed({ status: 429, message, retryAfterMillis: wait }).status).toBe(429)
      // @ts-expect-error
      expect(new Failed({ status: 401, message, kind: "tls" }).status).toBe(401)
      // @ts-expect-error
      expect(new Failed({ status: 429, message, retryAfterMillis: 60_000 }).status).toBe(429)
    }
  })

  it("asks for a wait of more than 0 and at most a day", () => {
    const takes = Schema.is(RetryAfterMillis)
    expect([1, MAX_RETRY_AFTER_MILLIS].map((millis) => takes(millis))).toEqual([true, true])
    expect([0, -1, MAX_RETRY_AFTER_MILLIS + 1, Number.NaN].map((millis) => takes(millis))).toEqual([
      false,
      false,
      false,
      false,
    ])
  })
})

describe("a failure Runbooks makes itself", () => {
  it("has exit code 1 when Runbooks stopped git, and how long a render it stopped had", () => {
    const git = { command: "git clone", stderr: "Runbooks stopped git." }
    expect(new GitError({ ...git, exitCode: 1, stoppedByRunbooks: true }).exitCode).toBe(1)
    // @ts-expect-error
    expect(new GitError({ ...git, exitCode: 128, stoppedByRunbooks: true }).exitCode).toBe(128)
    expect(new RenderError({ message, tookTooLong: true, millis: 5_000 }).millis).toBe(5_000)
    // @ts-expect-error
    expect(new RenderError({ message, tookTooLong: true }).millis).toBeUndefined()
  })
})
