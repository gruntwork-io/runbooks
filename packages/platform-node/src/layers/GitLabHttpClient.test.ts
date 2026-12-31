import { describe, it, expect, afterEach } from "bun:test"
import { Effect, Fiber, Option, Schema } from "effect"
import { TestClock } from "effect/testing"
import { ERROR_TEXT_BOUNDS } from "@runbooks/core/services/ProcessSpawner"
import { UNPARSEABLE_FORGE_HOSTS } from "@runbooks/core/test-utils/unparseableForgeHosts"
import { forgeClientContract, type ForgeScene } from "@runbooks/core/test-utils/forgeClientContract"
import { FORGE_HTTP, makeForgeHttp } from "./forgeHttp.ts"
import { GitLabHttpClientLive, makeGitLabHttpClient } from "./GitLabHttpClient.ts"
import { GitLabClient } from "@runbooks/core/services/GitLabClient"
import { GitLabApiError } from "@runbooks/core/errors"
import {
  makeFakeFetch,
  makeHangingFetch,
  makeHeldFetch,
  paced,
  stepToReadPages,
} from "../test-utils/FakeFetch.ts"
import { serveForge, trustingTestCa } from "../test-utils/TlsStandIn.ts"

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

function mockFetch(impl: (url: string, init?: RequestInit) => Response) {
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) =>
    Promise.resolve(impl(urlOf(input), init))) as typeof fetch
}

const urlOf = (input: string | URL | Request): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url

function sentJson(init?: RequestInit): Record<string, unknown> {
  if (typeof init?.body !== "string") throw new Error("expected a string request body")
  return JSON.parse(init.body) as Record<string, unknown>
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })

const validate = (token: string, host?: string) =>
  Effect.gen(function* () {
    const client = yield* GitLabClient
    return yield* client.validateToken(token, host)
  }).pipe(Effect.provide(GitLabHttpClientLive))

const createAnswer = (scene: ForgeScene) => {
  switch (scene) {
    case "opened":
    case "labelsRefused":
      return json(
        {
          iid: 7,
          web_url: "https://gitlab.com/acme/infra/-/merge_requests/7",
          source_branch: "add-vpc",
        },
        201,
      )
    case "alreadyOpen":
      return json(
        { message: ["Another open merge request already exists for this source branch: !7"] },
        409,
      )
    case "refused":
      return json({ message: "403 Forbidden" }, 403)
    case "noSuchBase":
      return json({ message: { target_branch: ["does not exist"] } }, 400)
  }
}

forgeClientContract("GitLabHttpClient", {
  client: () => makeGitLabHttpClient(),
  arrange: (scene) => mockFetch(() => createAnswer(scene)),
  labelsAlone: false,
})

