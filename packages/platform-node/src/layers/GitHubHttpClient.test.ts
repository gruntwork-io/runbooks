import { describe, it, expect, afterEach } from "bun:test"
import { Cause, Effect, Exit, Fiber, Option, Redacted } from "effect"
import { TestClock } from "effect/testing"
import { ERROR_TEXT_BOUNDS } from "@runbooks/core/services/ProcessSpawner"
import { UNPARSEABLE_FORGE_HOSTS } from "@runbooks/core/test-utils/unparseableForgeHosts"
import { forgeClientContract, type ForgeScene } from "@runbooks/core/test-utils/forgeClientContract"
import { FORGE_HTTP } from "./forgeHttp.ts"
import { GitHubHttpClientLive, makeGitHubHttpClient } from "./GitHubHttpClient.ts"
import {
  makeFakeFetch,
  makeHangingFetch,
  makeHeldFetch,
  paced,
  stepToReadPages,
} from "../test-utils/FakeFetch.ts"
import { serveForge, trustingTestCa } from "../test-utils/TlsStandIn.ts"
import { GitHubClient, type GitHubClientShape } from "@runbooks/core/services/GitHubClient"
import type { PullRequestParams } from "@runbooks/core/services/ForgeClient"
import { GitHubApiError } from "@runbooks/core/errors"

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

const jsonBody = (init?: RequestInit): unknown =>
  typeof init?.body === "string" && init.body ? JSON.parse(init.body) : undefined

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })

const withClient = <A, E>(effect: Effect.Effect<A, E, GitHubClient>) =>
  effect.pipe(Effect.provide(GitHubHttpClientLive))

const createAnswer = (scene: ForgeScene) => {
  const refusedFor = (error: object) =>
    json({ message: "Validation Failed", errors: [{ resource: "PullRequest", ...error }] }, 422)
  switch (scene) {
    case "opened":
    case "labelsRefused":
      return json(
        { html_url: "https://github.com/acme/infra/pull/7", number: 7, head: { ref: "add-vpc" } },
        201,
      )
    case "alreadyOpen":
      return refusedFor({
        code: "custom",
        message: "A pull request already exists for acme:add-vpc.",
      })
    case "refused":
      return json({ message: "Resource not accessible by personal access token" }, 403)
    case "noSuchBase":
      return refusedFor({ field: "base", code: "invalid" })
  }
}

forgeClientContract("GitHubHttpClient", {
  client: () => makeGitHubHttpClient(),
  arrange: (scene) =>
    mockFetch((url) => {
      if (url.endsWith("/pulls")) return createAnswer(scene)
      return scene === "labelsRefused" ? json({ message: "Validation Failed" }, 422) : json([])
    }),
  labelsAlone: true,
})

