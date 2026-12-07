import { describe, expect, it } from "bun:test"
import { Effect, Layer, Option, Redacted, Schema, Stream } from "effect"
import { BlockId, defineCredential, LookupFailed } from "@runbooks/blocks-core/contract"
import type { ProviderConfig, ProviderInfo } from "@runbooks/core/credential/provider"
import { GitHubApiError, GitLabApiError } from "@runbooks/core/errors"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { type EngineClient, Forbidden, LIMITS, type SessionId } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import type { GitHubClientShape, GitHubRepo } from "@runbooks/core/services/GitHubClient"
import type { GitLabClientShape, GitLabProject } from "@runbooks/core/services/GitLabClient"
import {
  blockOfStateDir,
  testCredentialProviders,
} from "@runbooks/core/test-utils/TestCredentialProviders"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import {
  gitClientOver,
  makeTestBoilerplate,
  makeTestGitHubClient,
  makeTestGitLabClient,
} from "@runbooks/core/test-utils/TestLayer"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { asTask } from "@runbooks/core/test-utils/views"
import { gitClone } from "./block.ts"

// GitClone's lookup, the repositories its browsers list, through the real
// engine as the window's client asks it: over a fake GitHub and a fake
// GitLab client that note the token and the host each call was sent. A
// token is found by the provider the git credential names, whatever host it
// is for, and never reaches the reply. The browsers in the window are
// browsers.test.tsx's.

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

/** Each account a test signs in as: the provider, the host and the token its sign-in gives. */
const ACCOUNTS = {
  gh: { provider: "github", host: "github.com", token: "ghp-fake-token-for-github-1" },
  ghe: { provider: "github", host: "git.acme.dev", token: "ghp-fake-token-for-ghes-22" },
  gl: { provider: "gitlab", host: "gitlab.com", token: "glpat-fake-token-for-gitlab-3" },
  // A GitLab instance whose host is named like a GitHub one: the provider decides, never the host.
  tricky: { provider: "gitlab", host: "github.example.com", token: "glpat-fake-token-tricky-44" },
  corp: { provider: "gitlab", host: "gitlab.corp.example", token: "glpat-fake-token-for-corp-66" },
  other: { provider: "bitbucket", host: "bitbucket.org", token: "bb-fake-token-for-other-5" },
  // Tokens of no shape the redaction knows (ghp_, glpat-): only the lookup's own check hides them.
  ghplain: { provider: "github", host: "github.com", token: "FAKESECRET1234" },
  glplain: { provider: "gitlab", host: "gitlab.com", token: "FAKESECRET5678" },
} as const
type Account = keyof typeof ACCOUNTS

const FORGE_INFO: ProviderInfo = {
  methods: [
    {
      name: "token",
      label: "Token",
      fields: [{ name: "token", label: "Token", required: true, secret: true }],
    },
  ],
  levels: [],
  sources: [],
  requirements: [],
  names: ["FORGE_PROVIDER", "FORGE_HOST", "FORGE_TOKEN"],
}

/** A credential block that gives a git credential for the account its id names. */
const forgeLogin = defineCredential({
  name: "ForgeLogin",
  since: "0.1.0",
  class: "credential",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["env"],
  effects: ["network"],
  scope: "git",
  provider: "forge",
  envNames: ["FORGE_PROVIDER", "FORGE_HOST", "FORGE_TOKEN"],
  outputs: () => ({}),
  request: () => ({
    detect: [],
    pins: {},
    requirements: [],
    settings: {},
    methods: Option.none(),
    defaultMethod: Option.none(),
    methodDefaults: {},
  }),
  instruction: () => [],
  gitCredential: (values) => {
    const provider = values.get("FORGE_PROVIDER")
    const host = values.get("FORGE_HOST")
    const token = values.get("FORGE_TOKEN")
    return provider === undefined || host === undefined || token === undefined
      ? Option.none()
      : Option.some({ provider: Redacted.value(provider), host: Redacted.value(host), token })
  },
})

const forge = (config: ProviderConfig) => {
  const account = ACCOUNTS[blockOfStateDir(config.stateDir) as Account]
  const given = (name: string, value: string, sensitive: boolean) => ({
    name,
    value: Redacted.make(value),
    sensitive,
    to: ["env" as const],
    file: false,
  })
  return {
    info: FORGE_INFO,
    signIn: () =>
      Stream.make({
        _tag: "SignedIn" as const,
        identity: { principal: "ada", kind: "user" as const, method: "token", targets: {} },
      }),
    env: Effect.succeed({
      values: [
        given("FORGE_PROVIDER", account.provider, false),
        given("FORGE_HOST", account.host, false),
        given("FORGE_TOKEN", account.token, true),
      ],
      expiresAt: Option.none(),
    }),
  }
}