describe("GitLabHttpClient bounds", () => {
  const listLabels = Effect.gen(function* () {
    const client = yield* GitLabClient
    return yield* client.listLabels("glpat-test", "acme", "infra")
  }).pipe(Effect.provide(GitLabHttpClientLive))
  const listRefs = Effect.gen(function* () {
    const client = yield* GitLabClient
    return yield* client.listRefs("glpat-test", "acme", "infra")
  }).pipe(Effect.provide(GitLabHttpClientLive))
  const createPullRequest = Effect.gen(function* () {
    const client = yield* GitLabClient
    return yield* client.createPullRequest("glpat-test", {
      owner: "acme",
      repo: "infra",
      title: "t",
      baseBranch: "main",
      headBranch: "topic",
    })
  }).pipe(Effect.catchTag("OpenRequestExists", Effect.die), Effect.provide(GitLabHttpClientLive))
  const fullPage = (page: number) =>
    Array.from({ length: 100 }, (_, i) => ({ name: `label-${page}-${i}` }))

  it("gives up its request when the call is interrupted", async () => {
    const hanging = makeHangingFetch()
    globalThis.fetch = hanging.fetch
    const result = await Effect.runPromise(Effect.timeoutOption(listLabels, 20))
    expect(result).toEqual(Option.none())
    expect(hanging.signals.map((signal) => signal?.aborted)).toEqual([true])
  })

  it("fails a request with no answer within FORGE_HTTP.requestMillis, as a network failure", async () => {
    globalThis.fetch = makeHangingFetch().fetch
    const error = await Effect.runPromise(
      Effect.gen(function* () {
        const call = yield* Effect.forkChild(Effect.flip(listLabels), { startImmediately: true })
        yield* TestClock.adjust(FORGE_HTTP.requestMillis)
        return yield* Fiber.join(call)
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(error).toMatchObject({
      _tag: "GitLabApiError",
      status: 0,
      kind: "network",
      message: "GitLab did not answer within 30 seconds.",
    })
    expect(error.answer).toBeUndefined()
  })

  it("sends no request with a token that has a line break in it, and quotes none of it", async () => {
    let asked = 0
    mockFetch(() => {
      asked++
      return json({ username: "tanuki" })
    })
    const error = await Effect.runPromise(Effect.flip(validate("glpat-made\nup")))
    expect(error).toMatchObject({
      _tag: "GitLabApiError",
      status: 0,
      answer: "neverAsked",
      message:
        "Runbooks sent GitLab no request: the token has a character that a request can't carry.",
    })
    expect(asked).toBe(0)
  })

  it("fails an answer its schema does not take, quoting none of it", async () => {
    mockFetch(() =>
      json({
        web_url: "https://gitlab.com/acme/infra/-/merge_requests/7",
        iid: "plugin-text-4242",
      }),
    )
    const error = await Effect.runPromise(Effect.flip(createPullRequest))
    expect(error).toMatchObject({ _tag: "GitLabApiError", status: 200, answer: "unusable" })
    expect(error.message).toBe("GitLab answered with a merge request this app cannot read.")
  })

  it("fails an answer longer than FORGE_HTTP.maxBodyBytes", async () => {
    mockFetch(() => json([{ name: "x".repeat(FORGE_HTTP.maxBodyBytes) }]))
    const error = await Effect.runPromise(Effect.flip(listLabels))
    expect(error).toMatchObject({
      _tag: "GitLabApiError",
      status: 200,
      answer: "unusable",
      message: "GitLab answered with more than 8 MiB.",
    })
  })

  it("lists the first FORGE_HTTP.maxPages pages of labels GitLab counts past them, and says it is cut", async () => {
    let pages = 0
    mockFetch(() => {
      pages++
      return new Response(JSON.stringify(fullPage(pages)), {
        headers: { "x-total-pages": String(FORGE_HTTP.maxPages + 1) },
      })
    })
    const listed = await Effect.runPromise(listLabels)
    expect(listed.truncated).toBe(true)
    expect(listed.names).toHaveLength(100 * FORGE_HTTP.maxPages)
    expect(pages).toBe(FORGE_HTTP.maxPages)
  })

  it("lists the first FORGE_HTTP.maxPages pages of labels that go on past them, and says it is cut, having read no more", async () => {
    let pages = 0
    mockFetch(() => {
      pages++
      const next = pages > FORGE_HTTP.maxPages + 1 ? {} : { "x-next-page": String(pages + 1) }
      return new Response(JSON.stringify(fullPage(pages)), { headers: next })
    })
    const listed = await Effect.runPromise(listLabels)
    expect(listed.truncated).toBe(true)
    expect(listed.names).toHaveLength(100 * FORGE_HTTP.maxPages)
    expect(listed.names.at(-1)).toBe(`label-${FORGE_HTTP.maxPages}-99`)
    expect(pages).toBe(FORGE_HTTP.maxPages)
  })

  it("fails a list of branches GitLab counts past FORGE_HTTP.maxPages pages, reading only the first", async () => {
    let pages = 0
    mockFetch((url) => {
      if (!url.includes("/branches")) return json([])
      pages++
      return new Response(JSON.stringify(fullPage(pages)), {
        headers: { "x-total-pages": String(FORGE_HTTP.maxPages + 1) },
      })
    })
    const error = await Effect.runPromise(Effect.flip(listRefs))
    expect(error).toMatchObject({
      _tag: "GitLabApiError",
      status: 200,
      answer: "unusable",
      message: `GitLab listed more than ${FORGE_HTTP.maxPages} pages of branches.`,
    })
    expect(pages).toBe(1)
  })

  it("fails a list of branches that goes on past FORGE_HTTP.maxPages pages, having read no more", async () => {
    let pages = 0
    mockFetch((url) => {
      if (!url.includes("/branches")) return json([])
      pages++
      const next = pages > FORGE_HTTP.maxPages + 1 ? {} : { "x-next-page": String(pages + 1) }
      return new Response(JSON.stringify(fullPage(pages)), { headers: next })
    })
    const error = await Effect.runPromise(Effect.flip(listRefs))
    expect(error).toMatchObject({
      _tag: "GitLabApiError",
      status: 200,
      answer: "unusable",
      message: `GitLab listed more than ${FORGE_HTTP.maxPages} pages of branches.`,
    })
    expect(pages).toBe(FORGE_HTTP.maxPages)
  })

  it("quotes a refused answer's body as ERROR_TEXT_BOUNDS keeps a failure's text", async () => {
    const lines = Array.from({ length: 200 }, (_, i) => `${i}:${"x".repeat(5_000)}`)
    mockFetch(() => new Response(lines.join("\n"), { status: 500 }))
    const error = await Effect.runPromise(Effect.flip(listLabels))
    expect(error).toMatchObject({ _tag: "GitLabApiError", status: 500 })
    const quoted = error.message.split("\n")
    const { headLines, tailLines, lineChars } = ERROR_TEXT_BOUNDS
    expect(quoted).toHaveLength(headLines + 1 + tailLines)
    expect(quoted[0]).toBe(`0:${"x".repeat(lineChars - 2)} [4002 more characters]`)
    expect(quoted[headLines]).toBe(`[${200 - headLines - tailLines} lines left out]`)
    expect(quoted.at(-1)).toBe(`199:${"x".repeat(lineChars - 4)} [4004 more characters]`)
  })

  it("says a refused answer's status when it has no body, with or without its reason", async () => {
    mockFetch(() => new Response(null, { status: 502, statusText: "Bad Gateway" }))
    const named = await Effect.runPromise(Effect.flip(listLabels))
    expect(named).toMatchObject({ _tag: "GitLabApiError", status: 502, message: "502 Bad Gateway" })
    // HTTP/2 has no reason phrase.
    mockFetch(() => new Response(null, { status: 502 }))
    const bare = await Effect.runPromise(Effect.flip(listLabels))
    expect(bare).toMatchObject({ _tag: "GitLabApiError", status: 502, message: "502" })
  })

  it("fails a list whose pages hold more than FORGE_HTTP.maxListBytes, having read no more", async () => {
    const page = JSON.stringify(
      Array.from({ length: 100 }, (_, i) => ({ name: `${i}`.padEnd(75_000, "x") })),
    )
    const needed = Math.floor(FORGE_HTTP.maxListBytes / page.length) + 1
    let pages = 0
    mockFetch(() => {
      pages++
      return new Response(page, { headers: { "x-next-page": String(pages + 1) } })
    })
    const error = await Effect.runPromise(Effect.flip(listLabels))
    expect(error).toMatchObject({
      _tag: "GitLabApiError",
      status: 200,
      answer: "unusable",
      message: `GitLab listed more than 64 MiB of labels.`,
    })
    expect(pages).toBe(needed)
  })

  it("fails a list it reads pages of at once past FORGE_HTTP.maxListBytes, having read no more than it had asked for", async () => {
    const page = JSON.stringify(
      Array.from({ length: 100 }, (_, i) => ({ name: `${i}`.padEnd(75_000, "x") })),
    )
    const needed = Math.floor(FORGE_HTTP.maxListBytes / page.length) + 1
    let pages = 0
    mockFetch(() => {
      pages++
      return new Response(page, { headers: { "x-total-pages": String(FORGE_HTTP.maxPages) } })
    })
    const error = await Effect.runPromise(Effect.flip(listLabels))
    expect(error).toMatchObject({
      status: 200,
      answer: "unusable",
      message: "GitLab listed more than 64 MiB of labels.",
    })
    expect(pages).toBeGreaterThanOrEqual(needed)
    expect(pages).toBeLessThan(needed + 5)
  })

  describe("a list's FORGE_HTTP.listMillis", () => {
    const pageNumber = (url: string) => Number(new URL(url).searchParams.get("page"))

    it("fails a list it follows x-next-page through, still going after it, saying what it read", async () => {
      const held = makeHeldFetch()
      globalThis.fetch = held.fetch
      const error = await Effect.runPromise(
        paced(Effect.flip(listLabels), held, {
          stepMillis: stepToReadPages(5),
          steps: 10,
          respond: (url) =>
            new Response(JSON.stringify(fullPage(pageNumber(url))), {
              headers: { "x-next-page": String(pageNumber(url) + 1) },
            }),
        }),
      )
      expect(error).toMatchObject({ _tag: "GitLabApiError", status: 200, answer: "unusable" })
      expect(error.kind).toBeUndefined()
      expect(error.message).toContain("more than 2 minutes")
      expect(error.message).toContain("5 pages (500 labels)")
      expect(error.message).toContain("the list is incomplete")
      expect(held.signals.map((signal) => signal?.aborted)).toEqual([
        false,
        false,
        false,
        false,
        false,
        true,
      ])
    })

    it("fails a list it reads pages of at once, still going after it, saying what it read", async () => {
      const held = makeHeldFetch()
      globalThis.fetch = held.fetch
      const error = await Effect.runPromise(
        paced(Effect.flip(listLabels), held, {
          stepMillis: stepToReadPages(5),
          steps: 10,
          inFlight: (step) => (step === 0 ? 1 : 5),
          respond: (url) =>
            new Response(JSON.stringify(fullPage(pageNumber(url))), {
              headers: { "x-total-pages": String(FORGE_HTTP.maxPages) },
            }),
        }),
      )
      expect(error).toMatchObject({ _tag: "GitLabApiError", status: 200, answer: "unusable" })
      expect(error.message).toContain("more than 2 minutes")
      expect(error.message).toContain("21 pages (2,100 labels)")
      expect(error.message).toContain("the list is incomplete")
      expect(held.signals).toHaveLength(26)
      expect(held.signals.filter((signal) => signal?.aborted)).toHaveLength(5)
    })

    it("says no answer came for a list still going after it with no page answered", async () => {
      const http = makeForgeHttp("GitLab", (failure) => new GitLabApiError(failure))
      const error = await Effect.runPromise(
        Effect.gen(function* () {
          const call = yield* Effect.forkChild(
            Effect.flip(http.list("labels", Schema.String, () => Effect.never)),
            { startImmediately: true },
          )
          yield* TestClock.adjust(FORGE_HTTP.listMillis)
          return yield* Fiber.join(call)
        }).pipe(Effect.provide(TestClock.layer())),
      )
      expect(error.status).toBe(0)
      expect(error.answer).toBeUndefined()
      expect(error.message).toContain("Runbooks read 0 pages (0 labels)")
    })

    it("reads a list that ends within it", async () => {
      const held = makeHeldFetch()
      globalThis.fetch = held.fetch
      const labels = await Effect.runPromise(
        paced(listLabels, held, {
          stepMillis: stepToReadPages(5) * 0.95,
          steps: 10,
          respond: (url) =>
            pageNumber(url) < 6
              ? new Response(JSON.stringify(fullPage(pageNumber(url))), {
                  headers: { "x-next-page": String(pageNumber(url) + 1) },
                })
              : json([{ name: "last" }]),
        }),
      )
      expect(labels.names).toHaveLength(501)
      expect(labels.names.at(-1)).toBe("last")
      expect(labels.truncated).toBe(false)
    })
  })
})

describe("GitLabHttpClient.validateToken", () => {
  it("validates Bearer-FIRST in a single round trip and reads PAT scopes from /personal_access_tokens/self", async () => {
    let userAuth: string | null = null
    let userPrivateToken: string | null = null
    let patSelfAuth: string | null = null
    let userCalls = 0
    mockFetch((url, init) => {
      const headers = new Headers(init?.headers)
      if (url.endsWith("/api/v4/user")) {
        userCalls++
        userAuth = headers.get("Authorization")
        userPrivateToken = headers.get("PRIVATE-TOKEN")
        return json({
          username: "tanuki",
          name: "Tanuki Example",
          avatar_url: "https://gitlab.com/avatar.png",
          email: "tanuki@example.com",
        })
      }
      if (url.endsWith("/api/v4/personal_access_tokens/self")) {
        patSelfAuth = headers.get("Authorization")
        return json({ scopes: ["api", "write_repository"] })
      }
      return new Response("not found", { status: 404 })
    })

    const result = await Effect.runPromise(validate("glpat-abc"))

    expect(userAuth!).toBe("Bearer glpat-abc")
    expect(userPrivateToken).toBeNull()
    expect(userCalls).toBe(1)
    expect(patSelfAuth!).toBe("Bearer glpat-abc")
    expect(result.user).toEqual({
      login: "tanuki",
      name: "Tanuki Example",
      avatarUrl: "https://gitlab.com/avatar.png",
      email: "tanuki@example.com",
    })
    expect(result.scopes).toEqual(["api", "write_repository"])
  })

  it("validates OAuth-shaped tokens on the first round trip (Bearer) and reads scopes from /oauth/token/info", async () => {
    const calls: string[] = []
    let infoAuth: string | null = null
    mockFetch((url, init) => {
      const headers = new Headers(init?.headers)
      calls.push(url)
      if (url.endsWith("/api/v4/user")) {
        if (headers.get("PRIVATE-TOKEN") !== null) {
          return new Response("401 Unauthorized", { status: 401 })
        }
        return json({ username: "odgrim" })
      }
      if (url.endsWith("/oauth/token/info")) {
        infoAuth = headers.get("Authorization")
        return json({ scope: ["read_user", "write_repository", "api"] })
      }
      return new Response("not found", { status: 404 })
    })

    const result = await Effect.runPromise(validate("oauth-token-xyz"))

    expect(result.user.login).toBe("odgrim")
    expect(result.scopes).toEqual(["read_user", "write_repository", "api"])
    expect(infoAuth!).toBe("Bearer oauth-token-xyz")
    expect(calls.filter((u) => u.endsWith("/api/v4/user"))).toHaveLength(1)
  })

  it("falls back to /personal_access_tokens/self for a custom-prefix PAT (admin-configured, non-glpat)", async () => {
    const calls: string[] = []
    mockFetch((url, init) => {
      const headers = new Headers(init?.headers)
      calls.push(url)
      if (url.endsWith("/api/v4/user")) {
        return json({ username: "corp-user" })
      }
      if (url.endsWith("/oauth/token/info")) {
        return new Response("401 Unauthorized", { status: 401 })
      }
      if (url.endsWith("/api/v4/personal_access_tokens/self")) {
        expect(headers.get("Authorization")).toBe("Bearer corp-prefix-abc123")
        return json({ scopes: ["read_api"] })
      }
      return new Response("not found", { status: 404 })
    })

    const result = await Effect.runPromise(validate("corp-prefix-abc123"))

    expect(result.user.login).toBe("corp-user")
    expect(result.scopes).toEqual(["read_api"])
    expect(calls.some((u) => u.endsWith("/api/v4/personal_access_tokens/self"))).toBe(true)
  })

  it("retries once with PRIVATE-TOKEN on 401 for old self-hosted instances", async () => {
    let userCalls = 0
    let patSelfPrivateToken: string | null = null
    mockFetch((url, init) => {
      const headers = new Headers(init?.headers)
      if (url.endsWith("/api/v4/user")) {
        userCalls++
        if (headers.get("PRIVATE-TOKEN") === "glpat-old") return json({ username: "legacy" })
        return new Response("401 Unauthorized", { status: 401 })
      }
      if (url.endsWith("/api/v4/personal_access_tokens/self")) {
        patSelfPrivateToken = headers.get("PRIVATE-TOKEN")
        return json({ scopes: ["api"] })
      }
      return new Response("not found", { status: 404 })
    })

    const result = await Effect.runPromise(validate("glpat-old"))

    expect(result.user.login).toBe("legacy")
    expect(userCalls).toBe(2)
    expect(patSelfPrivateToken!).toBe("glpat-old")
  })

  it("does not retry with PRIVATE-TOKEN on 403 (insufficient scope, not a wrong scheme)", async () => {
    let privateAttempted = false
    mockFetch((url, init) => {
      const headers = new Headers(init?.headers)
      if (headers.get("PRIVATE-TOKEN") !== null) privateAttempted = true
      if (url.endsWith("/api/v4/user")) {
        return new Response("403 Forbidden", { status: 403 })
      }
      return new Response("not found", { status: 404 })
    })

    const result = await Effect.runPromise(Effect.result(validate("glpat-scoped")))

    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure") {
      expect(result.failure).toBeInstanceOf(GitLabApiError)
      expect(result.failure.status).toBe(403)
    }
    expect(privateAttempted).toBe(false)
  })

  it("classifies a transport trust failure as kind 'tls' with status 0 — never an auth failure", async () => {
    // The undici global-fetch rejection shape: TypeError("fetch failed") with the OpenSSL code on .cause.
    const cause = Object.assign(new Error("unable to verify the first certificate"), {
      code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    })
    globalThis.fetch = makeFakeFetch(() => Promise.reject(new TypeError("fetch failed", { cause })))

    const result = await Effect.runPromise(Effect.result(validate("glpat-abc")))

    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure") {
      expect(result.failure).toBeInstanceOf(GitLabApiError)
      expect(result.failure.status).toBe(0)
      expect(result.failure.kind).toBe("tls")
    }
  })

  it("still validates when scope introspection is unavailable", async () => {
    mockFetch((url) => {
      if (url.endsWith("/api/v4/user")) return json({ username: "tanuki" })
      return new Response("500 Internal Server Error", { status: 500 })
    })

    const result = await Effect.runPromise(validate("glpat-abc"))

    expect(result.user.login).toBe("tanuki")
    expect(result.scopes).toBeUndefined()
    expect(result.expiresAt).toBeUndefined()
  })

  it("still validates when scope introspection gets no answer, or one it cannot read", async () => {
    const results = []
    for (const introspection of [
      () => Promise.reject(new TypeError("fetch failed")),
      () => Promise.resolve(new Response("<html>not json</html>")),
    ]) {
      globalThis.fetch = makeFakeFetch((input) =>
        urlOf(input).endsWith("/api/v4/user")
          ? Promise.resolve(json({ username: "tanuki" }))
          : introspection(),
      )
      results.push(await Effect.runPromise(validate("glpat-abc")))
    }
    expect(results.map(({ user, scopes }) => [user.login, scopes])).toEqual([
      ["tanuki", undefined],
      ["tanuki", undefined],
    ])
  })

  it("reads a PAT's expiry date as the start of that day, UTC", async () => {
    mockFetch((url) => {
      if (url.endsWith("/api/v4/user")) return json({ username: "tanuki" })
      return json({ scopes: ["api"], expires_at: "2026-12-31" })
    })

    const result = await Effect.runPromise(validate("glpat-abc"))

    expect(result.expiresAt).toBe("2026-12-31T00:00:00.000Z")
  })

  it("has no expiry for a PAT that never expires", async () => {
    mockFetch((url) => {
      if (url.endsWith("/api/v4/user")) return json({ username: "tanuki" })
      return json({ scopes: ["api"], expires_at: null })
    })

    const result = await Effect.runPromise(validate("glpat-abc"))

    expect(result.scopes).toEqual(["api"])
    expect(result.expiresAt).toBeUndefined()
  })

  it("reads an OAuth token's expiry from the seconds it has left", async () => {
    mockFetch((url) => {
      if (url.endsWith("/api/v4/user")) return json({ username: "tanuki" })
      if (url.endsWith("/oauth/token/info")) {
        return json({ scope: ["api"], expires_in_seconds: 3600 })
      }
      return new Response("not found", { status: 404 })
    })
    const before = Date.now()

    const result = await Effect.runPromise(validate("oauth-token"))

    const expiresAt = Date.parse(result.expiresAt ?? "")
    expect(expiresAt).toBeGreaterThanOrEqual(before + 3600_000)
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 3600_000)
  })

  it("fails with GitLabApiError carrying the HTTP status", async () => {
    mockFetch(() => new Response("401 Unauthorized", { status: 401 }))

    const result = await Effect.runPromise(Effect.result(validate("glpat-bad")))
    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure") {
      expect(result.failure).toBeInstanceOf(GitLabApiError)
      expect(result.failure.status).toBe(401)
      expect(result.failure.message).toContain("401")
    }
  })

  it("targets a self-managed host's API when one is given", async () => {
    const urls: string[] = []
    mockFetch((url) => {
      urls.push(url)
      if (url.endsWith("/api/v4/user")) return json({ username: "root" })
      if (url.endsWith("/personal_access_tokens/self")) return json({ scopes: ["api"] })
      return new Response("not found", { status: 404 })
    })

    const result = await Effect.runPromise(validate("glpat-self", "gitlab.gruntwork.io"))

    expect(result.user.login).toBe("root")
    expect(urls.length).toBeGreaterThan(0)
    expect(urls.every((u) => u.startsWith("https://gitlab.gruntwork.io/"))).toBe(true)
    expect(urls).toContain("https://gitlab.gruntwork.io/api/v4/user")
  })
})