describe("GitHubHttpClient bounds", () => {
  const REPO = {
    id: 42,
    name: "infra",
    full_name: "acme/infra",
    private: true,
    default_branch: "main",
    owner: { id: 991 },
  }
  const getRepo = Effect.gen(function* () {
    const client = yield* GitHubClient
    return yield* client.getRepo("ghp_test", "acme", "infra")
  })
  const listLabels = Effect.gen(function* () {
    const client = yield* GitHubClient
    return yield* client.listLabels("ghp_test", "acme", "infra")
  })
  const listRefs = Effect.gen(function* () {
    const client = yield* GitHubClient
    return yield* client.listRefs("ghp_test", "acme", "infra")
  })

  it("gives up its request when the call is interrupted", async () => {
    const hanging = makeHangingFetch()
    globalThis.fetch = hanging.fetch
    const result = await Effect.runPromise(withClient(Effect.timeoutOption(getRepo, 20)))
    expect(result).toEqual(Option.none())
    expect(hanging.signals.map((signal) => signal?.aborted)).toEqual([true])
  })

  it("fails a request with no answer within FORGE_HTTP.requestMillis, as a network failure", async () => {
    globalThis.fetch = makeHangingFetch().fetch
    const error = await Effect.runPromise(
      withClient(
        Effect.gen(function* () {
          const call = yield* Effect.forkChild(Effect.flip(getRepo), { startImmediately: true })
          yield* TestClock.adjust(FORGE_HTTP.requestMillis)
          return yield* Fiber.join(call)
        }).pipe(Effect.provide(TestClock.layer())),
      ),
    )
    expect(error).toMatchObject({
      _tag: "GitHubApiError",
      status: 0,
      kind: "network",
      message: "GitHub did not answer within 30 seconds.",
    })
    expect(error.answer).toBeUndefined()
  })

  const readTo = (
    pull: (controller: ReadableStreamDefaultController<Uint8Array>) => void | Promise<void>,
  ) => new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 })
  const lost = () =>
    new TypeError("terminated", {
      cause: Object.assign(new Error("other side closed"), { code: "ECONNRESET" }),
    })

  it("says an answer broke off when its connection was lost past its headers, with its status", async () => {
    mockFetch(
      () =>
        new Response(
          readTo((controller) => controller.error(lost())),
          { status: 403 },
        ),
    )
    const error = await Effect.runPromise(withClient(Effect.flip(getRepo)))
    expect(error).toMatchObject({
      _tag: "GitHubApiError",
      status: 403,
      answer: "unusable",
      message: "GitHub's answer broke off: other side closed (ECONNRESET)",
    })
    expect(error.kind).toBeUndefined()
  })

  it("says an answer wasn't complete when it goes on past FORGE_HTTP.requestMillis, with its status", async () => {
    const reading = Promise.withResolvers<void>()
    mockFetch(
      () =>
        new Response(
          readTo(() => {
            reading.resolve()
            return new Promise<void>(() => {})
          }),
          { status: 201 },
        ),
    )
    const error = await Effect.runPromise(
      withClient(
        Effect.gen(function* () {
          const call = yield* Effect.forkChild(Effect.flip(getRepo), { startImmediately: true })
          yield* Effect.promise(() => reading.promise)
          yield* TestClock.adjust(FORGE_HTTP.requestMillis)
          return yield* Fiber.join(call)
        }).pipe(Effect.provide(TestClock.layer())),
      ),
    )
    expect(error).toMatchObject({
      _tag: "GitHubApiError",
      status: 201,
      answer: "unusable",
      message: "GitHub's answer wasn't complete within 30 seconds.",
    })
    expect(error.kind).toBeUndefined()
  })

  it("says no answer came when the connection was lost before one, a redirect it followed aside", async () => {
    const asked: string[] = []
    globalThis.fetch = makeFakeFetch((input) => {
      asked.push(urlOf(input))
      return asked.length === 2
        ? Promise.resolve(new Response(null, { status: 307, headers: { location: "/moved" } }))
        : Promise.reject(lost())
    })
    const failures = [
      await Effect.runPromise(withClient(Effect.flip(getRepo))),
      await Effect.runPromise(withClient(Effect.flip(getRepo))),
    ]
    expect(asked.slice(1)).toEqual([
      "https://api.github.com/repos/acme/infra",
      "https://api.github.com/moved",
    ])
    for (const failure of failures) {
      expect(failure).toMatchObject({ status: 0, kind: "network" })
      expect(failure.answer).toBeUndefined()
    }
  })

  it.each([
    ["a line break", 0x0a],
    ["a NUL", 0x00],
    ["an escape", 0x1b],
    ["a letter past Latin-1", 0x100],
  ])("sends no request with a token that has %s in it, and quotes none of it", async (_, code) => {
    let asked = 0
    mockFetch(() => {
      asked++
      return json({ login: "octocat" })
    })
    const token = `ghp_made${String.fromCodePoint(code)}up`
    const error = await Effect.runPromise(Effect.flip(makeGitHubHttpClient().validateToken(token)))
    expect(error).toMatchObject({
      _tag: "GitHubApiError",
      status: 0,
      answer: "neverAsked",
      message:
        "Runbooks sent GitHub no request: the token has a character that a request can't carry.",
    })
    expect(asked).toBe(0)
  })

  it("sends a token that ends in a line break, which a request leaves out", async () => {
    mockFetch((_, init) =>
      json({ login: new Headers(init?.headers).get("authorization") ?? "none" }),
    )
    const { user } = await Effect.runPromise(makeGitHubHttpClient().validateToken("ghp_made_up\n"))
    expect(user.login).toBe("Bearer ghp_made_up")
  })

  it("fails an answer its schema does not take, quoting none of it", async () => {
    mockFetch(() => json({ ...REPO, id: "plugin-text-4242" }))
    const error = await Effect.runPromise(withClient(Effect.flip(getRepo)))
    expect(error).toMatchObject({ _tag: "GitHubApiError", status: 200, answer: "unusable" })
    expect(error.message).toBe("GitHub answered with a repository this app cannot read.")
  })

  it("fails an answer longer than FORGE_HTTP.maxBodyBytes", async () => {
    mockFetch(() => json([{ name: "x".repeat(FORGE_HTTP.maxBodyBytes) }]))
    const error = await Effect.runPromise(withClient(Effect.flip(listLabels)))
    expect(error).toMatchObject({
      _tag: "GitHubApiError",
      status: 200,
      answer: "unusable",
      message: "GitHub answered with more than 8 MiB.",
    })
  })

  it("fails an answer that says it is longer than FORGE_HTTP.maxBodyBytes, reading none of it", async () => {
    mockFetch(
      () =>
        new Response("[]", {
          status: 502,
          headers: { "Content-Length": String(FORGE_HTTP.maxBodyBytes + 1) },
        }),
    )
    const error = await Effect.runPromise(withClient(Effect.flip(listLabels)))
    expect(error).toMatchObject({
      status: 502,
      answer: "unusable",
      message: "GitHub answered with more than 8 MiB.",
    })
  })

  it("reads a character split between two chunks of an answer", async () => {
    const bytes = new TextEncoder().encode(JSON.stringify([{ name: "café" }]))
    const split = bytes.indexOf(0xc3) + 1
    mockFetch(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(bytes.slice(0, split))
              controller.enqueue(bytes.slice(split))
              controller.close()
            },
          }),
        ),
    )
    expect(await Effect.runPromise(withClient(listLabels))).toEqual({
      names: ["café"],
      truncated: false,
    })
  })

  it("lists the first FORGE_HTTP.maxPages pages of a longer list of labels and says it is cut, having read no more", async () => {
    let pages = 0
    mockFetch(() => {
      pages++
      return json(Array.from({ length: 100 }, (_, i) => ({ name: `label-${pages}-${i}` })))
    })
    const listed = await Effect.runPromise(withClient(listLabels))
    expect(listed.truncated).toBe(true)
    expect(listed.names).toHaveLength(100 * FORGE_HTTP.maxPages)
    expect(listed.names[0]).toBe("label-1-0")
    expect(listed.names.at(-1)).toBe(`label-${FORGE_HTTP.maxPages}-99`)
    expect(pages).toBe(FORGE_HTTP.maxPages)
  })

  it("fails a list of branches longer than FORGE_HTTP.maxPages pages, having read no more", async () => {
    let pages = 0
    mockFetch((url) => {
      if (!url.includes("/branches")) return json([])
      pages++
      return json(Array.from({ length: 100 }, (_, i) => ({ name: `branch-${pages}-${i}` })))
    })
    const error = await Effect.runPromise(withClient(Effect.flip(listRefs)))
    expect(error).toMatchObject({
      _tag: "GitHubApiError",
      status: 200,
      answer: "unusable",
      message: `GitHub listed more than ${FORGE_HTTP.maxPages} pages of branches.`,
    })
    expect(pages).toBe(FORGE_HTTP.maxPages)
  })

  const refusalOf = async (body: string) => {
    mockFetch(() => new Response(body, { status: 422 }))
    return (await Effect.runPromise(Effect.flip(withClient(getRepo)))).message
  }

  it.each([
    [
      "its message",
      { message: "Resource not accessible by integration", documentation_url: "https://docs" },
      "Resource not accessible by integration",
    ],
    [
      "its message, then each of its errors",
      {
        message: "Validation Failed",
        errors: [
          { resource: "PullRequest", code: "custom", message: "No commits between main and x" },
          { resource: "PullRequest", field: "base", code: "invalid" },
          "Name is too long",
        ],
      },
      "Validation Failed: No commits between main and x; base invalid; Name is too long",
    ],
  ])("gives a refusal as %s", async (_, body, message) => {
    expect(await refusalOf(JSON.stringify(body))).toBe(message)
  })

  it.each(["<html>Forbidden</html>", '{"documentation_url":"https://docs"}', '{"message":""}'])(
    "gives a refusal with no words as its body: %s",
    async (body) => {
      expect(await refusalOf(body)).toBe(body)
    },
  )

  it("cuts a refusal's long message as ERROR_TEXT_BOUNDS cuts a line", async () => {
    const { lineChars } = ERROR_TEXT_BOUNDS
    const message = await refusalOf(JSON.stringify({ message: "x".repeat(lineChars + 9) }))
    expect(message).toBe(`${"x".repeat(lineChars)} [9 more characters]`)
  })

  it("quotes a refused answer's body as ERROR_TEXT_BOUNDS keeps a failure's text", async () => {
    const lines = Array.from({ length: 200 }, (_, i) => `${i}:${"x".repeat(5_000)}`)
    mockFetch(() => new Response(lines.join("\n"), { status: 500 }))
    const error = await Effect.runPromise(Effect.flip(withClient(getRepo)))
    expect(error).toMatchObject({ _tag: "GitHubApiError", status: 500 })
    const quoted = error.message.split("\n")
    const { headLines, tailLines, lineChars } = ERROR_TEXT_BOUNDS
    expect(quoted).toHaveLength(headLines + 1 + tailLines)
    expect(quoted[0]).toBe(`0:${"x".repeat(lineChars - 2)} [4002 more characters]`)
    expect(quoted[headLines]).toBe(`[${200 - headLines - tailLines} lines left out]`)
    expect(quoted.at(-1)).toBe(`199:${"x".repeat(lineChars - 4)} [4004 more characters]`)
  })

  it("says a refused answer's status when it has no body, with or without its reason", async () => {
    mockFetch(() => new Response(null, { status: 502, statusText: "Bad Gateway" }))
    const named = await Effect.runPromise(Effect.flip(withClient(getRepo)))
    expect(named).toMatchObject({ _tag: "GitHubApiError", status: 502, message: "502 Bad Gateway" })
    // HTTP/2 has no reason phrase.
    mockFetch(() => new Response(null, { status: 502 }))
    const bare = await Effect.runPromise(Effect.flip(withClient(getRepo)))
    expect(bare).toMatchObject({ _tag: "GitHubApiError", status: 502, message: "502" })
  })

  it("reads a list whose pages hold FORGE_HTTP.maxListBytes, and no more", async () => {
    const pageOf = (count: number, bytes: number) => {
      const short = JSON.stringify(Array.from({ length: count }, (_, i) => ({ name: `${i}` })))
      return JSON.stringify(
        Array.from({ length: count }, (_, i) => ({
          name: `${i}`.padEnd(`${i}`.length + (i === 0 ? bytes - short.length : 0), "x"),
        })),
      )
    }
    const pages = 8
    const each = FORGE_HTTP.maxListBytes / pages
    const full = pageOf(100, each)
    const last = pageOf(1, each)
    let asked = 0
    mockFetch(() => {
      asked++
      return new Response(asked < pages ? full : last)
    })
    expect([full.length, last.length, each * pages]).toEqual([each, each, FORGE_HTTP.maxListBytes])
    const listed = await Effect.runPromise(withClient(listLabels))
    expect(listed.names).toHaveLength(100 * (pages - 1) + 1)
    expect(listed.truncated).toBe(false)
    expect(asked).toBe(pages)
  })

  it("fails a list whose pages hold more than FORGE_HTTP.maxListBytes, having read no more", async () => {
    const page = JSON.stringify(
      Array.from({ length: 100 }, (_, i) => ({ name: `${i}`.padEnd(75_000, "x") })),
    )
    const needed = Math.floor(FORGE_HTTP.maxListBytes / page.length) + 1
    let pages = 0
    mockFetch(() => {
      pages++
      return new Response(page)
    })
    const error = await Effect.runPromise(withClient(Effect.flip(listLabels)))
    expect(error).toMatchObject({
      _tag: "GitHubApiError",
      status: 200,
      answer: "unusable",
      message: `GitHub listed more than 64 MiB of labels.`,
    })
    expect(pages).toBe(needed)
  })

  describe("a list's FORGE_HTTP.listMillis", () => {
    const fullPage = (page: number) =>
      Array.from({ length: 100 }, (_, i) => ({ name: `label-${page}-${i}` }))
    const pageNumber = (url: string) => Number(new URL(url).searchParams.get("page"))

    it("fails a list still going after it, saying what it read, and cancels its request in flight", async () => {
      const held = makeHeldFetch()
      globalThis.fetch = held.fetch
      const error = await Effect.runPromise(
        paced(Effect.flip(withClient(listLabels)), held, {
          stepMillis: stepToReadPages(5),
          steps: 10,
          respond: (url) => json(fullPage(pageNumber(url))),
        }),
      )
      expect(error).toMatchObject({ _tag: "GitHubApiError", status: 200, answer: "unusable" })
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

    it("reads a list that ends within it", async () => {
      const held = makeHeldFetch()
      globalThis.fetch = held.fetch
      const labels = await Effect.runPromise(
        paced(withClient(listLabels), held, {
          stepMillis: stepToReadPages(5) * 0.95,
          steps: 10,
          respond: (url) =>
            json(pageNumber(url) < 6 ? fullPage(pageNumber(url)) : [{ name: "last" }]),
        }),
      )
      expect(labels.names).toHaveLength(501)
      expect(labels.names.at(-1)).toBe("last")
      expect(labels.truncated).toBe(false)
    })

    it("leaves each of a list's requests FORGE_HTTP.requestMillis", async () => {
      globalThis.fetch = makeHangingFetch().fetch
      const error = await Effect.runPromise(
        Effect.gen(function* () {
          const call = yield* Effect.forkChild(Effect.flip(withClient(listLabels)), {
            startImmediately: true,
          })
          yield* TestClock.adjust(FORGE_HTTP.requestMillis)
          return yield* Fiber.join(call)
        }).pipe(Effect.provide(TestClock.layer())),
      )
      expect(error).toMatchObject({
        status: 0,
        kind: "network",
        message: "GitHub did not answer within 30 seconds.",
      })
    })

    it("gives up a list's request when the call is interrupted", async () => {
      const hanging = makeHangingFetch()
      globalThis.fetch = hanging.fetch
      const result = await Effect.runPromise(withClient(Effect.timeoutOption(listLabels, 20)))
      expect(result).toEqual(Option.none())
      expect(hanging.signals.map((signal) => signal?.aborted)).toEqual([true])
    })
  })
})