/** What a fake client was asked: the call, its arguments, and the token and host it was sent. */
interface Call {
  readonly call: string
  readonly token: string
  readonly host: string | undefined
  readonly args: ReadonlyArray<unknown>
}

interface Forges {
  readonly github?: Partial<GitHubClientShape>
  readonly gitlab?: Partial<GitLabClientShape>
}

interface Lookups {
  readonly person: EngineClient
  readonly agent: EngineClient
  readonly session: SessionId
  readonly calls: Array<Call>
  /** Signs the account in, as the credential block `id`, and waits for the task that names it. */
  readonly signIn: (id: Account) => Effect.Effect<void, unknown>
  readonly ask: (block: string, request: unknown) => Effect.Effect<unknown, unknown>
  /** The reply, as the one JSON string every client is sent. */
  readonly wire: (reply: unknown) => string
}

/** A session of `GitClone` blocks that name each account's login, over the fake forges. */
const withLookups = <A>(
  forges: Forges,
  use: (lookups: Lookups) => Effect.Effect<A, unknown>,
): Promise<A> => {
  const calls: Array<Call> = []
  const noted = <K extends string>(
    call: K,
    token: string,
    host: string | undefined,
    args: ReadonlyArray<unknown>,
  ) => calls.push({ call, token, host, args })
  const accounts = Object.keys(ACCOUNTS) as Array<Account>
  const runbook = [
    ...accounts.map((id) => `<ForgeLogin id="${id}" />`),
    ...accounts.map(
      (id) =>
        `<GitClone id="clone-${id}" title="Clone" prefilledUrl="https://github.com/acme/infra" gitAuthId="${id}" />`,
    ),
    '<GitClone id="clone-bare" title="Clone" prefilledUrl="https://github.com/acme/infra" />',
  ].join("\n\n")
  /** `client`'s calls, each noting the token and host it was sent as it answers. */
  const noting = (client: Readonly<Record<string, unknown>> | undefined) =>
    Object.fromEntries(
      Object.entries(client ?? {}).map(([name, call]) => [
        name,
        (...args: ReadonlyArray<unknown>) => {
          const [token, ...rest] = args as [string, ...Array<unknown>]
          noted(name, token, rest.at(-1) as string | undefined, rest)
          return (call as (...a: ReadonlyArray<unknown>) => unknown)(...args)
        },
      ]),
    )
  const github = makeTestGitHubClient(noting(forges.github) as Partial<GitHubClientShape>)
  const gitlab = makeTestGitLabClient(noting(forges.gitlab) as Partial<GitLabClientShape>)
  const files = testFileSystem({ [RUNBOOK]: runbook }, ["/rb"])
  const spawner = makeTestSpawner([])
  const layer = serveEngine({
    registry: { ...TOY_REGISTRY, ForgeLogin: forgeLogin, GitClone: gitClone },
    appVersion: "0.31.0",
    workingFolders: "/work",
    stateFolders: "/state",
    processEnvironment: {},
  }).pipe(
    Layer.provideMerge(testSettingsStore({ agentAccess: true })),
    Layer.provideMerge(makeTestBoilerplate()),
    Layer.provideMerge(
      Layer.merge(
        gitClientOver(spawner, { files: Layer.succeed(FileSystem, files) }),
        Layer.merge(Layer.succeed(FileSystem, files), spawner),
      ),
    ),
    Layer.provideMerge(Layer.merge(github, gitlab)),
    Layer.provide(testCredentialProviders({ forge }, [])),
    Layer.provide(testSessionStore()),
  )
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const person = yield* makeInProcessClient("person")
        const agent = yield* makeInProcessClient("agent")
        const opened = yield* person.OpenSession({ path: RUNBOOK })
        if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join())
        const { session, trust } = opened.session
        yield* person.TrustSession({ session, hash: trust.hash })
        const signIn = (id: Account) =>
          Effect.gen(function* () {
            yield* person.ActOnCredential({
              session,
              block: blockId(id),
              action: { _tag: "SignIn", method: "token", fields: { token: Redacted.make("x") } },
            })
            for (let attempt = 0; attempt < 200; attempt++) {
              const view = yield* person.GetBlock({ session, block: blockId(`clone-${id}`) })
              if (asTask(view).status._tag !== "Blocked") return
              yield* Effect.sleep("10 millis")
            }
            throw new Error(`clone-${id} stayed blocked on ${id}`)
          })
        return yield* use({
          person,
          agent,
          session,
          calls,
          signIn,
          ask: (block, request) =>
            person.Lookup({ session, block: blockId(block), request: request as never }),
          wire: (reply) => JSON.stringify(reply),
        })
      }),
    ).pipe(Effect.provide(layer)),
  )
}