describe("GitLabHttpClient.createPullRequest", () => {
  const baseParams = {
    owner: "group/subgroup",
    repo: "project",
    title: "Add feature",
    body: "Description here",
    baseBranch: "main",
    headBranch: "runbook/123",
    labels: ["enhancement", "needs-review"],
  }

  const createMR = (token: string, params = baseParams) =>
    Effect.gen(function* () {
      const client = yield* GitLabClient
      return yield* client.createPullRequest(token, params)
    }).pipe(Effect.catchTag("OpenRequestExists", Effect.die), Effect.provide(GitLabHttpClientLive))

  it("says a 429 is a rate limit, with the wait its Retry-After gives, and a 403 is not", async () => {
    const refusals = []
    for (const [status, headers] of [
      [429, {}],
      [429, { "Retry-After": "60" }],
      [403, {}],
    ] as const) {
      mockFetch(
        () =>
          new Response(JSON.stringify({ message: "no" }), {
            status,
            headers: { "Content-Type": "application/json", ...headers },
          }),
      )
      const result = await Effect.runPromise(Effect.result(createMR("glpat-abc")))
      refusals.push(
        result._tag === "Failure"
          ? [result.failure.status, result.failure.rateLimited, result.failure.retryAfterMillis]
          : "opened",
      )
    }
    expect(refusals).toEqual([
      [429, true, undefined],
      [429, true, 60_000],
      [403, undefined, undefined],
    ])
  })

  it.each([
    ["text", { message: "403 Forbidden" }, "403 Forbidden"],
    [
      "a list",
      { message: ["Title is blank", "Branch is blank"] },
      "Title is blank; Branch is blank",
    ],
    [
      "fields",
      { message: { target_branch: ["does not exist"], title: ["is blank", "is short"] } },
      "target_branch does not exist; title is blank; title is short",
    ],
    [
      "an error and its description",
      { error: "insufficient_scope", error_description: "It needs the api scope." },
      "insufficient_scope: It needs the api scope.",
    ],
    ["an error alone", { error: "title is missing" }, "title is missing"],
  ])("gives a refusal of %s as its words", async (_, body, message) => {
    mockFetch(() => json(body, 400))

    const failure = await Effect.runPromise(Effect.flip(createMR("glpat-abc")))

    expect(failure.message).toBe(message)
  })

  it("says a merge request is open already, in GitLab's words", async () => {
    mockFetch(() => createAnswer("alreadyOpen"))

    const failure = await Effect.runPromise(
      Effect.flip(makeGitLabHttpClient().createPullRequest("glpat-abc", baseParams)),
    )

    expect(failure).toMatchObject({
      _tag: "OpenRequestExists",
      refusal: "Another open merge request already exists for this source branch: !7",
    })
  })

  it("gives GitLab's words for a 409 that isn't a duplicate", async () => {
    mockFetch(() => json({ message: "409 Conflict: Resource lock" }, 409))

    const failure = await Effect.runPromise(Effect.flip(createMR("glpat-abc")))

    expect(failure.status).toBe(409)
    expect(failure.message).toContain("Resource lock")
  })

  it("URL-encodes the nested project path, maps iid (not id), and sends labels as a comma string", async () => {
    let requestedUrl: string | null = null
    let sentBody: Record<string, unknown> | null = null
    mockFetch((url, init) => {
      requestedUrl = url
      sentBody = sentJson(init)
      return json({
        id: 9999, // global DB id — must NOT be surfaced
        iid: 42,
        web_url: "https://gitlab.com/group/subgroup/project/-/merge_requests/42",
        source_branch: "runbook/123",
      })
    })

    const result = await Effect.runPromise(createMR("glpat-abc"))

    expect(requestedUrl!).toBe(
      "https://gitlab.com/api/v4/projects/group%2Fsubgroup%2Fproject/merge_requests",
    )
    expect(sentBody!).toEqual({
      source_branch: "runbook/123",
      target_branch: "main",
      title: "Add feature",
      description: "Description here",
      labels: "enhancement,needs-review",
    })
    expect(result.number).toBe(42)
    expect(result.url).toBe("https://gitlab.com/group/subgroup/project/-/merge_requests/42")
    expect(result.branch).toBe("runbook/123")
  })

  it("omits description and labels when not provided", async () => {
    let sentBody: Record<string, unknown> | null = null
    mockFetch((_url, init) => {
      sentBody = sentJson(init)
      return json({
        iid: 1,
        web_url: "https://gitlab.com/x/y/-/merge_requests/1",
        source_branch: "b",
      })
    })

    await Effect.runPromise(
      createMR("glpat-abc", {
        owner: "x",
        repo: "y",
        title: "t",
        baseBranch: "main",
        headBranch: "b",
      } as typeof baseParams),
    )

    expect(sentBody!).toEqual({ source_branch: "b", target_branch: "main", title: "t" })
  })
})

