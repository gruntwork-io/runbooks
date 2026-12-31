import { describe, expect, it } from "bun:test"
import { Effect, Option } from "effect"
import {
  type ForgeFailure,
  GitHubApiError,
  GitLabApiError,
  RetryAfterMillis,
} from "../../errors/index.ts"
import type { ForgeApiError } from "../../services/ForgeClient.ts"
import type { SystemTrustShape } from "../../services/SystemTrust.ts"
import {
  certificateFailureText,
  lookupFailureText,
  rateLimitText,
  withTrustReread,
} from "./forge-failure.ts"

const failing = (error: ForgeApiError) => {
  const calls = { count: 0 }
  const call = Effect.suspend(() => {
    calls.count += 1
    return Effect.fail(error)
  })
  return { calls, call }
}

const reading = (notRead: Option.Option<{ readonly message: string }>) => {
  const reads = { count: 0 }
  const trust: SystemTrustShape = {
    reread: Effect.sync(() => {
      reads.count += 1
      return notRead
    }),
    caBundleFile: Effect.succeedNone,
  }
  return { reads, trust }
}

const failureOf = <A>(effect: Effect.Effect<A, ForgeApiError>) =>
  Effect.runPromise(Effect.flip(effect))

describe("withTrustReread", () => {
  it("reads the store and tries again for an untrusted chain alone: never for a wrong certificate, a network failure or a refusal", async () => {
    for (const error of [
      new GitHubApiError({ status: 0, message: "certificate has expired", kind: "server-cert" }),
      new GitHubApiError({ status: 0, message: "getaddrinfo ENOTFOUND h", kind: "network" }),
      new GitHubApiError({ status: 401, message: "Bad credentials" }),
    ]) {
      const { calls, call } = failing(error)
      const { reads, trust } = reading(Option.none())
      expect(await failureOf(withTrustReread(Option.some(trust), call))).toBe(error)
      expect({ calls: calls.count, reads: reads.count }).toEqual({ calls: 1, reads: 0 })
    }
  })

  it("tries an untrusted chain once more after a read, and gives the second failure as it is", async () => {
    const error = new GitLabApiError({ status: 0, message: "self-signed", kind: "tls" })
    const { calls, call } = failing(error)
    const { reads, trust } = reading(Option.none())
    expect(await failureOf(withTrustReread(Option.some(trust), call))).toBe(error)
    expect({ calls: calls.count, reads: reads.count }).toEqual({ calls: 2, reads: 1 })
  })

  it("doesn't try again when the read failed, and keeps the error's host with why", async () => {
    for (const error of [
      new GitHubApiError({ status: 0, message: "self-signed", kind: "tls" }),
      new GitLabApiError({ status: 0, message: "self-signed", kind: "tls" }),
    ]) {
      const { calls, call } = failing(error)
      const { trust } = reading(Option.some({ message: "the read didn't finish in time" }))
      const failure = await failureOf(withTrustReread(Option.some(trust), call))
      const { _tag, status, message, kind, trustNotRead } = failure
      expect({ _tag, status, message, kind, trustNotRead }).toEqual({
        _tag: error._tag,
        status: 0,
        message: "self-signed",
        kind: "tls",
        trustNotRead: "the read didn't finish in time",
      })
      expect(calls.count).toBe(1)
    }
  })

  it("gives the second try's own failure when it fails another way, such as a refused token", async () => {
    const untrusted = new GitHubApiError({ status: 0, message: "self-signed", kind: "tls" })
    const refused = new GitHubApiError({ status: 401, message: "Bad credentials" })
    let calls = 0
    const call = Effect.suspend(() => {
      calls += 1
      return Effect.fail(calls === 1 ? untrusted : refused)
    })
    const { reads, trust } = reading(Option.none())
    expect(await failureOf(withTrustReread(Option.some(trust), call))).toBe(refused)
    expect({ calls, reads: reads.count }).toEqual({ calls: 2, reads: 1 })
  })

  it("is the call alone where nothing reads the store again", async () => {
    const error = new GitHubApiError({ status: 0, message: "self-signed", kind: "tls" })
    const { calls, call } = failing(error)
    expect(await failureOf(withTrustReread(Option.none(), call))).toBe(error)
    expect(calls.count).toBe(1)
  })
})