const repo = (owner: string, name: string, id: number): GitHubRepo => ({
  id,
  ownerId: 1,
  name,
  fullName: `${owner}/${name}`,
  private: id % 2 === 0,
  defaultBranch: "main",
})

describe("GitClone's lookup, for the GitHub browser", () => {
  const github: Partial<GitHubClientShape> = {
    listOrgs: () =>
      Effect.succeed([
        { id: 20, login: "zeta" },
        { id: 10, login: "acme" },
      ]),
    listRepos: (_token, owner, query) =>
      Effect.succeed(
        [repo(owner, "infra", 1), repo(owner, "modules", 2), repo(owner, "docs", 3)].filter(
          (r) => query === undefined || r.name.includes(query),
        ),
      ),
    listRefs: () =>
      Effect.succeed([
        { ref: "main", type: "branch" as const },
        { ref: "v1.0.0", type: "tag" as const },
      ]),
  }

  it("says the forge and host its credential is for, by the provider the credential names", async () => {
    await withLookups({ github }, ({ ask, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("gh")
        yield* signIn("ghe")
        expect(yield* ask("clone-gh", { _tag: "Source" })).toEqual({
          _tag: "Forge",
          forge: "github",
          host: "github.com",
        })
        expect(yield* ask("clone-ghe", { _tag: "Source" })).toEqual({
          _tag: "Forge",
          forge: "github",
          host: "git.acme.dev",
        })
      }),
    )
  })

  it("lists the organizations by name, and the repositories of one with the HTTPS URL to clone each from", async () => {
    await withLookups({ github }, ({ ask, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("ghe")
        expect(yield* ask("clone-ghe", { _tag: "Owners" })).toEqual({
          _tag: "Owners",
          owners: [
            { id: 10, kind: "organization", path: "acme" },
            { id: 20, kind: "organization", path: "zeta" },
          ],
          truncated: false,
        })
        expect(
          yield* ask("clone-ghe", {
            _tag: "Repositories",
            owner: { id: 10, kind: "organization", path: "acme" },
          }),
        ).toEqual({
          _tag: "Repositories",
          repositories: [
            {
              id: 3,
              path: "acme/docs",
              url: "https://git.acme.dev/acme/docs",
              private: false,
              defaultBranch: "main",
            },
            {
              id: 1,
              path: "acme/infra",
              url: "https://git.acme.dev/acme/infra",
              private: false,
              defaultBranch: "main",
            },
            {
              id: 2,
              path: "acme/modules",
              url: "https://git.acme.dev/acme/modules",
              private: true,
              defaultBranch: "main",
            },
          ],
          truncated: false,
        })
      }),
    )
  })

  it("lists a repository's branches, then its tags", async () => {
    await withLookups({ github }, ({ ask, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("gh")
        expect(yield* ask("clone-gh", { _tag: "Refs", path: "acme/infra" })).toEqual({
          _tag: "Refs",
          refs: [
            { name: "main", type: "branch" },
            { name: "v1.0.0", type: "tag" },
          ],
          truncated: false,
        })
      }),
    )
  })

  it("sends the token, and only the token of the account the block names, to the host that account is for, never in the reply", async () => {
    await withLookups({ github }, ({ ask, calls, signIn, wire }) =>
      Effect.gen(function* () {
        yield* signIn("gh")
        yield* signIn("ghe")
        const replies = [
          yield* ask("clone-gh", { _tag: "Owners" }),
          yield* ask("clone-ghe", { _tag: "Owners" }),
          yield* ask("clone-ghe", {
            _tag: "Repositories",
            owner: { id: 10, kind: "organization", path: "acme" },
          }),
          yield* ask("clone-ghe", { _tag: "Refs", path: "acme/infra" }),
        ]
        expect(calls.map(({ call, token, host }) => [call, token, host])).toEqual([
          ["listOrgs", ACCOUNTS.gh.token, "github.com"],
          ["listOrgs", ACCOUNTS.ghe.token, "git.acme.dev"],
          ["listRepos", ACCOUNTS.ghe.token, "git.acme.dev"],
          ["listRefs", ACCOUNTS.ghe.token, "git.acme.dev"],
        ])
        for (const token of Object.values(ACCOUNTS).map((a) => a.token))
          expect(replies.map(wire).join()).not.toContain(token)
      }),
    )
  })

  it("sends the token and the host when a search is typed, for the owners, the repositories and the refs", async () => {
    await withLookups({ github }, ({ ask, calls, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("ghe")
        const { host, token } = ACCOUNTS.ghe
        const owner = { id: 10, kind: "organization", path: "acme" }
        expect(yield* ask("clone-ghe", { _tag: "Owners", search: "ze" })).toEqual({
          _tag: "Owners",
          owners: [{ id: 20, kind: "organization", path: "zeta" }],
          truncated: false,
        })
        yield* ask("clone-ghe", { _tag: "Repositories", owner, search: "inf" })
        yield* ask("clone-ghe", { _tag: "Refs", path: "acme/infra", search: "v1" })
        expect(
          calls.map((sent) => [sent.call, sent.token, sent.host, ...sent.args.slice(0, -1)]),
        ).toEqual([
          ["listOrgs", token, host],
          ["listRepos", token, host, "acme", "inf"],
          ["listRefs", token, host, "acme", "infra", "v1"],
        ])
      }),
    )
  })

  it("narrows a list by the search it is given, and says when a list was cut to the most it lists", async () => {
    const many: Partial<GitHubClientShape> = {
      ...github,
      listRepos: (_token, owner, query) =>
        Effect.succeed(
          Array.from({ length: 600 }, (_, at) =>
            repo(owner, `repo-${String(at).padStart(3, "0")}`, at + 1),
          ).filter((r) => query === undefined || r.name.includes(query)),
        ),
    }
    await withLookups({ github: many }, ({ ask, calls, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("gh")
        const owner = { id: 10, kind: "organization", path: "acme" }
        const all = yield* ask("clone-gh", { _tag: "Repositories", owner })
        expect(all).toMatchObject({ _tag: "Repositories", truncated: true })
        expect((all as { repositories: Array<unknown> }).repositories).toHaveLength(500)
        const found = yield* ask("clone-gh", { _tag: "Repositories", owner, search: "repo-59" })
        expect(found).toMatchObject({ _tag: "Repositories", truncated: false })
        expect((found as { repositories: Array<unknown> }).repositories).toHaveLength(10)
        // The second call asked the forge to narrow the list.
        expect(calls.map(({ args }) => args[1])).toEqual([undefined, "repo-59"])
      }),
    )
  })

  it("lists at most that many branches and that many tags, and says so", async () => {
    const refs: Partial<GitHubClientShape> = {
      ...github,
      listRefs: () =>
        Effect.succeed([
          ...Array.from({ length: 700 }, (_, at) => ({ ref: `b${at}`, type: "branch" as const })),
          ...Array.from({ length: 3 }, (_, at) => ({ ref: `v${at}`, type: "tag" as const })),
        ]),
    }
    await withLookups({ github: refs }, ({ ask, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("gh")
        const reply = (yield* ask("clone-gh", { _tag: "Refs", path: "acme/infra" })) as {
          refs: Array<{ type: string }>
          truncated: boolean
        }
        expect(reply.truncated).toBe(true)
        expect(reply.refs.filter(({ type }) => type === "branch")).toHaveLength(500)
        expect(reply.refs.filter(({ type }) => type === "tag")).toHaveLength(3)
      }),
    )
  })

  it("says a list is cut only when it held more than 500, for the repositories and for the branches and the tags", async () => {
    const lists = (count: number): Partial<GitHubClientShape> => ({
      ...github,
      listRepos: (_token, owner) =>
        Effect.succeed(Array.from({ length: count }, (_, at) => repo(owner, `r${at}`, at + 1))),
      listRefs: () =>
        Effect.succeed([
          ...Array.from({ length: count }, (_, at) => ({ ref: `b${at}`, type: "branch" as const })),
          ...Array.from({ length: count }, (_, at) => ({ ref: `v${at}`, type: "tag" as const })),
        ]),
    })
    const owner = { id: 10, kind: "organization", path: "acme" }
    for (const [count, truncated] of [
      [500, false],
      [501, true],
    ] as const)
      await withLookups({ github: lists(count) }, ({ ask, signIn }) =>
        Effect.gen(function* () {
          yield* signIn("gh")
          const repositories = (yield* ask("clone-gh", { _tag: "Repositories", owner })) as {
            repositories: Array<unknown>
            truncated: boolean
          }
          expect(repositories.repositories).toHaveLength(500)
          expect(repositories.truncated).toBe(truncated)
          const refs = (yield* ask("clone-gh", { _tag: "Refs", path: "acme/infra" })) as {
            refs: Array<unknown>
            truncated: boolean
          }
          expect(refs.refs).toHaveLength(1000)
          expect(refs.truncated).toBe(truncated)
        }),
      )
  })

  it("takes a search of 256 characters and a repository's path of 512, and refuses one of a character more, asking the forge nothing", async () => {
    await withLookups({ github }, ({ ask, calls, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("gh")
        const owner = { id: 10, kind: "organization", path: "acme" }
        const path = (length: number) => `${"a".repeat(255)}/${"b".repeat(length - 256)}`
        expect(yield* ask("clone-gh", { _tag: "Owners", search: "x".repeat(256) })).toMatchObject({
          _tag: "Owners",
        })
        expect(
          yield* ask("clone-gh", { _tag: "Repositories", owner, search: "x".repeat(256) }),
        ).toMatchObject({ _tag: "Repositories" })
        expect(
          yield* ask("clone-gh", { _tag: "Refs", path: path(512), search: "x".repeat(256) }),
        ).toMatchObject({ _tag: "Refs" })
        const asked = calls.length
        for (const request of [
          { _tag: "Owners", search: "x".repeat(257) },
          { _tag: "Repositories", owner, search: "x".repeat(257) },
          { _tag: "Refs", path: "acme/infra", search: "x".repeat(257) },
          { _tag: "Refs", path: path(513) },
        ])
          expect(yield* Effect.flip(ask("clone-gh", request))).toMatchObject({
            _tag: "LookupRefused",
            reason: "badRequest",
          })
        expect(calls).toHaveLength(asked)
      }),
    )
  })

  it("fits a list of the most it lists in the reply the engine sends", async () => {
    const many: Partial<GitHubClientShape> = {
      ...github,
      listRepos: (_token, owner) =>
        Effect.succeed(
          Array.from({ length: 500 }, (_, at) =>
            repo(
              owner,
              `a-repository-with-quite-a-long-name-${String(at).padStart(4, "0")}`,
              at + 1,
            ),
          ),
        ),
    }
    await withLookups({ github: many }, ({ ask, signIn, wire }) =>
      Effect.gen(function* () {
        yield* signIn("gh")
        const reply = yield* ask("clone-gh", {
          _tag: "Repositories",
          owner: { id: 10, kind: "organization", path: "acme" },
        })
        expect(wire(reply).length).toBeLessThan(LIMITS.maxLookupReplyChars)
      }),
    )
  })
})