describe("GitLabHttpClient.findOpenPullRequest", () => {
  const mr = (over: Record<string, unknown> = {}) => ({
    id: 9999,
    iid: 7,
    web_url: "https://gitlab.example.com/group/sub/proj/-/merge_requests/7",
    state: "opened",
    source_branch: "runbook/123",
    target_branch: "main",
    source_project_id: 5,
    target_project_id: 5,
    ...over,
  })
  const lookup = Effect.flatMap(GitLabClient, (c) =>
    c.findOpenPullRequest(
      "glpat-abc",
      { owner: "group/sub", repo: "proj", baseBranch: "main", headBranch: "runbook/123" },
      "https://gitlab.example.com",
    ),
  ).pipe(Effect.provide(GitLabHttpClientLive))
  const find = () => Effect.runPromise(lookup)

  it("asks the instance for the open merge requests from the branch into the base, every page, and gives the one from the same project by its iid", async () => {
    const urls: string[] = []
    mockFetch((url) => {
      urls.push(url)
      return json([mr()])
    })
    expect(await find()).toEqual(
      Option.some({
        url: "https://gitlab.example.com/group/sub/proj/-/merge_requests/7",
        number: 7,
        branch: "runbook/123",
      }),
    )
    expect(urls).toEqual([
      "https://gitlab.example.com/api/v4/projects/group%2Fsub%2Fproj/merge_requests?state=opened&source_branch=runbook%2F123&target_branch=main&per_page=100&page=1",
    ])
  })

  it("finds none from a fork's branch of the same name, closed, merged, locked, into another base, or from another branch", async () => {
    mockFetch(() =>
      json([
        mr({ source_project_id: 6 }),
        mr({ state: "closed" }),
        mr({ state: "merged" }),
        mr({ state: "locked" }),
        mr({ target_branch: "dev" }),
        mr({ source_branch: "runbook/1234" }),
      ]),
    )
    expect(await find()).toEqual(Option.none())
  })

  it("gives the one from the same project among a fork's", async () => {
    mockFetch(() => json([mr({ iid: 8, source_project_id: 6 }), mr()]))
    expect(Option.map(await find(), (found) => found.number)).toEqual(Option.some(7))
  })

  it("follows x-next-page after a full page, and finds the merge request there", async () => {
    const pages: Array<string | null> = []
    mockFetch((url) => {
      const page = new URL(url).searchParams.get("page")
      pages.push(page)
      if (page !== "1") return json([mr()])
      const forks = Array.from({ length: 100 }, (_, i) =>
        mr({ iid: 100 + i, source_project_id: 1000 + i }),
      )
      return new Response(JSON.stringify(forks), {
        headers: { "Content-Type": "application/json", "x-next-page": "2" },
      })
    })
    expect(Option.map(await find(), (found) => found.number)).toEqual(Option.some(7))
    expect(pages).toEqual(["1", "2"])
  })

  it("fails with GitLab's status when it refuses the list", async () => {
    mockFetch(() => json({ message: "403 Forbidden" }, 403))
    const result = await Effect.runPromise(Effect.result(lookup))
    if (result._tag !== "Failure") throw new Error("a refused list was taken")
    expect(result.failure).toBeInstanceOf(GitLabApiError)
    expect(result.failure.status).toBe(403)
  })
})