describe("rateLimitText", () => {
  const TOKEN = "ghp_0123456789abcdefghijklmnopqrstuvwxyzAB"

  it("says to wait for a rate limit, with what didn't happen, never to sign in again, and is undefined for any other failure", () => {
    const limited = new GitHubApiError({
      status: 403,
      message: '{"message":"API rate limit exceeded for user ID 1."}',
      rateLimited: true,
    })
    expect(rateLimitText(limited, "GitHub at github.com", "Check again")).toBe(
      'GitHub at github.com takes no more requests for now: {"message":"API rate limit exceeded for user ID 1."}. Wait, then Check again.',
    )
    expect(
      rateLimitText(
        new GitLabApiError({ status: 429, message: "Retry later.", rateLimited: true }),
        "GitLab at gitlab.example.com",
        "run this block again",
        { outcome: "the merge request was not opened" },
      ),
    ).toBe(
      "GitLab at gitlab.example.com takes no more requests for now, so the merge request was not opened: Retry later. Wait, then run this block again.",
    )
    for (const other of [
      new GitHubApiError({ status: 403, message: "Resource not accessible by integration" }),
      new GitHubApiError({ status: 429, message: "Too Many Requests" }),
      new GitHubApiError({ status: 401, message: "Bad credentials", rateLimited: false }),
    ])
      expect(rateLimitText(other, "GitHub at github.com", "Check again")).toBeUndefined()
  })

  it("adds no full stop after words it cut", () => {
    const long = new GitHubApiError({ status: 429, message: "a".repeat(201), rateLimited: true })
    expect(rateLimitText(long, "GitHub at github.com", "Check again")).toBe(
      `GitHub at github.com takes no more requests for now: ${"a".repeat(200)}… Wait, then Check again.`,
    )
  })

  it("says about how long to wait when the forge's headers did: under a minute, minutes up to an hour rounded up, then hours", () => {
    const waits = [
      undefined,
      30_000,
      60_000,
      61_000,
      12 * 60_000,
      3_600_000,
      3_600_001,
      90 * 60_000,
      86_400_000,
    ].map((retryAfterMillis) =>
      rateLimitText(
        new GitHubApiError({
          status: 429,
          message: "Too Many Requests",
          rateLimited: true,
          retryAfterMillis:
            retryAfterMillis === undefined ? undefined : RetryAfterMillis.make(retryAfterMillis),
        }),
        "GitHub at github.com",
        "Check again",
      ),
    )
    expect(waits[0]).toBe(
      "GitHub at github.com takes no more requests for now: Too Many Requests. Wait, then Check again.",
    )
    expect(waits.map((text) => text?.slice(text.indexOf("Wait")))).toEqual([
      "Wait, then Check again.",
      "Wait less than a minute, then Check again.",
      "Wait about 1 minute, then Check again.",
      "Wait about 2 minutes, then Check again.",
      "Wait about 12 minutes, then Check again.",
      "Wait about 60 minutes, then Check again.",
      "Wait about 1 hour, then Check again.",
      "Wait about 2 hours, then Check again.",
      "Wait about 24 hours, then Check again.",
    ])
  })

  it("never shows the token the call sent", () => {
    const echoed = new GitHubApiError({
      status: 429,
      message: `slow down, ${TOKEN}`,
      rateLimited: true,
    })
    const text = rateLimitText(echoed, "GitHub at github.com", "Check again", { secret: TOKEN })
    expect(text).toContain("takes no more requests for now")
    expect(text).not.toContain(TOKEN)
  })
})

describe("certificateFailureText", () => {
  const TOKEN = "glpat-FAKEfake0000000000001"
  const APP: SystemTrustShape = { reread: Effect.succeedNone, caBundleFile: Effect.succeedNone }

  it("never shows the token the call sent, for a certificate that is itself wrong as for an untrusted chain", () => {
    for (const kind of ["server-cert", "tls"] as const) {
      const echoed = new GitLabApiError({
        status: 0,
        message: `certificate has expired (CERT_HAS_EXPIRED) sending Bearer ${TOKEN}`,
        kind,
      })
      const words = certificateFailureText(
        echoed,
        "GitLab at gitlab.com",
        "Check again",
        Option.some(APP),
        TOKEN,
      )
      expect(words).not.toContain(TOKEN)
      expect(words).toEndWith(
        "Error: (what it said held a secret the app sent it, so the app does not show it)",
      )
    }
  })

  it("never shows the token in why the store wasn't read again", () => {
    const untrusted = new GitLabApiError({
      status: 0,
      message: "self-signed",
      kind: "tls",
      trustNotRead: `Runbooks couldn't start itself to read it: spawn failed, token ${TOKEN}`,
    })
    const words = certificateFailureText(
      untrusted,
      "GitLab at gitlab.com",
      "Check again",
      Option.some(APP),
      TOKEN,
    )
    expect(words).not.toContain(TOKEN)
    expect(words).toContain(
      "restart Runbooks: it couldn't read the store again ((what it said held a secret the app sent it, so the app does not show it)).",
    )
  })

  it("says to check this computer's date and time for a certificate that is itself wrong, which is often its clock", () => {
    const expired = new GitLabApiError({
      status: 0,
      message: "certificate has expired (CERT_HAS_EXPIRED)",
      kind: "server-cert",
    })
    for (const trust of [Option.some(APP), Option.none()]) {
      const words = certificateFailureText(expired, "GitLab at gitlab.com", "Check again", trust)
      expect(words).toContain("Adding a CA certificate won't fix it")
      expect(words).toContain("check this computer's date and time")
      expect(words).toContain("ask the host's administrator")
    }
  })
})