describe("GitClone's lookup, for the GitLab browser", () => {
  const project = (path: string, id: number): GitLabProject => ({
    id,
    name: path.split("/").at(-1) ?? path,
    pathWithNamespace: path,
    httpUrlToRepo: `https://gitlab.example/${path}.git`,
    defaultBranch: id === 3 ? undefined : "main",
    visibility: id % 2 === 0 ? "private" : "public",
  })
  const gitlab: Partial<GitLabClientShape> = {
    listNamespaces: () =>
      Effect.succeed([
        { id: 1, kind: "user" as const, fullPath: "ada" },
        { id: 2, kind: "group" as const, fullPath: "acme" },
        { id: 3, kind: "group" as const, fullPath: "acme/platform" },
      ]),
    listProjects: (_token, _namespace, search) =>
      Effect.succeed({
        projects: [
          project("acme/platform/vpc", 1),
          project("acme/platform/dns", 2),
          project("acme/app", 3),
        ].filter((p) => search === undefined || p.name.includes(search)),
        truncated: search === undefined,
      }),
    listRefs: () =>
      Effect.succeed([
        { ref: "main", type: "branch" as const },
        { ref: "v2", type: "tag" as const },
      ]),
  }

  it("says GitLab and the instance's host, and lists the personal namespace and each group, then a group's projects with the URL the instance gave", async () => {
    await withLookups({ gitlab }, ({ ask, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("gl")
        expect(yield* ask("clone-gl", { _tag: "Source" })).toEqual({
          _tag: "Forge",
          forge: "gitlab",
          host: "gitlab.com",
        })
        expect(yield* ask("clone-gl", { _tag: "Owners" })).toEqual({
          _tag: "Owners",
          owners: [
            { id: 1, kind: "user", path: "ada" },
            { id: 2, kind: "group", path: "acme" },
            { id: 3, kind: "group", path: "acme/platform" },
          ],
          truncated: false,
        })
        expect(
          yield* ask("clone-gl", {
            _tag: "Repositories",
            owner: { id: 2, kind: "group", path: "acme" },
          }),
        ).toEqual({
          _tag: "Repositories",
          repositories: [
            {
              id: 1,
              path: "acme/platform/vpc",
              url: "https://gitlab.example/acme/platform/vpc.git",
              private: false,
              defaultBranch: "main",
            },
            {
              id: 2,
              path: "acme/platform/dns",
              url: "https://gitlab.example/acme/platform/dns.git",
              private: true,
              defaultBranch: "main",
            },
            {
              id: 3,
              path: "acme/app",
              url: "https://gitlab.example/acme/app.git",
              private: false,
            },
          ],
          truncated: true,
        })
      }),
    )
  })

  it("asks the instance for a project's refs by the full path, group and subgroups first, and for a search by the namespace's id and kind", async () => {
    await withLookups({ gitlab }, ({ ask, calls, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("gl")
        yield* ask("clone-gl", { _tag: "Refs", path: "acme/platform/vpc" })
        yield* ask("clone-gl", {
          _tag: "Repositories",
          owner: { id: 3, kind: "group", path: "acme/platform" },
          search: "vp",
        })
        expect(calls.map(({ call, args }) => [call, ...args.slice(0, 2)])).toEqual([
          ["listRefs", "acme/platform", "vpc"],
          ["listProjects", { id: 3, kind: "group" }, "vp"],
        ])
      }),
    )
  })

  it("picks the forge by the provider, never the host: a GitLab instance on a GitHub-like host goes to GitLab with its own token", async () => {
    await withLookups(
      {
        gitlab,
        github: { listOrgs: () => Effect.die("GitHub was asked for a GitLab credential") },
      },
      ({ ask, calls, signIn }) =>
        Effect.gen(function* () {
          yield* signIn("tricky")
          expect(yield* ask("clone-tricky", { _tag: "Source" })).toEqual({
            _tag: "Forge",
            forge: "gitlab",
            host: "github.example.com",
          })
          yield* ask("clone-tricky", { _tag: "Owners" })
          expect(calls.map(({ call, token, host }) => [call, token, host])).toEqual([
            ["listNamespaces", ACCOUNTS.tricky.token, "github.example.com"],
          ])
        }),
    )
  })
})