describe("GitLabHttpClient.pullRequestState", () => {
  const read = (number = 7) =>
    Effect.runPromise(
      Effect.flatMap(GitLabClient, (c) =>
        c.pullRequestState(
          "glpat-abc",
          { owner: "group/sub", repo: "proj", number },
          "https://gitlab.example.com",
        ),
      ).pipe(Effect.provide(GitLabHttpClientLive)),
    )

  it("asks the instance for the merge request by its iid, in the project's encoded path, with the token", async () => {
    const asked: Array<{ url: string; token: string | null }> = []
    mockFetch((url, init) => {
      asked.push({ url, token: new Headers(init?.headers).get("authorization") })
      return json({ state: "opened" })
    })
    await read(12)
    expect(asked.map(({ url }) => url)).toEqual([
      "https://gitlab.example.com/api/v4/projects/group%2Fsub%2Fproj/merge_requests/12",
    ])
    expect(asked[0]?.token).toContain("glpat-abc")
  })

  it("says merged for a merged one, closed for a closed one, and open for the rest it can still be added to", async () => {
    const stateOf = async (state: string) => {
      mockFetch(() => json({ state }))
      return read()
    }
    expect(await stateOf("merged")).toBe("merged")
    expect(await stateOf("closed")).toBe("closed")
    expect(await stateOf("opened")).toBe("open")
    expect(await stateOf("locked")).toBe("open")
  })

  it("fails with GitLab's status when it refuses or doesn't know the merge request", async () => {
    for (const status of [401, 403, 404]) {
      mockFetch(() => json({ message: "no" }, status))
      const result = await Effect.runPromise(
        Effect.result(
          Effect.flatMap(GitLabClient, (c) =>
            c.pullRequestState("glpat-abc", { owner: "g", repo: "p", number: 1 }),
          ).pipe(Effect.provide(GitLabHttpClientLive)),
        ),
      )
      if (result._tag !== "Failure") throw new Error(`${status} was read`)
      expect(result.failure).toBeInstanceOf(GitLabApiError)
      expect(result.failure.status).toBe(status)
    }
  })
})

describe("GitLabHttpClient.listLabels", () => {
  const listLabels = (token: string, owner: string, repo: string) =>
    Effect.gen(function* () {
      const client = yield* GitLabClient
      return yield* client.listLabels(token, owner, repo)
    }).pipe(Effect.provide(GitLabHttpClientLive))

  it("encodes the project path, requests ancestor groups, and returns names", async () => {
    let requestedUrl: string | null = null
    mockFetch((url) => {
      requestedUrl = url
      return json([
        { name: "bug", color: "#ff0000" },
        { name: "enhancement", color: "#00ff00" },
      ])
    })

    const labels = await Effect.runPromise(listLabels("glpat-abc", "group/sub", "proj"))

    expect(requestedUrl!).toContain("/api/v4/projects/group%2Fsub%2Fproj/labels")
    expect(requestedUrl!).toContain("include_ancestor_groups=true")
    expect(labels).toEqual({ names: ["bug", "enhancement"], truncated: false })
  })
})