describe("GitHubHttpClient immutable IDs", () => {
  it("listOrgs maps numeric org IDs from the API", async () => {
    mockFetch((url) => {
      if (url.includes("/user/orgs")) {
        return json([{ id: 991, login: "acme-corp", description: "Acme" }])
      }
      return new Response("not found", { status: 404 })
    })

    const result = await Effect.runPromise(
      withClient(
        Effect.gen(function* () {
          const client = yield* GitHubClient
          return yield* client.listOrgs("ghp_test")
        }),
      ),
    )

    expect(result).toEqual([{ id: 991, login: "acme-corp", name: "Acme" }])
  })

  it("listRepos maps repo and owner numeric IDs", async () => {
    mockFetch((url) => {
      if (url.includes("/orgs/acme-corp") && !url.includes("/repos")) {
        return json({ login: "acme-corp" })
      }
      if (url.includes("/orgs/acme-corp/repos")) {
        return json([
          {
            id: 42,
            name: "infra",
            full_name: "acme-corp/infra",
            private: true,
            default_branch: "main",
            owner: { id: 991 },
          },
        ])
      }
      return new Response("not found", { status: 404 })
    })

    const result = await Effect.runPromise(
      withClient(
        Effect.gen(function* () {
          const client = yield* GitHubClient
          return yield* client.listRepos("ghp_test", "acme-corp")
        }),
      ),
    )

    expect(result).toEqual([
      {
        id: 42,
        ownerId: 991,
        name: "infra",
        fullName: "acme-corp/infra",
        private: true,
        defaultBranch: "main",
      },
    ])
  })

  it("getRepo returns immutable repo and owner IDs", async () => {
    mockFetch((url) => {
      if (url.includes("/repos/acme-corp/infra")) {
        return json({
          id: 42,
          name: "infra",
          full_name: "acme-corp/infra",
          private: false,
          default_branch: "main",
          owner: { id: 991 },
        })
      }
      return new Response("not found", { status: 404 })
    })

    const result = await Effect.runPromise(
      withClient(
        Effect.gen(function* () {
          const client = yield* GitHubClient
          return yield* client.getRepo("ghp_test", "acme-corp", "infra")
        }),
      ),
    )

    expect(result).toEqual({
      id: 42,
      ownerId: 991,
      name: "infra",
      fullName: "acme-corp/infra",
      private: false,
      defaultBranch: "main",
    })
  })

  it("reads no repository whose id or owner's id is not a non-negative safe integer", async () => {
    const asked = (repo: { id: unknown; owner: { id: unknown } }) => {
      mockFetch(() =>
        json({
          ...repo,
          name: "infra",
          full_name: "acme/infra",
          private: false,
          default_branch: "main",
        }),
      )
      return Effect.runPromise(
        Effect.flip(
          withClient(
            Effect.gen(function* () {
              return yield* (yield* GitHubClient).getRepo("ghp_test", "acme", "infra")
            }),
          ),
        ),
      )
    }
    for (const bad of [1e300, 2 ** 53, -5, 1.5, "42", null]) {
      for (const repo of [
        { id: bad, owner: { id: 991 } },
        { id: 42, owner: { id: bad } },
      ])
        expect(await asked(repo), JSON.stringify(repo)).toMatchObject({
          _tag: "GitHubApiError",
          status: 200,
          answer: "unusable",
          message: "GitHub answered with a repository this app cannot read.",
        })
    }
  })

  it("reads a repository whose ids are the largest safe integer and zero", async () => {
    mockFetch(() =>
      json({
        id: Number.MAX_SAFE_INTEGER,
        name: "infra",
        full_name: "acme/infra",
        private: false,
        default_branch: "main",
        owner: { id: 0 },
      }),
    )
    const result = await Effect.runPromise(
      withClient(
        Effect.gen(function* () {
          return yield* (yield* GitHubClient).getRepo("ghp_test", "acme", "infra")
        }),
      ),
    )
    expect(result).toMatchObject({ id: Number.MAX_SAFE_INTEGER, ownerId: 0 })
  })
})

describe("GitHubHttpClient listRepos owner resolution", () => {
  const repo = (id: number, owner: string, name: string) => ({
    id,
    name,
    full_name: `${owner}/${name}`,
    private: false,
    default_branch: "main",
    owner: { id: id * 10, login: owner },
  })

  const listRepos = (owner: string, host?: string) =>
    withClient(
      Effect.gen(function* () {
        const client = yield* GitHubClient
        return yield* client.listRepos("ghp_test", owner, undefined, host)
      }),
    )

  it("lists only a user owner's repos, not every repo the token can reach", async () => {
    mockFetch((url) => {
      if (url.endsWith("/orgs/alice")) return new Response("not found", { status: 404 })
      if (url.includes("/user/repos")) {
        return json([repo(1, "Alice", "dotfiles"), repo(2, "acme", "infra")])
      }
      if (url.includes("/users/alice/repos")) return json([repo(1, "Alice", "dotfiles")])
      return new Response("not found", { status: 404 })
    })

    const result = await Effect.runPromise(listRepos("alice"))

    expect(result.map((r) => r.fullName)).toEqual(["Alice/dotfiles"])
  })

  it("lists another user's public repos alongside the ones shared with the token", async () => {
    const urls: string[] = []
    mockFetch((url) => {
      urls.push(url)
      if (url.endsWith("/orgs/bob")) return new Response("not found", { status: 404 })
      if (url.includes("/user/repos")) {
        return json([
          repo(2, "acme", "infra"),
          { ...repo(4, "bob", "secret"), private: true },
          repo(3, "bob", "site"),
        ])
      }
      if (url.includes("/users/bob/repos"))
        return json([repo(3, "bob", "site"), repo(5, "bob", "blog")])
      return new Response("not found", { status: 404 })
    })

    const result = await Effect.runPromise(listRepos("bob", "ghes.example.com"))

    expect(result.map((r) => r.fullName).sort()).toEqual(["bob/blog", "bob/secret", "bob/site"])
    for (const url of urls) expect(url.startsWith("https://ghes.example.com/api/v3/")).toBe(true)
  })

  it("falls back to the user's public repos when the token owns none of theirs", async () => {
    mockFetch((url) => {
      if (url.endsWith("/orgs/bob")) return new Response("not found", { status: 404 })
      if (url.includes("/user/repos")) return json([repo(2, "acme", "infra")])
      if (url.includes("/users/bob/repos")) return json([repo(3, "bob", "site")])
      return new Response("not found", { status: 404 })
    })

    const result = await Effect.runPromise(listRepos("bob"))

    expect(result.map((r) => r.fullName)).toEqual(["bob/site"])
  })

  it("reports a failed org check instead of listing the token's repos", async () => {
    const urls: string[] = []
    mockFetch((url) => {
      urls.push(url)
      if (url.endsWith("/orgs/acme")) return new Response("server error", { status: 500 })
      if (url.includes("/user/repos")) return json([repo(2, "acme", "infra")])
      return new Response("not found", { status: 404 })
    })

    const err = await Effect.runPromise(Effect.flip(listRepos("acme")))

    expect(err).toMatchObject({ _tag: "GitHubApiError", status: 500 })
    expect(urls.some((u) => u.includes("/user/repos"))).toBe(false)
  })
})