describe("GitClone's lookup, for a self-hosted GitLab", () => {
  const { host: HOST, token: TOKEN } = ACCOUNTS.corp

  /**
   * A GitLab instance at HOST, which answers a request that is addressed to it
   * and signed with its token as `answer` does, and refuses any other with a
   * 401, as the real client's request to gitlab.com (the host it is sent to when
   * given none) would be. The client sends the token as `Authorization: Bearer`.
   */
  const instance = (): Partial<GitLabClientShape> => {
    const refused = Effect.fail(new GitLabApiError({ status: 401, message: "401 Unauthorized" }))
    const answers = <A>(token: string, host: string | undefined, answer: A) =>
      host === HOST && token === TOKEN ? Effect.succeed(answer) : refused
    return {
      listNamespaces: (token, host) =>
        answers(token, host, [
          { id: 1, kind: "user" as const, fullPath: "ada" },
          { id: 2, kind: "group" as const, fullPath: "acme" },
        ]),
      listProjects: (token, _namespace, _search, host) =>
        answers(token, host, {
          projects: [
            {
              id: 7,
              name: "vpc",
              pathWithNamespace: "acme/vpc",
              httpUrlToRepo: `https://${HOST}/acme/vpc.git`,
              defaultBranch: "main",
              visibility: "private" as const,
            },
          ],
          truncated: false,
        }),
      listRefs: (token, _owner, _repo, _search, host) =>
        answers(token, host, [
          { ref: "main", type: "branch" as const },
          { ref: "v1", type: "tag" as const },
        ]),
    }
  }

  it("lists the owners, then a group's projects, then a project's refs, each sent to the instance's host with its token and no other", async () => {
    await withLookups({ gitlab: instance() }, ({ ask, calls, signIn, wire }) =>
      Effect.gen(function* () {
        yield* signIn("corp")
        const replies = [
          yield* ask("clone-corp", { _tag: "Owners" }),
          yield* ask("clone-corp", {
            _tag: "Repositories",
            owner: { id: 2, kind: "group", path: "acme" },
          }),
          yield* ask("clone-corp", { _tag: "Refs", path: "acme/vpc" }),
        ]
        expect(replies.map((reply) => (reply as { _tag: string })._tag)).toEqual([
          "Owners",
          "Repositories",
          "Refs",
        ])
        expect(calls.map(({ call, token, host }) => [call, token, host])).toEqual([
          ["listNamespaces", TOKEN, HOST],
          ["listProjects", TOKEN, HOST],
          ["listRefs", TOKEN, HOST],
        ])
        expect(replies.map(wire).join()).not.toContain(TOKEN)
      }),
    )
  })

  it("sends the token and the host when a search is typed, for the owners, the projects and the refs", async () => {
    await withLookups({ gitlab: instance() }, ({ ask, calls, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("corp")
        expect(yield* ask("clone-corp", { _tag: "Owners", search: "ac" })).toEqual({
          _tag: "Owners",
          owners: [{ id: 2, kind: "group", path: "acme" }],
          truncated: false,
        })
        const projects = yield* ask("clone-corp", {
          _tag: "Repositories",
          owner: { id: 2, kind: "group", path: "acme" },
          search: "vp",
        })
        expect(projects).toMatchObject({ _tag: "Repositories" })
        yield* ask("clone-corp", { _tag: "Refs", path: "acme/vpc", search: "v1" })
        // The instance refuses a call that lacks its host or its token, and a refusal fails the lookup.
        expect(
          calls.map((sent) => [sent.call, sent.token, sent.host, ...sent.args.slice(0, -1)]),
        ).toEqual([
          ["listNamespaces", TOKEN, HOST],
          ["listProjects", TOKEN, HOST, { id: 2, kind: "group" }, "vp"],
          ["listRefs", TOKEN, HOST, "acme", "vpc", "v1"],
        ])
      }),
    )
  })
})