describe("GitLabHttpClient — self-hosted base URL", () => {
  const SELF_HOSTED = "https://gitlab.example.com"

  it("validateToken targets the supplied instance's /api/v4, not gitlab.com", async () => {
    const urls: string[] = []
    mockFetch((url) => {
      urls.push(url)
      if (url.endsWith("/api/v4/user")) {
        return json({ username: "tanuki" })
      }
      if (url.endsWith("/api/v4/personal_access_tokens/self")) {
        return json({ scopes: ["api"] })
      }
      return new Response("not found", { status: 404 })
    })

    const result = await Effect.runPromise(validate("glpat-abc", SELF_HOSTED))

    expect(result.user.login).toBe("tanuki")
    expect(urls).toContain("https://gitlab.example.com/api/v4/user")
    expect(urls.every((u) => u.startsWith("https://gitlab.example.com/"))).toBe(true)
  })

  it("createPullRequest posts to the instance its host names", async () => {
    let requestedUrl: string | null = null
    mockFetch((url) => {
      requestedUrl = url
      return json({ iid: 7, web_url: `${SELF_HOSTED}/g/p/-/merge_requests/7`, source_branch: "b" })
    })

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* GitLabClient
        return yield* client.createPullRequest(
          "glpat-abc",
          { owner: "g", repo: "p", title: "t", baseBranch: "main", headBranch: "b" },
          SELF_HOSTED,
        )
      }).pipe(Effect.provide(GitLabHttpClientLive)),
    )

    expect(requestedUrl!).toBe("https://gitlab.example.com/api/v4/projects/g%2Fp/merge_requests")
    expect(result.url).toBe("https://gitlab.example.com/g/p/-/merge_requests/7")
  })

  it("listLabels reads from the instance's API base", async () => {
    let requestedUrl: string | null = null
    mockFetch((url) => {
      requestedUrl = url
      return json([{ name: "bug" }])
    })

    const labels = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* GitLabClient
        return yield* client.listLabels("glpat-abc", "g", "p", SELF_HOSTED)
      }).pipe(Effect.provide(GitLabHttpClientLive)),
    )

    expect(requestedUrl!).toContain("https://gitlab.example.com/api/v4/projects/g%2Fp/labels")
    expect(labels).toEqual({ names: ["bug"], truncated: false })
  })

  it("defaults to gitlab.com when no base URL is given", async () => {
    const urls: string[] = []
    mockFetch((url) => {
      urls.push(url)
      if (url.endsWith("/api/v4/user")) return json({ username: "tanuki" })
      return json({ scopes: [] })
    })

    await Effect.runPromise(validate("glpat-abc"))

    expect(urls).toContain("https://gitlab.com/api/v4/user")
  })

  // A base URL that was given but doesn't parse is never a reason to use gitlab.com.
  it.each([
    ...UNPARSEABLE_FORGE_HOSTS,
    "https://[fe80::1%eth0]",
    "https://a$(id).example",
    "https://a`id`.example",
    "https://gitlab.corp.example@evil.example",
  ])("refuses the unparseable base URL %s without sending the token anywhere", async (baseUrl) => {
    const urls: string[] = []
    mockFetch((url) => {
      urls.push(url)
      return json({ username: "tanuki", iid: 1, web_url: "", source_branch: "b" })
    })

    const results = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* GitLabClient
        return [
          yield* Effect.result(client.validateToken("glpat-abc", baseUrl)),
          yield* Effect.result(client.listLabels("glpat-abc", "g", "p", baseUrl)),
          yield* Effect.result(
            client.createPullRequest(
              "glpat-abc",
              { owner: "g", repo: "p", title: "t", baseBranch: "main", headBranch: "b" },
              baseUrl,
            ),
          ),
          yield* Effect.result(
            client.findOpenPullRequest(
              "glpat-abc",
              { owner: "g", repo: "p", baseBranch: "main", headBranch: "b" },
              baseUrl,
            ),
          ),
        ]
      }).pipe(Effect.provide(GitLabHttpClientLive)),
    )

    for (const result of results) {
      expect(result._tag).toBe("Failure")
      if (result._tag === "Failure") {
        expect(result.failure).toBeInstanceOf(GitLabApiError)
        expect(result.failure).toMatchObject({ status: 0, answer: "neverAsked" })
        expect(result.failure.message).toContain("invalid GitLab instance URL")
      }
    }
    expect(urls).toEqual([])
  })
})