describe("GitHubHttpClient pull requests", () => {
  it("says a refusal is a rate limit for a 429, and for a 403 with GitHub's rate-limit headers, and not for a plain 403", async () => {
    const answers: ReadonlyArray<readonly [number, Record<string, string>]> = [
      [429, {}],
      [403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1767225600" }],
      [403, { "retry-after": "60" }],
      [403, { "retry-after": "" }],
      [403, { "x-ratelimit-remaining": " 0 " }],
      [403, { "x-ratelimit-remaining": "4999" }],
      [403, { "x-ratelimit-remaining": "1" }],
      [403, {}],
      [401, { "x-ratelimit-remaining": "0" }],
    ]
    const refusals = []
    for (const [status, headers] of answers) {
      mockFetch(
        () =>
          new Response(JSON.stringify({ message: "no" }), {
            status,
            headers: { "Content-Type": "application/json", ...headers },
          }),
      )
      const result = await Effect.runPromise(
        Effect.result(
          withClient(
            Effect.flatMap(GitHubClient, (c) => c.createPullRequest("ghp_t", params)),
          ).pipe(Effect.catchTag("OpenRequestExists", Effect.die)),
        ),
      )
      refusals.push(
        result._tag === "Failure" ? [result.failure.status, result.failure.rateLimited] : "opened",
      )
    }
    expect(refusals).toEqual([
      [429, true],
      [403, true],
      [403, true],
      [403, true],
      [403, true],
      [403, undefined],
      [403, undefined],
      [403, undefined],
      [401, undefined],
    ])
  })

  // The wait is measured with the Clock, a TestClock set far from real time so Date.now() would give other waits.
  it("says how long a rate limit's headers say to wait, by the Clock, and nothing for a time past or more than a day off", async () => {
    const NOW = Date.UTC(2031, 2, 1, 12, 0, 0)
    const reset = (s: number) => ({
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(NOW / 1000 + s),
    })
    const answers: ReadonlyArray<readonly [number, Record<string, string>]> = [
      [403, { "retry-after": "120" }],
      [429, { "retry-after": new Date(NOW + 30 * 60_000).toUTCString() }],
      [403, reset(600)],
      [403, { "retry-after": "60", ...reset(600) }],
      [403, { "retry-after": "", ...reset(300) }],
      [403, { "retry-after": "soon", ...reset(300) }],
      [429, { "retry-after": "86400" }],
      [429, { "retry-after": "86401" }],
      [403, reset(2 * 86_400)],
      [429, { "retry-after": "0" }],
      [429, { "retry-after": new Date(NOW - 60_000).toUTCString() }],
      [403, reset(-60)],
      [429, { "x-ratelimit-remaining": "5", "x-ratelimit-reset": String(NOW / 1000 + 300) }],
      [403, { "retry-after": "soon" }],
    ]
    const waits = []
    for (const [status, headers] of answers) {
      mockFetch(
        () =>
          new Response(JSON.stringify({ message: "no" }), {
            status,
            headers: { "Content-Type": "application/json", ...headers },
          }),
      )
      const result = await Effect.runPromise(
        Effect.result(
          withClient(
            Effect.gen(function* () {
              yield* TestClock.setTime(NOW)
              const client = yield* GitHubClient
              return yield* client
                .createPullRequest("ghp_t", params)
                .pipe(Effect.catchTag("OpenRequestExists", Effect.die))
            }),
          ).pipe(Effect.provide(TestClock.layer())),
        ),
      )
      waits.push(
        result._tag === "Failure"
          ? [result.failure.rateLimited, result.failure.retryAfterMillis]
          : "opened",
      )
    }
    expect<unknown>(waits).toEqual([
      [true, 120_000],
      [true, 30 * 60_000],
      [true, 600_000],
      [true, 60_000],
      [true, 300_000],
      [true, 300_000],
      [true, 86_400_000],
      [true, undefined],
      [true, undefined],
      [true, undefined],
      [true, undefined],
      [true, undefined],
      [true, undefined],
      [true, undefined],
    ])
  })

  const params: PullRequestParams = {
    owner: "o",
    repo: "r",
    title: "T",
    body: "B",
    baseBranch: "main",
    headBranch: "feat",
  }
  const opened = { url: "https://github.com/o/r/pull/42", number: 42, branch: "feat" }

  const recordPr = (labels: () => Response = () => json([{ name: "enhancement" }])) => {
    const calls: Array<{ url: string; method?: string | undefined; body?: unknown }> = []
    mockFetch((url, init) => {
      calls.push({ url, method: init?.method, body: jsonBody(init) })
      return url.endsWith("/pulls")
        ? json({ html_url: opened.url, number: 42, head: { ref: "feat" } }, 201)
        : labels()
    })
    return calls
  }

  const create = (p: PullRequestParams) =>
    Effect.runPromise(
      withClient(
        Effect.gen(function* () {
          const client = yield* GitHubClient
          return yield* client.createPullRequest("ghp_test", p)
        }),
      ),
    )

  it("createPullRequest with no labels makes one request, a POST to /pulls", async () => {
    const calls = recordPr()

    for (const labels of [undefined, []]) {
      calls.length = 0
      expect(await create({ ...params, labels })).toEqual(opened)
      expect(calls).toEqual([
        {
          url: "https://api.github.com/repos/o/r/pulls",
          method: "POST",
          body: { title: "T", body: "B", base: "main", head: "feat" },
        },
      ])
    }
  })

  it("createPullRequest opens the pull request, then POSTs its labels to its issue", async () => {
    const calls = recordPr()

    expect(await create({ ...params, labels: ["enhancement", "terraform"] })).toEqual(opened)
    expect(calls).toEqual([
      {
        url: "https://api.github.com/repos/o/r/pulls",
        method: "POST",
        body: { title: "T", body: "B", base: "main", head: "feat" },
      },
      {
        url: "https://api.github.com/repos/o/r/issues/42/labels",
        method: "POST",
        body: { labels: ["enhancement", "terraform"] },
      },
    ])
  })

  it("says a pull request is open already, in GitHub's words", async () => {
    mockFetch(() => createAnswer("alreadyOpen"))
    const failure = await Effect.runPromise(
      Effect.flip(withClient(makeGitHubHttpClient().createPullRequest("ghp_test", params))),
    )
    expect(failure).toMatchObject({
      _tag: "OpenRequestExists",
      refusal: "Validation Failed: A pull request already exists for acme:add-vpc.",
    })
  })

  it("answers with the pull request it opened, and why, when GitHub refuses its labels", async () => {
    recordPr(() => json({ message: "Validation Failed" }, 422))
    expect(await create({ ...params, labels: ["enhancement"] })).toEqual({
      ...opened,
      labelsRefused: "Validation Failed",
    })

    recordPr(() => new Response(null, { status: 502, statusText: "Bad Gateway" }))
    expect(await create({ ...params, labels: ["enhancement"] })).toEqual({
      ...opened,
      labelsRefused: "502 Bad Gateway",
    })

    recordPr(() => {
      throw new Error("")
    })
    expect(await create({ ...params, labels: ["enhancement"] })).toEqual({
      ...opened,
      labelsRefused: "status 0",
    })
  })
})

describe("GitHubHttpClient.findOpenPullRequest", () => {
  const query = { owner: "acme", repo: "infra", baseBranch: "main", headBranch: "add-vpc" }
  const pull = (over: Record<string, unknown> = {}) => ({
    html_url: "https://github.com/acme/infra/pull/20",
    number: 20,
    state: "open",
    head: { ref: "add-vpc", repo: { id: 1 } },
    base: { ref: "main", repo: { id: 1 } },
    ...over,
  })
  const find = (host?: string) =>
    Effect.runPromise(
      withClient(Effect.flatMap(GitHubClient, (c) => c.findOpenPullRequest("ghp_t", query, host))),
    )

  it("asks for the open pull requests from owner:branch into the base, every page, with the token, and gives the one from the same repository", async () => {
    const asked: Array<{ url: string; authorization: string | null }> = []
    mockFetch((url, init) => {
      asked.push({ url, authorization: new Headers(init?.headers).get("authorization") })
      return json([pull()])
    })
    expect(await find()).toEqual(
      Option.some({ url: "https://github.com/acme/infra/pull/20", number: 20, branch: "add-vpc" }),
    )
    expect(asked).toEqual([
      {
        url: "https://api.github.com/repos/acme/infra/pulls?head=acme%3Aadd-vpc&base=main&state=open&per_page=100&page=1",
        authorization: "Bearer ghp_t",
      },
    ])
  })

  it("reads the next page after a full one, and finds the pull request there", async () => {
    const pages: Array<string | null> = []
    mockFetch((url) => {
      const page = new URL(url).searchParams.get("page")
      pages.push(page)
      return json(
        page === "1"
          ? Array.from({ length: 100 }, (_, i) =>
              pull({ number: 100 + i, head: { ref: "add-vpc", repo: { id: 1000 + i } } }),
            )
          : [pull()],
      )
    })
    expect(await find()).toEqual(
      Option.some({ url: "https://github.com/acme/infra/pull/20", number: 20, branch: "add-vpc" }),
    )
    expect(pages).toEqual(["1", "2"])
  })

  it("asks the enterprise host it names", async () => {
    const urls: string[] = []
    mockFetch((url) => {
      urls.push(url)
      return json([])
    })
    expect(await find("ghes.example.com")).toEqual(Option.none())
    expect(urls).toEqual([
      "https://ghes.example.com/api/v3/repos/acme/infra/pulls?head=acme%3Aadd-vpc&base=main&state=open&per_page=100&page=1",
    ])
  })

  it("finds none from a fork's branch of the same name, or a deleted fork's, whatever the owner's name says", async () => {
    mockFetch(() =>
      json([
        pull({ head: { ref: "add-vpc", repo: { id: 2 } } }),
        pull({ head: { ref: "add-vpc", repo: null } }),
        pull({ head: { ref: "add-vpc" } }),
      ]),
    )
    expect(await find()).toEqual(Option.none())
  })

  it("finds none closed or merged, into another base, or from another branch", async () => {
    mockFetch(() =>
      json([
        pull({ state: "closed" }),
        pull({ state: "closed", merged_at: "2026-12-01T10:00:00Z" }),
        pull({ base: { ref: "develop", repo: { id: 1 } } }),
        pull({ head: { ref: "add-vpc-2", repo: { id: 1 } } }),
      ]),
    )
    expect(await find()).toEqual(Option.none())
  })

  it("gives the one from the same repository among a fork's", async () => {
    mockFetch(() =>
      json([
        pull({ number: 21, head: { ref: "add-vpc", repo: { id: 2 } } }),
        pull({ number: 22, html_url: "https://github.com/acme/infra/pull/22" }),
      ]),
    )
    expect(await find()).toEqual(
      Option.some({ url: "https://github.com/acme/infra/pull/22", number: 22, branch: "add-vpc" }),
    )
  })

  it("fails with GitHub's status when it refuses the list", async () => {
    mockFetch(() => json({ message: "Resource not accessible by integration" }, 403))
    const result = await Effect.runPromise(
      Effect.result(
        withClient(Effect.flatMap(GitHubClient, (c) => c.findOpenPullRequest("ghp_t", query))),
      ),
    )
    if (result._tag !== "Failure") throw new Error("a refused list was taken")
    expect(result.failure).toBeInstanceOf(GitHubApiError)
    expect(result.failure.status).toBe(403)
  })
})

describe("GitHubHttpClient.pullRequestState", () => {
  const read = (host?: string, number = 20) =>
    Effect.runPromise(
      withClient(
        Effect.flatMap(GitHubClient, (c) =>
          c.pullRequestState("ghp_t", { owner: "acme", repo: "infra", number }, host),
        ),
      ),
    )

  it("asks for the pull request by its number, with the token, on github.com or the enterprise host it names", async () => {
    const asked: Array<{ url: string; authorization: string | null }> = []
    mockFetch((url, init) => {
      asked.push({ url, authorization: new Headers(init?.headers).get("authorization") })
      return json({ state: "open", merged: false })
    })
    await read()
    await read("ghes.example.com", 3)
    expect(asked).toEqual([
      { url: "https://api.github.com/repos/acme/infra/pulls/20", authorization: "Bearer ghp_t" },
      {
        url: "https://ghes.example.com/api/v3/repos/acme/infra/pulls/3",
        authorization: "Bearer ghp_t",
      },
    ])
  })

  it("says open for an open pull request, merged for a merged one whatever its state says, and closed for a closed one", async () => {
    const stateOf = async (answer: Record<string, unknown>) => {
      mockFetch(() => json(answer))
      return read()
    }
    expect(await stateOf({ state: "open" })).toBe("open")
    expect(await stateOf({ state: "open", merged: false })).toBe("open")
    expect(await stateOf({ state: "closed", merged: true })).toBe("merged")
    expect(await stateOf({ state: "closed", merged: false })).toBe("closed")
    expect(await stateOf({ state: "closed" })).toBe("closed")
  })

  it("fails with GitHub's status when it refuses or doesn't know the pull request", async () => {
    for (const status of [401, 403, 404, 500]) {
      mockFetch(() => json({ message: "no" }, status))
      const result = await Effect.runPromise(
        Effect.result(
          withClient(
            Effect.flatMap(GitHubClient, (c) =>
              c.pullRequestState("ghp_t", { owner: "acme", repo: "infra", number: 9 }),
            ),
          ),
        ),
      )
      if (result._tag !== "Failure") throw new Error(`${status} was read`)
      expect(result.failure).toBeInstanceOf(GitHubApiError)
      expect(result.failure.status).toBe(status)
    }
  })

  it("fails when the answer is no pull request's", async () => {
    mockFetch(() => json({ message: "ok" }))
    const result = await Effect.runPromise(
      Effect.result(
        withClient(
          Effect.flatMap(GitHubClient, (c) =>
            c.pullRequestState("ghp_t", { owner: "acme", repo: "infra", number: 9 }),
          ),
        ),
      ),
    )
    expect(result._tag).toBe("Failure")
  })
})

describe("GitHubHttpClient OAuth device flow", () => {
  const startFlow = () =>
    Effect.runPromise(
      withClient(
        Effect.gen(function* () {
          const client = yield* GitHubClient
          return yield* client.startOAuthDeviceFlow("client-id", ["repo"])
        }),
      ),
    )

  const poll = () =>
    Effect.runPromise(
      withClient(
        Effect.gen(function* () {
          const client = yield* GitHubClient
          return yield* client.pollOAuthToken("client-id", "dev123")
        }),
      ),
    )

  const pollExit = () =>
    Effect.runPromiseExit(
      withClient(
        Effect.gen(function* () {
          const client = yield* GitHubClient
          return yield* client.pollOAuthToken("client-id", "dev123")
        }),
      ),
    )

  const deviceCode = {
    device_code: "dev123",
    user_code: "ABCD-1234",
    verification_uri: "https://github.com/login/device",
    interval: 5,
  }

  it("passes the device code's expires_in through", async () => {
    mockFetch(() => json({ ...deviceCode, expires_in: 600 }))

    expect(await startFlow()).toEqual({
      deviceCode: "dev123",
      userCode: "ABCD-1234",
      verificationUri: "https://github.com/login/device",
      interval: 5,
      expiresIn: 600,
    })
  })

  it("defaults expiresIn to GitHub's 15 minutes when expires_in is missing", async () => {
    mockFetch(() => json(deviceCode))

    expect((await startFlow()).expiresIn).toBe(900)
  })

  const startExit = () =>
    Effect.runPromiseExit(
      withClient(
        Effect.gen(function* () {
          const client = yield* GitHubClient
          return yield* client.startOAuthDeviceFlow("client-id", ["repo"])
        }),
      ),
    )

  const failureOf = <A>(exit: Exit.Exit<A, unknown>) => {
    if (Exit.isSuccess(exit)) throw new Error("it succeeded")
    const error = Cause.squash(exit.cause)
    if (!(error instanceof GitHubApiError))
      throw new Error(`not a GitHubApiError: ${String(error)}`)
    return error
  }

  it("polls every 5 seconds when the answer gives no interval (RFC 8628 §3.2)", async () => {
    const { interval: _interval, ...noInterval } = deviceCode
    mockFetch(() => json(noInterval))

    expect((await startFlow()).interval).toBe(5)
  })

  it("passes a long interval through as given: the provider bounds it", async () => {
    mockFetch(() => json({ ...deviceCode, interval: 1e9 }))

    expect((await startFlow()).interval).toBe(1e9)
  })

  it("refuses an interval or an expires_in that is no number of seconds, naming the field and quoting no value", async () => {
    const refusals = []
    for (const answer of [
      { ...deviceCode, interval: "five-seconds-0001" },
      { ...deviceCode, interval: -1 },
      { ...deviceCode, expires_in: "fifteen-minutes-0001" },
      { ...deviceCode, expires_in: 0 },
    ]) {
      mockFetch(() => json(answer))
      refusals.push(failureOf(await startExit()))
    }
    expect(refusals.map(({ status, message }) => [status, message])).toEqual([
      [200, "GitHub's device flow answered with a malformed interval"],
      [200, "GitHub's device flow answered with a malformed interval"],
      [200, "GitHub's device flow answered with a malformed expires_in"],
      [200, "GitHub's device flow answered with a malformed expires_in"],
    ])
  })

  it("refuses a slow_down whose interval is no number of seconds", async () => {
    mockFetch(() => json({ error: "slow_down", interval: "later-0001" }))

    const error = failureOf(await pollExit())
    expect([error.status, error.message]).toEqual([
      200,
      "GitHub's device flow answered with a malformed interval",
    ])
  })

  it("fails a device flow answer that is no JSON as any unreadable answer, quoting none of it", async () => {
    mockFetch(() => new Response("<html>device-page-0001</html>", { status: 200 }))
    const started = failureOf(await startExit())
    const polled = failureOf(await pollExit())

    expect(
      [started, polled].map(({ status, answer, message }) => [status, answer, message]),
    ).toEqual([
      [200, "unusable", "GitHub answered with a device code this app cannot read."],
      [200, "unusable", "GitHub answered with a token this app cannot read."],
    ])
  })

  it("reports slow_down with GitHub's new interval instead of plain pending", async () => {
    mockFetch(() => json({ error: "slow_down", interval: 10 }))

    expect(await poll()).toEqual({ _tag: "SlowDown", interval: 10 })
  })

  it("reports a slow_down without an interval as one", async () => {
    mockFetch(() => json({ error: "slow_down" }))

    expect(await poll()).toEqual({ _tag: "SlowDown" })
  })

  it("reports authorization_pending as plain pending", async () => {
    mockFetch(() => json({ error: "authorization_pending" }))

    expect(await poll()).toEqual({ _tag: "Pending" })
  })

  it("answers the person's refusal (access_denied) as a value, not an error", async () => {
    mockFetch(() => json({ error: "access_denied" }))

    expect(await poll()).toEqual({ _tag: "Denied" })
  })

  it("answers an expired device code (expired_token) as a value, not an error", async () => {
    mockFetch(() => json({ error: "expired_token" }))

    expect(await poll()).toEqual({ _tag: "Expired" })
  })

  it("gives the token it was granted, redacted", async () => {
    mockFetch(() => json({ access_token: "gho_granted" }))

    const granted = await poll()
    if (granted._tag !== "Granted") throw new Error(`expected Granted, got ${granted._tag}`)
    expect(Redacted.value(granted.token)).toBe("gho_granted")
    expect(JSON.stringify(granted)).not.toContain("gho_granted")
  })

  it("fails on an error code that is no terminal state, naming it", async () => {
    mockFetch(() => json({ error: "device_flow_disabled" }))

    const exit = await pollExit()
    expect(Exit.isFailure(exit)).toBe(true)
    expect(String(exit)).toContain("device_flow_disabled")
  })

  it("fails on an answer with neither a token nor an error", async () => {
    mockFetch(() => json({}))

    const exit = await pollExit()
    expect(Exit.isFailure(exit)).toBe(true)
  })

  it("takes an empty access_token with no error as no grant, and fails", async () => {
    mockFetch(() => json({ access_token: "" }))

    const exit = await pollExit()
    expect(Exit.isFailure(exit)).toBe(true)
    expect(String(exit)).toContain("neither a token nor an error")
  })
})

describe("GitHubHttpClient host routing", () => {
  const recordFetch = (respond: (url: string) => Response = () => json({})) => {
    const calls: Array<{ url: string; method: string; authorization?: string | undefined }> = []
    mockFetch((url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      calls.push({ url, method: init?.method ?? "GET", authorization: headers.Authorization })
      return respond(url)
    })
    return calls
  }

  const run = <A, E>(f: (client: GitHubClientShape) => Effect.Effect<A, E>) =>
    Effect.runPromise(withClient(Effect.flatMap(GitHubClient, f)))

  const runResult = <A, E>(f: (client: GitHubClientShape) => Effect.Effect<A, E>) =>
    Effect.runPromise(withClient(Effect.result(Effect.flatMap(GitHubClient, f))))

  const userResponse = () =>
    new Response(JSON.stringify({ login: "octocat" }), {
      status: 200,
      headers: { "Content-Type": "application/json", "X-OAuth-Scopes": "repo, read:org" },
    })

  describe("validateToken", () => {
    it("default (no host) still hits api.github.com", async () => {
      const calls = recordFetch(userResponse)
      const result = await run((c) => c.validateToken("ghp_x"))
      expect(result.user.login).toBe("octocat")
      expect(calls.map((c) => c.url)).toEqual(["https://api.github.com/user"])
    })

    it("github.com → https://api.github.com", async () => {
      const calls = recordFetch(userResponse)
      await run((c) => c.validateToken("ghp_x", "github.com"))
      expect(calls[0]!.url).toBe("https://api.github.com/user")
    })

    it("GHES → https://<host>/api/v3 (incl. port), token sent there", async () => {
      const calls = recordFetch(userResponse)
      const result = await run((c) => c.validateToken("ghp_x", "ghes.example.com:8443"))
      expect(result.scopes).toEqual(["repo", "read:org"])
      expect(calls).toEqual([
        {
          url: "https://ghes.example.com:8443/api/v3/user",
          method: "GET",
          authorization: "Bearer ghp_x",
        },
      ])
    })

    it("ghe.com tenant → https://api.<sub>.ghe.com", async () => {
      const calls = recordFetch(userResponse)
      await run((c) => c.validateToken("ghp_x", "acme.ghe.com"))
      expect(calls[0]!.url).toBe("https://api.acme.ghe.com/user")
    })

    it("accepts a URL-form host and normalizes it", async () => {
      const calls = recordFetch(userResponse)
      await run((c) => c.validateToken("ghp_x", "https://GHES.example.com/org/repo"))
      expect(calls[0]!.url).toBe("https://ghes.example.com/api/v3/user")
    })

    it("reads when the token expires from GitHub-Authentication-Token-Expiration", async () => {
      const expiring = (expiration: string, url: string) =>
        new Response(
          JSON.stringify(
            url.includes("/installation/") ? { total_count: 0, repositories: [] } : { login: "a" },
          ),
          { status: 200, headers: { "GitHub-Authentication-Token-Expiration": expiration } },
        )

      recordFetch((url) => expiring("2026-11-30 21:04:01 UTC", url))
      expect((await run((c) => c.validateToken("github_pat_x"))).expiresAt).toBe(
        "2026-11-30T21:04:01.000Z",
      )
      recordFetch((url) => expiring("2026-11-30 13:04:01 -0800", url))
      expect((await run((c) => c.validateToken("ghs_x"))).expiresAt).toBe(
        "2026-11-30T21:04:01.000Z",
      )
      recordFetch((url) => expiring("next tuesday", url))
      expect((await run((c) => c.validateToken("ghp_x"))).expiresAt).toBeUndefined()
      recordFetch(userResponse)
      expect((await run((c) => c.validateToken("ghp_x"))).expiresAt).toBeUndefined()
    })

    it("http:// input still goes over https", async () => {
      const calls = recordFetch(userResponse)
      await run((c) => c.validateToken("ghp_x", "http://ghes.internal"))
      expect(calls[0]!.url).toBe("https://ghes.internal/api/v3/user")
    })

    it("GitHub App installation token probes /installation/repositories on the host's API", async () => {
      const calls = recordFetch(() =>
        json({ total_count: 1, repositories: [{ owner: { login: "acme" } }] }),
      )
      const result = await run((c) => c.validateToken("ghs_x", "ghes.example.com"))
      expect(result.user.login).toBe("acme[bot]")
      expect(calls[0]!.url).toBe(
        "https://ghes.example.com/api/v3/installation/repositories?per_page=1",
      )
    })
  })

  describe("an unparseable host fails as never asked and makes NO request", () => {
    const BAD_HOSTS = [...UNPARSEABLE_FORGE_HOSTS, "not a host", "   "]

    for (const bad of BAD_HOSTS) {
      it(`validateToken(${JSON.stringify(bad)})`, async () => {
        const calls = recordFetch()
        const result = await runResult((c) => c.validateToken("ghp_secret", bad))
        expect(result._tag).toBe("Failure")
        if (result._tag === "Failure") {
          expect(result.failure).toMatchObject({
            _tag: "GitHubApiError",
            status: 0,
            answer: "neverAsked",
          })
        }
        expect(calls).toHaveLength(0)
      })
    }

    it("every method refuses (no github.com fallback)", async () => {
      const calls = recordFetch()
      const bad = "ftp://ghes.example.com"
      const attempts = [
        runResult((c) => c.startOAuthDeviceFlow("cid", ["repo"], bad)),
        runResult((c) => c.pollOAuthToken("cid", "dev", bad)),
        runResult((c) => c.listOrgs("t", bad)),
        runResult((c) => c.listRepos("t", "o", undefined, bad)),
        runResult((c) => c.getRepo("t", "o", "r", bad)),
        runResult((c) => c.listRefs("t", "o", "r", undefined, bad)),
        runResult((c) => c.listLabels("t", "o", "r", bad)),
        runResult((c) =>
          c.findOpenPullRequest(
            "t",
            { owner: "o", repo: "r", baseBranch: "main", headBranch: "f" },
            bad,
          ),
        ),
        runResult((c) =>
          c
            .createPullRequest(
              "t",
              {
                owner: "o",
                repo: "r",
                title: "x",
                body: "",
                baseBranch: "main",
                headBranch: "f",
                labels: ["bug"],
              },
              bad,
            )
            .pipe(Effect.catchTag("OpenRequestExists", Effect.die)),
        ),
      ]
      for (const result of await Promise.all(attempts)) {
        expect(result._tag).toBe("Failure")
        if (result._tag === "Failure")
          expect(result.failure).toMatchObject({ status: 0, answer: "neverAsked" })
      }
      expect(calls).toHaveLength(0)
    })
  })

  describe("listOrgs", () => {
    it("GHES → /api/v3/user/orgs", async () => {
      const calls = recordFetch(() => json([{ id: 1, login: "corp" }]))
      const orgs = await run((c) => c.listOrgs("t", "ghes.example.com"))
      expect(orgs).toEqual([{ id: 1, login: "corp", name: undefined }])
      expect(calls.map((c) => c.url)).toEqual([
        "https://ghes.example.com/api/v3/user/orgs?per_page=100&page=1",
      ])
    })

    it("ghe.com → api.<sub>.ghe.com/user/orgs", async () => {
      const calls = recordFetch(() => json([]))
      await run((c) => c.listOrgs("t", "acme.ghe.com"))
      expect(calls[0]!.url).toBe("https://api.acme.ghe.com/user/orgs?per_page=100&page=1")
    })

    it("default → api.github.com/user/orgs", async () => {
      const calls = recordFetch(() => json([]))
      await run((c) => c.listOrgs("t"))
      expect(calls[0]!.url).toBe("https://api.github.com/user/orgs?per_page=100&page=1")
    })
  })

  describe("listRepos / listRefs / listLabels / getRepo", () => {
    it("all stay on the GHES API base", async () => {
      const calls = recordFetch((url) =>
        url.endsWith("/repos/o/r")
          ? json({
              id: 1,
              name: "r",
              full_name: "o/r",
              private: false,
              default_branch: "main",
              owner: { id: 2 },
            })
          : url.includes("/orgs/o") && !url.includes("/repos")
            ? json({ login: "o" })
            : json([]),
      )
      await run((c) => c.listRepos("t", "o", undefined, "ghes.example.com"))
      await run((c) => c.listRefs("t", "o", "r", undefined, "ghes.example.com"))
      await run((c) => c.listLabels("t", "o", "r", "ghes.example.com"))
      await run((c) => c.getRepo("t", "o", "r", "ghes.example.com"))
      expect(calls.length).toBeGreaterThan(0)
      for (const call of calls) {
        expect(call.url.startsWith("https://ghes.example.com/api/v3/")).toBe(true)
      }
    })
  })

  describe("createPullRequest", () => {
    const params = {
      owner: "o",
      repo: "r",
      title: "t",
      body: "b",
      baseBranch: "main",
      headBranch: "feat",
      labels: ["bug"],
    }
    const prResponse = (url: string) =>
      url.endsWith("/pulls")
        ? json(
            { html_url: "https://ghes.example.com/o/r/pull/7", number: 7, head: { ref: "feat" } },
            201,
          )
        : json([])

    it("GHES: PR and its labels POSTed to https://<host>/api/v3", async () => {
      const calls = recordFetch(prResponse)
      const result = await run((c) => c.createPullRequest("t", params, "ghes.example.com"))
      expect(result).toEqual({
        url: "https://ghes.example.com/o/r/pull/7",
        number: 7,
        branch: "feat",
      })
      expect(calls.map((c) => [c.method, c.url])).toEqual([
        ["POST", "https://ghes.example.com/api/v3/repos/o/r/pulls"],
        ["POST", "https://ghes.example.com/api/v3/repos/o/r/issues/7/labels"],
      ])
    })

    it("ghe.com: api.<sub>.ghe.com", async () => {
      const calls = recordFetch(prResponse)
      await run((c) => c.createPullRequest("t", params, "acme.ghe.com"))
      expect(calls[0]!.url).toBe("https://api.acme.ghe.com/repos/o/r/pulls")
    })

    it("default: api.github.com", async () => {
      const calls = recordFetch(prResponse)
      await run((c) => c.createPullRequest("t", params))
      expect(calls[0]!.url).toBe("https://api.github.com/repos/o/r/pulls")
    })
  })

  describe("OAuth device flow endpoints (web origin)", () => {
    const deviceResponse = () =>
      json({
        device_code: "dc",
        user_code: "UC",
        verification_uri: "https://ghes.example.com/login/device",
        interval: 5,
      })

    it("GHES: /login/device/code and /login/oauth/access_token on https://<host>", async () => {
      const calls = recordFetch((url) =>
        url.endsWith("/login/device/code") ? deviceResponse() : json({ access_token: "gho_new" }),
      )
      const start = await run((c) =>
        c.startOAuthDeviceFlow("Iv1.ghes", ["repo"], "ghes.example.com:8443"),
      )
      expect(start.verificationUri).toBe("https://ghes.example.com/login/device")
      const poll = await run((c) => c.pollOAuthToken("Iv1.ghes", "dc", "ghes.example.com:8443"))
      expect(poll._tag).toBe("Granted")
      expect(calls.map((c) => [c.method, c.url])).toEqual([
        ["POST", "https://ghes.example.com:8443/login/device/code"],
        ["POST", "https://ghes.example.com:8443/login/oauth/access_token"],
      ])
    })

    it("ghe.com: device flow on the tenant web origin (not the api. origin)", async () => {
      const calls = recordFetch((url) =>
        url.endsWith("/login/device/code")
          ? deviceResponse()
          : json({ error: "authorization_pending" }),
      )
      await run((c) => c.startOAuthDeviceFlow("Iv1.ghec", ["repo"], "acme.ghe.com"))
      const poll = await run((c) => c.pollOAuthToken("Iv1.ghec", "dc", "acme.ghe.com"))
      expect(poll).toEqual({ _tag: "Pending" })
      expect(calls.map((c) => c.url)).toEqual([
        "https://acme.ghe.com/login/device/code",
        "https://acme.ghe.com/login/oauth/access_token",
      ])
    })

    it("default: github.com", async () => {
      const calls = recordFetch((url) =>
        url.endsWith("/login/device/code") ? deviceResponse() : json({ access_token: "gho_x" }),
      )
      await run((c) => c.startOAuthDeviceFlow("cid", ["repo"]))
      await run((c) => c.pollOAuthToken("cid", "dc"))
      expect(calls.map((c) => c.url)).toEqual([
        "https://github.com/login/device/code",
        "https://github.com/login/oauth/access_token",
      ])
    })
  })

  describe("owner and repository names", () => {
    const OWNER_RULE = 'an owner\'s name holds only letters, digits, "-" and "_"'
    const REPO_RULE =
      'a repository\'s name holds only letters, digits, ".", "-" and "_", and is neither "." nor ".."'

    const NOT_NAMES: ReadonlyArray<{
      readonly owner: string
      readonly repo: string
      readonly says: ReadonlyArray<string>
    }> = [
      {
        owner: "../../user",
        repo: "keys",
        says: ['"../../user" is not a GitHub owner', OWNER_RULE],
      },
      { owner: "o", repo: "r?x=1#", says: ['"r?x=1#" is not a GitHub repository', REPO_RULE] },
      { owner: "o", repo: "..", says: ['".." is not a GitHub repository', REPO_RULE] },
      { owner: "o", repo: ".", says: ['"." is not a GitHub repository', REPO_RULE] },
      {
        owner: "..",
        repo: "..",
        says: [
          '".." is not a GitHub owner',
          OWNER_RULE,
          '".." is not a GitHub repository',
          REPO_RULE,
        ],
      },
      { owner: "group/sub", repo: "r", says: ['"group/sub" is not a GitHub owner', OWNER_RULE] },
      { owner: "o", repo: "r%2F..", says: ['"r%2F.." is not a GitHub repository', REPO_RULE] },
      { owner: "", repo: "r", says: ['"" is not a GitHub owner', OWNER_RULE] },
    ]

    const NAMES: ReadonlyArray<{ readonly owner: string; readonly repo: string }> = [
      { owner: "octocat", repo: "hello-world" },
      { owner: "octocat_acme", repo: ".github" },
      { owner: "Org-2", repo: "my.repo_v2" },
    ]

    const repository = {
      id: 1,
      name: "r",
      full_name: "o/r",
      private: false,
      default_branch: "main",
      owner: { id: 2 },
    }

    const REPO_CALLS: ReadonlyArray<{
      readonly name: string
      readonly call: (
        client: GitHubClientShape,
        owner: string,
        repo: string,
      ) => Effect.Effect<unknown, GitHubApiError>
      readonly answer: () => Response
      readonly urls: (path: string) => ReadonlyArray<string>
    }> = [
      {
        name: "getRepo",
        call: (c, owner, repo) => c.getRepo("ghp_t", owner, repo),
        answer: () => json(repository),
        urls: (path) => [`https://api.github.com/${path}`],
      },
      {
        name: "listRefs",
        call: (c, owner, repo) => c.listRefs("ghp_t", owner, repo),
        answer: () => json([]),
        urls: (path) => [
          `https://api.github.com/${path}/branches?per_page=100&page=1`,
          `https://api.github.com/${path}/tags?per_page=100&page=1`,
        ],
      },
      {
        name: "listLabels",
        call: (c, owner, repo) => c.listLabels("ghp_t", owner, repo),
        answer: () => json([]),
        urls: (path) => [`https://api.github.com/${path}/labels?per_page=100&page=1`],
      },
      {
        name: "createPullRequest",
        call: (c, owner, repo) =>
          c
            .createPullRequest("ghp_t", {
              owner,
              repo,
              title: "T",
              body: "",
              baseBranch: "main",
              headBranch: "feat",
              labels: ["bug"],
            })
            .pipe(Effect.catchTag("OpenRequestExists", Effect.die)),
        answer: () =>
          json(
            { html_url: "https://github.com/o/r/pull/7", number: 7, head: { ref: "feat" } },
            201,
          ),
        urls: (path) => [
          `https://api.github.com/${path}/pulls`,
          `https://api.github.com/${path}/issues/7/labels`,
        ],
      },
      {
        name: "pullRequestState",
        call: (c, owner, repo) => c.pullRequestState("ghp_t", { owner, repo, number: 7 }),
        answer: () => json({ state: "open" }),
        urls: (path) => [`https://api.github.com/${path}/pulls/7`],
      },
      {
        name: "findOpenPullRequest",
        call: (c, owner, repo) =>
          c.findOpenPullRequest("ghp_t", { owner, repo, baseBranch: "main", headBranch: "feat" }),
        answer: () => json([]),
        urls: (path) => [
          `https://api.github.com/${path}/pulls?head=${encodeURIComponent(path.split("/")[1] ?? "")}%3Afeat&base=main&state=open&per_page=100&page=1`,
        ],
      },
    ]

    for (const { name, call, answer, urls } of REPO_CALLS) {
      describe(name, () => {
        for (const { owner, repo, says } of NOT_NAMES) {
          it(`refuses ${JSON.stringify(`${owner}/${repo}`)} as never asked, sending no request`, async () => {
            const calls = recordFetch(answer)
            const result = await runResult((c) => call(c, owner, repo))
            expect(calls).toEqual([])
            if (result._tag !== "Failure") throw new Error(`${name} took ${owner}/${repo}`)
            expect(result.failure).toBeInstanceOf(GitHubApiError)
            expect(result.failure).toMatchObject({ status: 0, answer: "neverAsked" })
            for (const part of says) expect(result.failure.message).toContain(part)
          })
        }

        it("requests the repository's own path for names GitHub gives", async () => {
          for (const { owner, repo } of NAMES) {
            const calls = recordFetch(answer)
            await run((c) => call(c, owner, repo))
            expect(calls.map((c) => c.url).sort()).toEqual(
              [...urls(`repos/${owner}/${repo}`)].sort(),
            )
          }
        })
      })
    }

    describe("listRepos", () => {
      for (const owner of ["..", "../../user", "o?x=1#", "group/sub", ""]) {
        it(`refuses the owner ${JSON.stringify(owner)} as never asked, sending no request`, async () => {
          const calls = recordFetch()
          const result = await runResult((c) => c.listRepos("ghp_t", owner))
          expect(calls).toEqual([])
          if (result._tag !== "Failure") throw new Error(`listRepos took ${owner}`)
          expect(result.failure).toBeInstanceOf(GitHubApiError)
          expect(result.failure).toMatchObject({ status: 0, answer: "neverAsked" })
          expect(result.failure.message).toContain(`${JSON.stringify(owner)} is not a GitHub owner`)
          expect(result.failure.message).toContain(OWNER_RULE)
        })
      }

      it("requests the owner's own path for a name GitHub gives", async () => {
        const calls = recordFetch((url) =>
          url.endsWith("/orgs/octocat_acme") ? json({ login: "octocat_acme" }) : json([]),
        )
        await run((c) => c.listRepos("ghp_t", "octocat_acme"))
        expect(calls.map((c) => c.url)).toEqual([
          "https://api.github.com/orgs/octocat_acme",
          "https://api.github.com/orgs/octocat_acme/repos?per_page=100&page=1",
        ])
      })
    })
  })
})

describe("GitHubHttpClient over a replaced endpoint resolver", () => {
  const standIn = makeGitHubHttpClient((host) => ({
    host,
    web: "http://127.0.0.1:9/web",
    api: "http://127.0.0.1:9/api",
  }))

  const run = <A, E>(f: (client: GitHubClientShape) => Effect.Effect<A, E>) =>
    Effect.runPromise(f(standIn))

  it("sends API calls to the resolver's API base, and the device flow to its web origin", async () => {
    const urls: string[] = []
    mockFetch((url) => {
      urls.push(url)
      if (url.endsWith("/login/device/code"))
        return json({ device_code: "d", user_code: "U", verification_uri: "v", interval: 5 })
      if (url.endsWith("/login/oauth/access_token")) return json({ error: "authorization_pending" })
      return new Response(JSON.stringify({ login: "octocat" }), {
        status: 200,
        headers: { "Content-Type": "application/json", "X-OAuth-Scopes": "repo" },
      })
    })

    await run((c) => c.validateToken("ghp_x", "ghes.example.com"))
    await run((c) => c.startOAuthDeviceFlow("cid", ["repo"], "ghes.example.com"))
    await run((c) => c.pollOAuthToken("cid", "d", "ghes.example.com"))

    expect(urls).toEqual([
      "http://127.0.0.1:9/api/user",
      "http://127.0.0.1:9/web/login/device/code",
      "http://127.0.0.1:9/web/login/oauth/access_token",
    ])
  })

  it("gives the resolver the strictly parsed host, github.com when none is named", async () => {
    const asked: string[] = []
    const client = makeGitHubHttpClient((host) => {
      asked.push(host)
      return { host, web: "http://127.0.0.1:9", api: "http://127.0.0.1:9" }
    })
    mockFetch(() => json({ login: "octocat" }))

    await Effect.runPromise(client.validateToken("ghp_x"))
    await Effect.runPromise(client.validateToken("ghp_x", "https://GHES.example.com/org/repo"))
    const bad = await Effect.runPromise(Effect.result(client.validateToken("ghp_x", "not a host")))

    expect(asked).toEqual(["github.com", "ghes.example.com"])
    expect(bad._tag).toBe("Failure")
  })
})

// fetch follows a redirect anywhere; Bun and Node drop Authorization at another origin, but the request goes.
describe("GitHubHttpClient over a redirect, at a TLS stand-in", () => {
  const TOKEN = "fake-github-token-0001"
  const USER = { login: "octocat", id: 1 }
  const running: Array<ReturnType<typeof serveForge>> = []
  const started = (...args: Parameters<typeof serveForge>) => {
    const server = serveForge(...args)
    running.push(server)
    return server
  }
  afterEach(async () => {
    await Promise.all(running.splice(0).map((server) => server.stop()))
  })
  const redirect = (status: number, location: string) =>
    new Response(null, { status, headers: { location } })

  // otherHost is another port on the forge's own host: a check of scheme and host alone would pass it.
  it("sends nothing where a host redirects its API: not over http, nor to another host or port", async () => {
    globalThis.fetch = trustingTestCa(originalFetch)
    const overHttp = started(() => json(USER), { tls: false })
    const otherHost = started(() => json(USER))
    const elsewhere = [
      overHttp.origin,
      `https://localhost:${new URL(otherHost.origin).port}`,
      otherHost.origin,
    ]
    const forges = elsewhere.map((to) => started(() => redirect(302, `${to}/api/v3/user`)))
    const failures = []
    for (const forge of forges)
      failures.push(
        await Effect.runPromise(
          Effect.flip(makeGitHubHttpClient().validateToken(TOKEN, forge.host)),
        ),
      )

    expect(failures.map(({ status, answer, message }) => [status, answer, message])).toEqual(
      forges.map((forge, i) => [
        302,
        "unusable",
        `GitHub at ${forge.origin} redirected a request to ${elsewhere[i]}: Runbooks follows a redirect only within the same https:// origin, so a token goes nowhere else.`,
      ]),
    )
    for (const forge of forges)
      expect(forge.got.map(({ path, authorization }) => [path, authorization])).toEqual([
        ["/api/v3/user", `Bearer ${TOKEN}`],
      ])
    expect([overHttp.got, otherHost.got]).toEqual([[], []])
  })

  it("follows no redirect to http:// at its own host and port", async () => {
    globalThis.fetch = trustingTestCa(originalFetch)
    const forge = started((_request, origin) =>
      redirect(302, `${origin.replace(/^https:/, "http:")}/api/v3/user`),
    )
    const result = await Effect.runPromise(
      Effect.result(makeGitHubHttpClient().validateToken(TOKEN, forge.host)),
    )

    expect(result._tag === "Failure" ? result.failure.message : "validated").toBe(
      `GitHub at ${forge.origin} redirected a request to http://${forge.host}: Runbooks follows a redirect only within the same https:// origin, so a token goes nowhere else.`,
    )
    expect(forge.got.map(({ path }) => path)).toEqual(["/api/v3/user"])
  })

  it("follows a redirect within its own https origin, the token with it", async () => {
    globalThis.fetch = trustingTestCa(originalFetch)
    const moved = started((request) =>
      new URL(request.url).pathname === "/api/v3/user"
        ? redirect(307, "/api/v3/moved/user")
        : json(USER),
    )

    const valid = await Effect.runPromise(makeGitHubHttpClient().validateToken(TOKEN, moved.host))

    expect(valid.user.login).toBe("octocat")
    expect(moved.got.map(({ path, authorization }) => [path, authorization])).toEqual([
      ["/api/v3/user", `Bearer ${TOKEN}`],
      ["/api/v3/moved/user", `Bearer ${TOKEN}`],
    ])
  })
})