describe("GitClone's lookup, when there is nothing to browse", () => {
  it("says there is no forge for a block that names no credential, and for one whose credential is for another provider, and lists nothing for either", async () => {
    await withLookups(
      { github: { listOrgs: () => Effect.die("never asked") } },
      ({ ask, calls, signIn }) =>
        Effect.gen(function* () {
          yield* signIn("other")
          for (const block of ["clone-bare", "clone-other"]) {
            expect(yield* ask(block, { _tag: "Source" })).toEqual({ _tag: "NoForge" })
            const refused = yield* Effect.flip(ask(block, { _tag: "Owners" }))
            expect(refused).toBeInstanceOf(LookupFailed)
          }
          expect(calls).toEqual([])
        }),
    )
  })

  it("is refused to an agent, which sends no request to a forge", async () => {
    await withLookups({ github: { listOrgs: () => Effect.die("never asked") } }, (lookups) =>
      Effect.gen(function* () {
        yield* lookups.signIn("gh")
        const refused = yield* Effect.flip(
          lookups.agent.Lookup({
            session: lookups.session,
            block: blockId("clone-gh"),
            request: { _tag: "Owners" },
          }),
        )
        expect(refused).toEqual(
          new Forbidden({ command: "Lookup", origin: "agent", reason: "personOnly" }),
        )
        expect(lookups.calls).toEqual([])
      }),
    )
  })
})