describe("GitLabHttpClient — repository browser", () => {
  const SELF_HOSTED = "https://gitlab.corp:8443"
  const client = <A>(f: (c: typeof GitLabClient.Service) => Effect.Effect<A, GitLabApiError>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        return yield* f(yield* GitLabClient)
      }).pipe(Effect.provide(GitLabHttpClientLive)),
    )

  const paged = (body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json", ...headers },
    })

  const rawProject = (id: number, path: string) => ({
    id,
    name: path.split("/").pop(),
    path_with_namespace: path,
    http_url_to_repo: `${SELF_HOSTED}/${path}.git`,
    default_branch: "main",
    visibility: "private",
  })

  it("lists the personal namespace first, then member groups by path, without groups pending deletion", async () => {
    const urls: string[] = []
    mockFetch((url) => {
      urls.push(url)
      const { pathname } = new URL(url)
      if (pathname === "/api/v4/user") return json({ id: 7, username: "tanuki" })
      if (pathname === "/api/v4/groups") {
        return json([
          { id: 11, full_path: "acme/platform" },
          { id: 12, full_path: "acme/old", marked_for_deletion_on: "2026-01-01" },
          { id: 10, full_path: "acme" },
        ])
      }
      return new Response("not found", { status: 404 })
    })

    const namespaces = await client((c) => c.listNamespaces("glpat-abc", SELF_HOSTED))

    expect(namespaces).toEqual([
      { id: 7, kind: "user", fullPath: "tanuki" },
      { id: 10, kind: "group", fullPath: "acme" },
      { id: 11, kind: "group", fullPath: "acme/platform" },
    ])
    const groups = new URL(urls.find((u) => u.includes("/groups"))!)
    expect(groups.origin).toBe(SELF_HOSTED)
    expect(groups.searchParams.get("min_access_level")).toBe("10")
    expect(groups.searchParams.get("all_available")).toBe("false")
  })

  it("lists a group's projects with its subgroups, sorted by path", async () => {
    let requested: URL | undefined
    mockFetch((url) => {
      requested = new URL(url)
      return paged([rawProject(2, "acme/tools"), rawProject(1, "acme/platform/infra")])
    })

    const result = await client((c) =>
      c.listProjects("glpat-abc", { id: 10, kind: "group" }, undefined, SELF_HOSTED),
    )

    expect(requested!.origin + requested!.pathname).toBe(`${SELF_HOSTED}/api/v4/groups/10/projects`)
    expect(requested!.searchParams.get("include_subgroups")).toBe("true")
    expect(requested!.searchParams.get("with_shared")).toBe("false")
    expect(requested!.searchParams.has("search")).toBe(false)
    expect(result).toEqual({
      projects: [
        {
          id: 1,
          name: "infra",
          pathWithNamespace: "acme/platform/infra",
          httpUrlToRepo: `${SELF_HOSTED}/acme/platform/infra.git`,
          defaultBranch: "main",
          visibility: "private",
        },
        expect.objectContaining({ pathWithNamespace: "acme/tools" }),
      ],
      truncated: false,
    })
  })

  it("lists a personal namespace's projects and passes a search to the server", async () => {
    let requested: URL | undefined
    mockFetch((url) => {
      requested = new URL(url)
      return paged([])
    })

    await client((c) => c.listProjects("glpat-abc", { id: 7, kind: "user" }, " infra "))

    expect(requested!.origin + requested!.pathname).toBe(
      "https://gitlab.com/api/v4/users/7/projects",
    )
    expect(requested!.searchParams.get("search")).toBe("infra")
    expect(requested!.searchParams.has("include_subgroups")).toBe(false)
  })

  it("stops at five pages of projects, fetched together, and says the list is truncated", async () => {
    const pages: number[] = []
    mockFetch((url) => {
      const page = Number(new URL(url).searchParams.get("page"))
      pages.push(page)
      return paged(
        Array.from({ length: 100 }, (_, i) => rawProject(page * 1000 + i, `acme/p${page}-${i}`)),
        { "x-total-pages": "8", "x-next-page": String(page + 1) },
      )
    })

    const result = await client((c) => c.listProjects("glpat-abc", { id: 10, kind: "group" }))

    expect([...pages].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5])
    expect(result.projects).toHaveLength(500)
    expect(result.truncated).toBe(true)
  })

  it("follows x-next-page when GitLab omits the page count", async () => {
    const pages: number[] = []
    mockFetch((url) => {
      const page = Number(new URL(url).searchParams.get("page"))
      pages.push(page)
      const full = Array.from({ length: 100 }, (_, i) => rawProject(page * 1000 + i, `a/p${i}`))
      return page < 3 ? paged(full, { "x-next-page": String(page + 1) }) : paged(full.slice(0, 5))
    })

    const result = await client((c) => c.listProjects("glpat-abc", { id: 10, kind: "group" }))

    expect(pages).toEqual([1, 2, 3])
    expect(result).toMatchObject({ truncated: false })
    expect(result.projects).toHaveLength(205)
  })

  it("fails a namespace's projects still listing after FORGE_HTTP.listMillis, rather than calling them truncated", async () => {
    const held = makeHeldFetch()
    globalThis.fetch = held.fetch
    const error = await Effect.runPromise(
      paced(
        Effect.flip(
          Effect.gen(function* () {
            return yield* (yield* GitLabClient).listProjects("glpat-abc", { id: 10, kind: "group" })
          }).pipe(Effect.provide(GitLabHttpClientLive)),
        ),
        held,
        {
          stepMillis: stepToReadPages(4),
          steps: 10,
          respond: (url) => {
            const page = Number(new URL(url).searchParams.get("page"))
            return paged(
              Array.from({ length: 100 }, (_, i) => rawProject(page * 1000 + i, `a/p${page}-${i}`)),
              { "x-next-page": String(page + 1) },
            )
          },
        },
      ),
    )
    expect(error).toMatchObject({ _tag: "GitLabApiError", status: 200, answer: "unusable" })
    expect(error.message).toContain("more than 2 minutes")
    expect(error.message).toContain("4 pages (400 projects)")
    expect(error.message).toContain("the list is incomplete")
  })

  it("refuses a namespace id that is not a number, without a request", async () => {
    let calls = 0
    mockFetch(() => {
      calls++
      return paged([])
    })

    const error = await Effect.runPromise(
      Effect.flip(
        Effect.gen(function* () {
          const c = yield* GitLabClient
          return yield* c.listProjects("glpat-abc", {
            id: "10/../../users" as unknown as number,
            kind: "group",
          })
        }).pipe(Effect.provide(GitLabHttpClientLive)),
      ),
    )

    expect(error).toMatchObject({
      status: 0,
      answer: "neverAsked",
      message: "invalid GitLab group id: 10/../../users",
    })
    expect(calls).toBe(0)
  })

  it("lists branches then tags of a project addressed by its encoded path", async () => {
    const urls: string[] = []
    mockFetch((url) => {
      urls.push(url)
      return new URL(url).pathname.endsWith("/tags")
        ? paged([{ name: "v1.0.0" }])
        : paged([{ name: "main" }, { name: "feature" }])
    })

    const refs = await client((c) =>
      c.listRefs("glpat-abc", "acme/platform", "infra", undefined, SELF_HOSTED),
    )

    expect(refs).toEqual([
      { ref: "main", type: "branch" },
      { ref: "feature", type: "branch" },
      { ref: "v1.0.0", type: "tag" },
    ])
    expect(urls.map((u) => new URL(u).origin + new URL(u).pathname).sort()).toEqual([
      `${SELF_HOSTED}/api/v4/projects/acme%2Fplatform%2Finfra/repository/branches`,
      `${SELF_HOSTED}/api/v4/projects/acme%2Fplatform%2Finfra/repository/tags`,
    ])
  })

  it("lists only the refs whose name holds the query, in any case, as GitHub's client does", async () => {
    mockFetch((url) =>
      new URL(url).pathname.endsWith("/tags")
        ? paged([{ name: "v1.0.0" }, { name: "Feature-v2" }])
        : paged([{ name: "main" }, { name: "feature" }]),
    )

    const refs = await client((c) => c.listRefs("glpat-abc", "acme", "infra", "FEAT", SELF_HOSTED))

    expect(refs).toEqual([
      { ref: "feature", type: "branch" },
      { ref: "Feature-v2", type: "tag" },
    ])
  })

  it.each([
    ["..", "..", "..%2F.."],
    [".", "", ".%2F"],
  ])("keeps the project %s/%s in one path segment", async (owner, repo, segment) => {
    const paths: string[] = []
    mockFetch((url) => {
      paths.push(new URL(url).pathname)
      return paged([])
    })

    await client((c) => c.listRefs("glpat-abc", owner, repo, undefined, SELF_HOSTED))

    expect(paths.sort()).toEqual([
      `/api/v4/projects/${segment}/repository/branches`,
      `/api/v4/projects/${segment}/repository/tags`,
    ])
  })
})

describe("GitLabHttpClient over a replaced origin resolver", () => {
  it("sends an instance's requests where the resolver says, given the strictly parsed instance URL", async () => {
    const asked: string[] = []
    const client = makeGitLabHttpClient((baseUrl) => {
      asked.push(baseUrl)
      return "http://127.0.0.1:9/standin"
    })
    const urls: string[] = []
    mockFetch((url) => {
      urls.push(url)
      return url.endsWith("/user")
        ? json({ id: 1, username: "tanuki", name: "Tanuki" })
        : json({ scopes: ["api"], expires_at: null })
    })

    const valid = await Effect.runPromise(client.validateToken("glpat-x", "GitLab.example.com"))
    const bad = await Effect.runPromise(Effect.result(client.validateToken("glpat-x", "not a url")))

    expect(valid.user.login).toBe("tanuki")
    expect(asked).toEqual(["https://gitlab.example.com"])
    expect(urls[0]).toBe("http://127.0.0.1:9/standin/api/v4/user")
    expect(urls.every((url) => url.startsWith("http://127.0.0.1:9/standin/"))).toBe(true)
    expect(bad._tag).toBe("Failure")
  })

  it("asks the resolver for gitlab.com when no instance is named", async () => {
    const asked: string[] = []
    const client = makeGitLabHttpClient((baseUrl) => {
      asked.push(baseUrl)
      return "http://127.0.0.1:9"
    })
    mockFetch(() => json({ id: 1, username: "tanuki" }))

    await Effect.runPromise(client.validateToken("glpat-x"))

    expect(asked[0]).toBe("https://gitlab.com")
  })
})