describe("lookupFailureText", () => {
  const AT = "GitLab at gitlab.example.com"
  const trusted: Option.Option<SystemTrustShape> = Option.some({
    reread: Effect.succeedNone,
    caBundleFile: Effect.succeedNone,
  })

  it("says the status and the host's own words, or that the host could not be reached", () => {
    expect(
      lookupFailureText(new GitLabApiError({ status: 404, message: "404 Project Not Found" }), {
        at: AT,
        trust: trusted,
      }),
    ).toBe(`${AT} answered 404: 404 Project Not Found`)
    expect(
      lookupFailureText(new GitLabApiError({ status: 500, message: "" }), {
        at: AT,
        trust: trusted,
      }),
    ).toBe(`${AT} answered 500`)
    expect(
      lookupFailureText(new GitLabApiError({ status: 0, message: "connect ECONNREFUSED" }), {
        at: AT,
        trust: trusted,
      }),
    ).toBe(`${AT} could not be reached: connect ECONNREFUSED`)
  })

  it("gives the reason alone for an answer Runbooks couldn't use, whatever its status, and for a request it never sent", () => {
    const said = (failure: ForgeFailure) =>
      lookupFailureText(new GitLabApiError(failure), {
        at: AT,
        trust: trusted,
        scopeHint: " The token needs the read_api scope.",
      })
    const tooLong = "GitLab answered with more than 8 MiB."
    const notSent = 'invalid GitLab instance URL: "ftp://gitlab.example.com"'
    const statuses = [200, 302, 403, 502]
    expect(
      statuses.map((status) => said({ status, message: tooLong, answer: "unusable" })),
    ).toEqual(statuses.map(() => `${AT}: ${tooLong}`))
    expect(said({ status: 0, message: notSent, answer: "neverAsked" })).toBe(`${AT}: ${notSent}`)
  })

  it("adds the scope hint to a refusal (401 or 403) alone, and only when it is given", () => {
    const hint = " The token needs the read_api scope."
    const said = (status: number, scopeHint?: string) =>
      lookupFailureText(new GitLabApiError({ status, message: "no" }), {
        at: AT,
        trust: trusted,
        ...(scopeHint === undefined ? {} : { scopeHint }),
      })
    expect(said(401, hint)).toBe(`${AT} answered 401: no${hint}`)
    expect(said(403, hint)).toBe(`${AT} answered 403: no${hint}`)
    expect(said(404, hint)).toBe(`${AT} answered 404: no`)
    expect(said(401)).toBe(`${AT} answered 401: no`)
  })

  it("says to wait for a rate limit, and what a certificate failure means, each ending with 'try again'", () => {
    const limited = lookupFailureText(
      new GitHubApiError({ status: 429, message: "Slow down", rateLimited: true }),
      { at: "GitHub at github.com", trust: trusted },
    )
    expect(limited).toContain("takes no more requests for now")
    expect(limited).toEndWith("Wait, then try again.")
    const certificate = lookupFailureText(
      new GitHubApiError({ status: 0, message: "self signed certificate", kind: "tls" }),
      { at: "GitHub at ghe.example.com", trust: trusted },
    )
    expect(certificate).toContain("isn't signed by an authority Runbooks trusts")
    expect(certificate).toContain("then try again.")
  })

  it("never shows the token the call sent, as the host's words, a rate limit's or a certificate's", () => {
    const secret = "FAKESECRET1234"
    const echoed = [
      new GitHubApiError({ status: 401, message: `Bad credentials ${secret}` }),
      new GitHubApiError({ status: 429, message: `Bearer ${secret}`, rateLimited: true }),
      new GitHubApiError({ status: 0, message: `bad ${secret}`, kind: "tls" }),
      new GitHubApiError({ status: 302, message: `sent to /${secret}`, answer: "unusable" }),
      new GitHubApiError({ status: 0, message: `bad host ${secret}`, answer: "neverAsked" }),
    ]
    for (const error of echoed)
      expect(
        lookupFailureText(error, { at: "GitHub at github.com", secret, trust: trusted }),
      ).not.toContain(secret)
  })
})