describe("GitClone's lookup, when the forge says no", () => {
  const TOKEN = ACCOUNTS.gh.token

  it("gives the forge's words as the failure, with no token in them, even when the forge echoed it", async () => {
    const echoes: Partial<GitHubClientShape> = {
      listOrgs: () =>
        Effect.fail(new GitHubApiError({ status: 401, message: `Bad credentials for ${TOKEN}` })),
      listRepos: () =>
        Effect.fail(new GitHubApiError({ status: 403, message: "Resource not accessible" })),
    }
    await withLookups({ github: echoes }, ({ ask, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("gh")
        const hidden = yield* Effect.flip(ask("clone-gh", { _tag: "Owners" }))
        expect(hidden).toBeInstanceOf(LookupFailed)
        expect(JSON.stringify(hidden)).not.toContain(TOKEN)
        const said = yield* Effect.flip(
          ask("clone-gh", {
            _tag: "Repositories",
            owner: { id: 10, kind: "organization", path: "acme" },
          }),
        )
        expect(said).toBeInstanceOf(LookupFailed)
        expect(said instanceof LookupFailed && said.message).toContain("Resource not accessible")
        expect(said instanceof LookupFailed && said.message).toContain("403")
      }),
    )
  })

  it("says to wait, not to sign in again, for a rate limit, and how long when the forge did", async () => {
    const limited: Partial<GitLabClientShape> = {
      listNamespaces: () =>
        Effect.fail(
          new GitLabApiError({
            status: 429,
            message: "Retry later",
            rateLimited: true,
            retryAfterMillis: 120_000,
          }),
        ),
    }
    await withLookups({ gitlab: limited }, ({ ask, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("gl")
        const failed = yield* Effect.flip(ask("clone-gl", { _tag: "Owners" }))
        expect(failed instanceof LookupFailed && failed.message).toMatch(/no more requests/)
        expect(failed instanceof LookupFailed && failed.message).toMatch(/2 minutes/)
        expect(failed instanceof LookupFailed && failed.message).not.toMatch(/sign in again/i)
      }),
    )
  })
})