// fetch follows a redirect anywhere, and Bun and Node send PRIVATE-TOKEN to the new origin, even over http.
describe("GitLabHttpClient over a redirect, at a TLS stand-in", () => {
  const TOKEN = "fake-gitlab-token-0001"
  const USER = { id: 1, username: "tanuki", name: "Tanuki" }
  const running: Array<ReturnType<typeof serveForge>> = []
  const started = (...args: Parameters<typeof serveForge>) => {
    const server = serveForge(...args)
    running.push(server)
    return server
  }
  afterEach(async () => {
    await Promise.all(running.splice(0).map((server) => server.stop()))
  })
  const failureOf = async <A>(effect: Effect.Effect<A, GitLabApiError>) => {
    const result = await Effect.runPromise(Effect.result(effect))
    if (result._tag === "Success") throw new Error("the request succeeded")
    const { status, answer, message } = result.failure
    return [status, answer, message]
  }
  const redirect = (status: number, location: string) =>
    new Response(null, { status, headers: { location } })

  // otherHost is another port on the forge's own host: a check of scheme and host alone would pass it.
  it("sends the token nowhere a 401's PRIVATE-TOKEN retry is redirected: not over http, nor to another host or port", async () => {
    globalThis.fetch = trustingTestCa(originalFetch)
    const overHttp = started(() => json(USER), { tls: false })
    const otherHost = started(() => json(USER))
    const elsewhere = [
      overHttp.origin,
      `https://localhost:${new URL(otherHost.origin).port}`,
      otherHost.origin,
    ]
    const forges = elsewhere.map((to) =>
      started((request) =>
        request.headers.get("private-token") === null
          ? new Response("401 Unauthorized", { status: 401 })
          : redirect(302, `${to}/api/v4/user`),
      ),
    )
    const failures = []
    for (const forge of forges)
      failures.push(await failureOf(makeGitLabHttpClient().validateToken(TOKEN, forge.origin)))

    expect(failures).toEqual(
      forges.map((forge, i) => [
        302,
        "unusable",
        `GitLab at ${forge.origin} redirected a request to ${elsewhere[i]}: Runbooks follows a redirect only within the same https:// origin, so a token goes nowhere else.`,
      ]),
    )
    for (const forge of forges)
      expect(
        forge.got.map(({ authorization, privateToken }) => [authorization, privateToken]),
      ).toEqual([
        [`Bearer ${TOKEN}`, null],
        [null, TOKEN],
      ])
    expect([overHttp.got, otherHost.got]).toEqual([[], []])
  })

  it("sends the PRIVATE-TOKEN retry nowhere it is redirected to http:// at its own host and port", async () => {
    globalThis.fetch = trustingTestCa(originalFetch)
    const forge = started((request, origin) =>
      request.headers.get("private-token") === null
        ? new Response("401 Unauthorized", { status: 401 })
        : redirect(302, `${origin.replace(/^https:/, "http:")}/api/v4/user`),
    )

    expect(await failureOf(makeGitLabHttpClient().validateToken(TOKEN, forge.origin))).toEqual([
      302,
      "unusable",
      `GitLab at ${forge.origin} redirected a request to http://${forge.host}: Runbooks follows a redirect only within the same https:// origin, so a token goes nowhere else.`,
    ])
    expect(forge.got.map(({ privateToken }) => privateToken)).toEqual([null, TOKEN])
  })

  it("follows a redirect within its own https origin, the token with it, at most 5 times", async () => {
    globalThis.fetch = trustingTestCa(originalFetch)
    const moved = started((request) =>
      new URL(request.url).pathname === "/api/v4/user"
        ? redirect(301, "/api/v4/moved/user")
        : json(USER),
    )
    const looping = started((request) => redirect(302, `${new URL(request.url).pathname}?again`))

    const valid = await Effect.runPromise(makeGitLabHttpClient().validateToken(TOKEN, moved.origin))
    const failure = await failureOf(makeGitLabHttpClient().validateToken(TOKEN, looping.origin))

    expect(valid.user.login).toBe("tanuki")
    expect(moved.got.slice(0, 2).map(({ path, authorization }) => [path, authorization])).toEqual([
      ["/api/v4/user", `Bearer ${TOKEN}`],
      ["/api/v4/moved/user", `Bearer ${TOKEN}`],
    ])
    expect(failure).toEqual([
      302,
      "unusable",
      `GitLab at ${looping.origin} redirected a request more than 5 times.`,
    ])
    expect(looping.got).toHaveLength(6)
  })

  it("follows no redirect from an http:// instance, even within it, and takes a 3xx with no location as the answer", async () => {
    globalThis.fetch = trustingTestCa(originalFetch)
    const overHttp = started(
      (request) =>
        new URL(request.url).pathname === "/api/v4/user"
          ? redirect(301, "/api/v4/moved/user")
          : json(USER),
      { tls: false },
    )
    const nowhere = started(() => new Response(null, { status: 302 }))

    const failures = [
      await failureOf(makeGitLabHttpClient().validateToken(TOKEN, overHttp.origin)),
      await failureOf(makeGitLabHttpClient().validateToken(TOKEN, nowhere.origin)),
    ]

    expect(failures).toEqual([
      [
        301,
        "unusable",
        `GitLab at ${overHttp.origin} redirected a request to ${overHttp.origin}: Runbooks follows a redirect only within the same https:// origin, so a token goes nowhere else.`,
      ],
      [302, undefined, "302 Found"],
    ])
    expect(overHttp.got.map(({ path }) => path)).toEqual(["/api/v4/user"])
    expect(nowhere.got.map(({ path }) => path)).toEqual(["/api/v4/user"])
  })

  it("follows a POST's 307 or 308 with its body, and no 302, which fetch would resend as a GET", async () => {
    globalThis.fetch = trustingTestCa(originalFetch)
    const params = {
      owner: "group",
      repo: "infra",
      title: "T",
      baseBranch: "main",
      headBranch: "feat",
    }
    const forge = (status: number) =>
      started((request) =>
        new URL(request.url).pathname.startsWith("/moved/")
          ? json({
              web_url: "https://gitlab.example.com/group/infra/-/merge_requests/42",
              iid: 42,
              source_branch: "feat",
            })
          : redirect(status, `/moved${new URL(request.url).pathname}`),
      )
    const [kept, kept308, refused] = [forge(307), forge(308), forge(302)]

    const opened = await Effect.runPromise(
      makeGitLabHttpClient().createPullRequest(TOKEN, params, kept.origin),
    )
    const opened308 = await Effect.runPromise(
      makeGitLabHttpClient().createPullRequest(TOKEN, params, kept308.origin),
    )
    const failure = await failureOf(
      makeGitLabHttpClient()
        .createPullRequest(TOKEN, params, refused.origin)
        .pipe(Effect.catchTag("OpenRequestExists", Effect.die)),
    )

    expect([opened.number, opened308.number]).toEqual([42, 42])
    const sent = JSON.stringify({ source_branch: "feat", target_branch: "main", title: "T" })
    expect(kept.got.map(({ method, path, body }) => [method, path, body])).toEqual([
      ["POST", "/api/v4/projects/group%2Finfra/merge_requests", sent],
      ["POST", "/moved/api/v4/projects/group%2Finfra/merge_requests", sent],
    ])
    expect(kept308.got.map(({ method, path, body }) => [method, path, body])).toEqual([
      ["POST", "/api/v4/projects/group%2Finfra/merge_requests", sent],
      ["POST", "/moved/api/v4/projects/group%2Finfra/merge_requests", sent],
    ])
    expect(failure).toEqual([
      302,
      "unusable",
      `GitLab at ${refused.origin} answered a POST request with 302, which would resend it as a GET: Runbooks follows only a 307 or 308 for it.`,
    ])
    expect(refused.got.map(({ method }) => method)).toEqual(["POST"])
  })

  it("follows a GET's 303 and a HEAD's 302 within its own https origin", async () => {
    globalThis.fetch = trustingTestCa(originalFetch)
    const forge = started((request) =>
      new URL(request.url).pathname === "/moved"
        ? json(USER)
        : redirect(request.method === "HEAD" ? 302 : 303, "/moved"),
    )
    const http = makeForgeHttp("GitLab", ({ message }) => new Error(message))

    const answers = await Effect.runPromise(
      Effect.all([
        http.send(`${forge.origin}/start`),
        http.send(`${forge.origin}/start`, { method: "HEAD" }),
      ]),
    )

    expect(answers.map(({ status }) => status)).toEqual([200, 200])
    expect(forge.got.map(({ method, path }) => [method, path])).toEqual([
      ["GET", "/start"],
      ["GET", "/moved"],
      ["HEAD", "/start"],
      ["HEAD", "/moved"],
    ])
  })
})