describe("GitClone's lookup, when a forge's rate limit quotes the token it was sent", () => {
  /** The words a forge answers with, which quote the Authorization value of the call. */
  const quotesAuthorization = (token: string): string =>
    `Rate limit exceeded for Bearer ${token}. Slow down.`

  /**
   * Each way a forge says it takes no more requests, as its client reports it,
   * and the wait the person is told: a 429; a 403 with `retry-after: 60`; a 403
   * with `x-ratelimit-remaining: 0` and a reset two hours away.
   */
  const REFUSALS = [
    ["a 429", { status: 429 }, "Wait, then try again."],
    [
      "a 403 with retry-after",
      { status: 403, retryAfterMillis: 60_000 },
      "Wait about 1 minute, then try again.",
    ],
    [
      "a 403 with x-ratelimit-remaining: 0",
      { status: 403, retryAfterMillis: 7_200_000 },
      "Wait about 2 hours, then try again.",
    ],
  ] as const

  const messageOf = (failure: unknown): string =>
    failure instanceof LookupFailed ? failure.message : ""

  for (const [name, refusal, wait] of REFUSALS) {
    it(`never shows the token GitHub's words quote, for ${name}`, async () => {
      const { token } = ACCOUNTS.ghplain
      const github: Partial<GitHubClientShape> = {
        listOrgs: (sent) =>
          Effect.fail(
            new GitHubApiError({
              ...refusal,
              message: quotesAuthorization(sent),
              rateLimited: true,
            }),
          ),
      }
      await withLookups({ github }, ({ ask, calls, signIn }) =>
        Effect.gen(function* () {
          yield* signIn("ghplain")
          const failed = yield* Effect.flip(ask("clone-ghplain", { _tag: "Owners" }))
          // The forge quoted the token the lookup sent, so the check is not vacuous.
          expect(calls.map((call) => call.token)).toEqual([token])
          expect(messageOf(failed)).toContain("takes no more requests for now")
          expect(messageOf(failed)).toContain(wait)
          expect(messageOf(failed)).not.toContain(token)
        }),
      )
    })

    it(`never shows the token GitLab's words quote, for ${name}`, async () => {
      const { token } = ACCOUNTS.glplain
      const gitlab: Partial<GitLabClientShape> = {
        listNamespaces: (sent) =>
          Effect.fail(
            new GitLabApiError({
              ...refusal,
              message: quotesAuthorization(sent),
              rateLimited: true,
            }),
          ),
      }
      await withLookups({ gitlab }, ({ ask, calls, signIn }) =>
        Effect.gen(function* () {
          yield* signIn("glplain")
          const failed = yield* Effect.flip(ask("clone-glplain", { _tag: "Owners" }))
          expect(calls.map((call) => call.token)).toEqual([token])
          expect(messageOf(failed)).toContain("takes no more requests for now")
          expect(messageOf(failed)).toContain(wait)
          expect(messageOf(failed)).not.toContain(token)
        }),
      )
    })
  }
})
