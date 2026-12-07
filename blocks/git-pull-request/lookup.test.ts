import { describe, expect, it } from "bun:test"
import { Effect, Layer, Option, Redacted, Schema, Stream } from "effect"
import { BlockId, defineCredential, LookupFailed } from "@runbooks/blocks-core/contract"
import type { ProviderConfig, ProviderInfo } from "@runbooks/core/credential/provider"
import { GitError, GitHubApiError, GitLabApiError } from "@runbooks/core/errors"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { type EngineClient, Forbidden, LIMITS, type SessionId } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import type { GitHubClientShape } from "@runbooks/core/services/GitHubClient"
import type { GitLabClientShape } from "@runbooks/core/services/GitLabClient"
import { SystemTrust, type SystemTrustShape } from "@runbooks/core/services/SystemTrust"
import {
  blockOfStateDir,
  testCredentialProviders,
} from "@runbooks/core/test-utils/TestCredentialProviders"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import {
  makeTestBoilerplate,
  makeTestGitClient,
  makeTestGitHubClient,
  makeTestGitLabClient,
} from "@runbooks/core/test-utils/TestLayer"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { asCredential, asTask } from "@runbooks/core/test-utils/views"
import { gitHubPullRequest, gitPullRequest } from "./block.ts"
import { MAX_LABEL_CHARS, MAX_LABELS } from "./asks.ts"

// GitPullRequest's lookup, the labels its form lists, through the real
// engine as the window's client asks it: over a fake GitHub and a fake
// GitLab client that note the token and the host each call was sent, and a
// fake git that says where each repository's origin is. The token comes
// from the git credential `gitAuthId` names, goes only to the host origin
// is on, and never reaches a reply. The dropdown in the window is
// View.test.tsx's.

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

/** Each account a test signs in as: the provider, the host and the token its sign-in gives. */
const ACCOUNTS = {
  gh: { provider: "github", host: "github.com", token: "ghp-fake-token-for-github-1" },
  ghe: { provider: "github", host: "git.acme.dev", token: "ghp-fake-token-for-ghes-22" },
  gl: { provider: "gitlab", host: "gitlab.com", token: "glpat-fake-token-for-gitlab-3" },
  corp: { provider: "gitlab", host: "gitlab.corp.example", token: "glpat-fake-token-corp-66" },
  other: { provider: "bitbucket", host: "bitbucket.org", token: "bb-fake-token-for-other-5" },
  // Tokens of no shape the redaction knows (ghp_, glpat-): only the lookup's own check hides them.
  ghplain: { provider: "github", host: "github.com", token: "FAKESECRET1234" },
  glplain: { provider: "gitlab", host: "gitlab.com", token: "FAKESECRET5678" },
} as const
type Account = keyof typeof ACCOUNTS

/**
 * Where each repository's origin is, by the name of the folder its Clone
 * makes. `noorigin` has none; `keys` names no GitHub owner.
 */
const REMOTES: Readonly<Record<string, string | undefined>> = {
  infra: "https://github.com/acme/infra.git",
  ghes: "https://git.acme.dev/acme/infra.git",
  lab: "https://gitlab.com/acme/platform/lab.git",
  selfhosted: "https://gitlab.corp.example/acme/infra.git",
  plain: "http://github.com/acme/plain.git",
  // A remote that holds a token, as one cloned with it typed in does.
  embedded: "https://someone:FAKESECRET1234@github.com/acme/embedded.git",
  embeddedplain: "http://someone:FAKESECRET1234@github.com/acme/embeddedplain.git",
  keys: "git@github.com:../../user/keys.git",
  noorigin: undefined,
  late: "https://github.com/acme/late.git",
}

/** Each GitPullRequest block of the page: its tag, the Clone it names, and the account whose login it names. */
const PAGE = {
  "pr-gh": { repository: "infra", account: "gh" },
  "pr-ghe": { repository: "ghes", account: "ghe" },
  "pr-gl": { repository: "lab", account: "gl" },
  "pr-corp": { repository: "selfhosted", account: "corp" },
  "pr-bare": { repository: "infra" },
  "pr-other": { repository: "infra", account: "other" },
  // A GitHub block locked to GitHub, whose login is GitLab's.
  "pr-locked": { tag: "GitHubPullRequest", repository: "infra", account: "gl" },
  // GitHub's token for another host than origin's, and origin on plain http.
  "pr-elsewhere": { repository: "infra", account: "ghe" },
  "pr-plain": { repository: "plain", account: "gh" },
  "pr-noorigin": { repository: "noorigin", account: "gh" },
  "pr-keys": { repository: "keys", account: "gh" },
  "pr-late": { repository: "late", account: "gh" },
  "pr-ghplain": { repository: "infra", account: "ghplain" },
  "pr-glplain": { repository: "lab", account: "glplain" },
  "pr-embedded": { repository: "embedded", account: "ghplain" },
  "pr-embeddedplain": { repository: "embeddedplain", account: "ghplain" },
} as const satisfies Record<string, { tag?: string; repository: string; account?: Account }>
type Page = keyof typeof PAGE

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
  /** The arguments between the token and the host: the owner and repository. */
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
  /** The folders git was asked for the origin of. */
  readonly asked: Array<string>
  /** Signs `account` in, and waits for `block`, which names its login, to be ready to run. */
  readonly signIn: (account: Account, block: Page) => Effect.Effect<void, unknown>
  readonly ask: (block: Page, request: unknown) => Effect.Effect<unknown, unknown>
  /** The reply, as the one JSON string every client is sent. */
  readonly wire: (reply: unknown) => string
}

/** The runbook: each account's login, each repository's Clone, and the page's blocks. */
const runbook = (): string =>
  [
    ...(Object.keys(ACCOUNTS) as Array<Account>).map((id) => `<ForgeLogin id="${id}" />`),
    ...Object.keys(REMOTES).map(
      (name) => `<Clone id="${name}" url="https://github.com/acme/${name}" />`,
    ),
    ...(
      Object.entries(PAGE) as Array<[Page, { tag?: string; repository: string; account?: Account }]>
    ).map(
      ([id, { tag = "GitPullRequest", repository, account }]) =>
        `<${tag} id="${id}" title="Open" repository="${repository}"${
          account === undefined ? "" : ` gitAuthId="${account}"`
        } />`,
    ),
  ].join("\n\n")

/** A session of the page over the fake forges, with every Clone but `late` run. */
const withLookups = <A>(
  forges: Forges,
  use: (lookups: Lookups) => Effect.Effect<A, unknown>,
  /** The app's reading of the system's trust store, which only the app gives (`SystemTrust`). */
  appTrust?: SystemTrustShape,
): Promise<A> => {
  const calls: Array<Call> = []
  const asked: Array<string> = []
  const noted = (
    call: string,
    token: string,
    host: string | undefined,
    args: ReadonlyArray<unknown>,
  ) => calls.push({ call, token, host, args })
  /** `client`'s calls, each noting the token and host it was sent as it answers. */
  const noting = (client: Readonly<Record<string, unknown>> | undefined) =>
    Object.fromEntries(
      Object.entries(client ?? {}).map(([name, call]) => [
        name,
        (...args: ReadonlyArray<unknown>) => {
          const [token, ...rest] = args as [string, ...Array<unknown>]
          noted(name, token, rest.at(-1) as string | undefined, rest.slice(0, -1))
          return (call as (...a: ReadonlyArray<unknown>) => unknown)(...args)
        },
      ]),
    )
  const github = makeTestGitHubClient(noting(forges.github) as Partial<GitHubClientShape>)
  const gitlab = makeTestGitLabClient(noting(forges.gitlab) as Partial<GitLabClientShape>)
  const git = makeTestGitClient({
    getRemoteUrl: (folder) =>
      Effect.suspend(() => {
        asked.push(folder)
        const remote = REMOTES[folder.split("/").at(-1) ?? ""]
        return remote === undefined
          ? Effect.fail(
              new GitError({
                command: "git remote get-url origin",
                stderr: "error: No such remote 'origin'",
                exitCode: 2,
              }),
            )
          : Effect.succeed(remote)
      }),
  })
  const files = testFileSystem({ [RUNBOOK]: runbook() }, ["/rb"])
  const layer = serveEngine({
    registry: {
      ...TOY_REGISTRY,
      ForgeLogin: forgeLogin,
      GitPullRequest: gitPullRequest,
      GitHubPullRequest: gitHubPullRequest,
    },
    appVersion: "0.31.0",
    workingFolders: "/work",
    stateFolders: "/state",
    processEnvironment: {},
  }).pipe(
    Layer.provideMerge(testSettingsStore({ agentAccess: true })),
    Layer.provideMerge(makeTestBoilerplate()),
    Layer.provideMerge(Layer.mergeAll(Layer.succeed(FileSystem, files), makeTestSpawner([]), git)),
    Layer.provideMerge(Layer.merge(github, gitlab)),
    Layer.provideMerge(appTrust === undefined ? Layer.empty : Layer.succeed(SystemTrust, appTrust)),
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
        for (const name of Object.keys(REMOTES).filter((each) => each !== "late")) {
          yield* person.RunBlock({ session, block: blockId(name) })
          yield* person.WaitForBlock({ session, block: blockId(name), timeoutMillis: 10_000 })
        }
        const signIn = (account: Account, block: Page) =>
          Effect.gen(function* () {
            yield* person.ActOnCredential({
              session,
              block: blockId(account),
              action: { _tag: "SignIn", method: "token", fields: { token: Redacted.make("x") } },
            })
            // The block waits for its Clone too, which one of the page's never gets.
            const waits = PAGE[block].repository === "late"
            for (let attempt = 0; attempt < 200; attempt++) {
              const view = yield* person.GetBlock({ session, block: blockId(account) })
              const signedIn = asCredential(view).status._tag === "Done"
              if (
                signedIn &&
                (waits ||
                  asTask(yield* person.GetBlock({ session, block: blockId(block) })).status._tag !==
                    "Blocked")
              )
                return
              yield* Effect.sleep("10 millis")
            }
            throw new Error(`${block} stayed blocked on ${account}`)
          })
        return yield* use({
          person,
          agent,
          session,
          calls,
          asked,
          signIn,
          ask: (block, request) =>
            person.Lookup({
              session,
              block: blockId(block),
              request: request as never,
            }),
          wire: (reply) => JSON.stringify(reply),
        })
      }),
    ).pipe(Effect.provide(layer)),
  )
}

const LABELS = { _tag: "Labels" } as const

/** Forges whose labels are `names`, wherever they are asked. */
const labelled = (names: ReadonlyArray<string>): Forges => ({
  github: { listLabels: () => Effect.succeed([...names]) },
  gitlab: { listLabels: () => Effect.succeed([...names]) },
})

describe("GitPullRequest's lookup, for the labels of a repository", () => {
  it("lists them by name, in any case, each once, whichever the forge listed first", async () => {
    await withLookups(
      labelled(["zeta", "Bug", "alpha", "bug", "Alpha", "docs"]),
      ({ ask, signIn }) =>
        Effect.gen(function* () {
          yield* signIn("gh", "pr-gh")
          expect(yield* ask("pr-gh", LABELS)).toEqual({
            _tag: "Labels",
            names: ["Alpha", "Bug", "docs", "zeta"],
            truncated: false,
          })
        }),
    )
  })

  it("sends the token of the login gitAuthId names to the host origin is on, with the owner and repository origin names, for GitHub, GitLab and a self-hosted instance", async () => {
    await withLookups(labelled(["bug"]), ({ ask, calls, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("gh", "pr-gh")
        yield* signIn("ghe", "pr-ghe")
        yield* signIn("gl", "pr-gl")
        yield* signIn("corp", "pr-corp")
        for (const block of ["pr-gh", "pr-ghe", "pr-gl", "pr-corp"] as const)
          expect(yield* ask(block, LABELS)).toEqual({
            _tag: "Labels",
            names: ["bug"],
            truncated: false,
          })
        expect(calls.map(({ call, token, host, args }) => [call, token, host, ...args])).toEqual([
          ["listLabels", ACCOUNTS.gh.token, "github.com", "acme", "infra"],
          ["listLabels", ACCOUNTS.ghe.token, "git.acme.dev", "acme", "infra"],
          ["listLabels", ACCOUNTS.gl.token, "gitlab.com", "acme/platform", "lab"],
          ["listLabels", ACCOUNTS.corp.token, "gitlab.corp.example", "acme", "infra"],
        ])
      }),
    )
  })

  it("reads origin from the folder of the repository the block names, whatever the request says", async () => {
    await withLookups(labelled(["bug"]), ({ ask, asked, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("gh", "pr-gh")
        yield* ask("pr-gh", { ...LABELS, folder: "/etc", repository: "late", path: "/root" })
        expect(asked).toHaveLength(1)
        expect(asked[0]).toMatch(/^\/work\/.+\/infra$/)
      }),
    )
  })

  it("lists at most the first 1,000 by name, and says when it cut the list", async () => {
    const name = (at: number) => `label-${String(at).padStart(4, "0")}`
    const many = (count: number) =>
      labelled(Array.from({ length: count }, (_, at) => name(at)).reverse())
    await withLookups(many(MAX_LABELS + 1), ({ ask, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("gh", "pr-gh")
        const reply = yield* ask("pr-gh", LABELS)
        expect(reply).toEqual({
          _tag: "Labels",
          names: Array.from({ length: MAX_LABELS }, (_, at) => name(at)),
          truncated: true,
        })
      }),
    )
    await withLookups(many(MAX_LABELS), ({ ask, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("gh", "pr-gh")
        const reply = yield* ask("pr-gh", LABELS)
        expect((reply as { names: ReadonlyArray<string> }).names).toHaveLength(MAX_LABELS)
        expect((reply as { truncated: boolean }).truncated).toBe(false)
      }),
    )
  })

  it("leaves out a name of over 255 characters, a blank one, and one with a control character or half a surrogate pair, and counts the cut after", async () => {
    const longest = "x".repeat(MAX_LABEL_CHARS)
    const names = [
      "ok",
      longest,
      `${longest}y`,
      "",
      "   ",
      "bell\u0007",
      "tab\there",
      "line\nbreak",
      "del\u007f",
      "c1\u0085",
      "half\ud800",
      // Characters a reader doesn't see are the window's to mark, not the lookup's to drop.
      `right${String.fromCodePoint(0x202e)}left`,
    ]
    await withLookups(labelled(names), ({ ask, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("gh", "pr-gh")
        expect(yield* ask("pr-gh", LABELS)).toEqual({
          _tag: "Labels",
          names: ["ok", `right${String.fromCodePoint(0x202e)}left`, longest],
          truncated: false,
        })
      }),
    )
  })

  it("fits 1,000 names of the most it takes, in the characters JSON escapes most, in the reply the engine sends", async () => {
    const names = Array.from(
      { length: MAX_LABELS },
      (_, at) => `${String(at).padStart(4, "0")}${'"'.repeat(MAX_LABEL_CHARS - 4)}`,
    )
    await withLookups(labelled(names), ({ ask, signIn, wire }) =>
      Effect.gen(function* () {
        yield* signIn("gh", "pr-gh")
        const reply = yield* ask("pr-gh", LABELS)
        expect((reply as { names: ReadonlyArray<string> }).names).toHaveLength(MAX_LABELS)
        expect(wire(reply).length).toBeLessThan(LIMITS.maxLookupReplyChars)
      }),
    )
  })
})

describe("GitPullRequest's lookup, when there is no list to give", () => {
  /** Forges that fail the test if they are asked for anything. */
  const never: Forges = {
    github: { listLabels: () => Effect.die("GitHub was asked") },
    gitlab: { listLabels: () => Effect.die("GitLab was asked") },
  }

  it("says there is no credential for a block that names no gitAuthId, whatever tokens the run would have", async () => {
    await withLookups(never, ({ ask, calls }) =>
      Effect.gen(function* () {
        expect(yield* ask("pr-bare", LABELS)).toEqual({ _tag: "NoLabels", why: "noCredential" })
        expect(calls).toEqual([])
      }),
    )
  })

  it("says the login is for another provider, for a block of no provider whose login is a third one's, and for one locked to GitHub whose login is GitLab's", async () => {
    await withLookups(never, ({ ask, calls, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("other", "pr-other")
        yield* signIn("gl", "pr-locked")
        expect(yield* ask("pr-other", LABELS)).toEqual({ _tag: "NoLabels", why: "otherProvider" })
        expect(yield* ask("pr-locked", LABELS)).toEqual({ _tag: "NoLabels", why: "otherProvider" })
        expect(calls).toEqual([])
      }),
    )
  })

  it("says the token is for another host than origin's, in the run's own words, and sends the token nowhere", async () => {
    await withLookups(never, ({ ask, calls, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("ghe", "pr-elsewhere")
        const reply = yield* ask("pr-elsewhere", LABELS)
        expect(reply).toEqual({
          _tag: "NoLabels",
          why: "otherHost",
          said: "The GitHub token (the credential of ghe) is for git.acme.dev, but this repository's origin is on github.com. Name a block that signs in to github.com in `gitAuthId`, then run this block again.",
        })
        expect(calls).toEqual([])
      }),
    )
  })

  it("says origin is plain http, where the token is never sent, and sends it nowhere", async () => {
    await withLookups(never, ({ ask, calls, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("gh", "pr-plain")
        const reply = yield* ask("pr-plain", LABELS)
        expect(reply).toMatchObject({ _tag: "NoLabels", why: "otherHost" })
        expect((reply as { said: string }).said).toContain("uses plain http")
        expect(calls).toEqual([])
      }),
    )
  })

  it("says there is no repository before the block that makes it is done", async () => {
    await withLookups(never, ({ ask, asked, calls, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("gh", "pr-late")
        expect(yield* ask("pr-late", LABELS)).toEqual({ _tag: "NoLabels", why: "noRepository" })
        expect(asked).toEqual([])
        expect(calls).toEqual([])
      }),
    )
  })

  it("says there is no origin for a repository with none, and for one whose origin names no GitHub owner and repository", async () => {
    await withLookups(never, ({ ask, calls, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("gh", "pr-noorigin")
        for (const block of ["pr-noorigin", "pr-keys"] as const)
          expect(yield* ask(block, LABELS)).toEqual({ _tag: "NoLabels", why: "noOrigin" })
        expect(calls).toEqual([])
      }),
    )
  })

  it("is refused to an agent, which sends no request to a forge", async () => {
    await withLookups(never, (lookups) =>
      Effect.gen(function* () {
        yield* lookups.signIn("gh", "pr-gh")
        const refused = yield* Effect.flip(
          lookups.agent.Lookup({
            session: lookups.session,
            block: blockId("pr-gh"),
            request: LABELS,
          }),
        )
        expect(refused).toEqual(
          new Forbidden({ command: "Lookup", origin: "agent", reason: "personOnly" }),
        )
        expect(lookups.calls).toEqual([])
        expect(lookups.asked).toEqual([])
      }),
    )
  })

  it("refuses a request that isn't one for labels, asking a forge nothing", async () => {
    await withLookups(never, ({ ask, calls, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("gh", "pr-gh")
        for (const request of [{}, { _tag: "Owners" }, { _tag: "labels" }, "Labels", null]) {
          const refused = yield* Effect.flip(ask("pr-gh", request))
          expect(refused).toMatchObject({ _tag: "LookupRefused", reason: "badRequest" })
        }
        expect(calls).toEqual([])
      }),
    )
  })
})

describe("GitPullRequest's lookup, when the forge says no", () => {
  const TOKEN = ACCOUNTS.gh.token
  const messageOf = (failure: unknown): string =>
    failure instanceof LookupFailed ? failure.message : ""

  it("gives the forge's words as the failure, with the status and with no token in them, even when the forge echoed it", async () => {
    const echoes: Forges = {
      github: {
        listLabels: () =>
          Effect.fail(new GitHubApiError({ status: 401, message: `Bad credentials for ${TOKEN}` })),
      },
    }
    await withLookups(echoes, ({ ask, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("gh", "pr-gh")
        const hidden = yield* Effect.flip(ask("pr-gh", LABELS))
        expect(hidden).toBeInstanceOf(LookupFailed)
        expect(messageOf(hidden)).toContain("GitHub at github.com answered 401")
        expect(JSON.stringify(hidden)).not.toContain(TOKEN)
      }),
    )
    await withLookups(
      {
        github: {
          listLabels: () => Effect.fail(new GitHubApiError({ status: 404, message: "Not Found" })),
        },
      },
      ({ ask, signIn }) =>
        Effect.gen(function* () {
          yield* signIn("ghe", "pr-ghe")
          const failed = yield* Effect.flip(ask("pr-ghe", LABELS))
          expect(messageOf(failed)).toBe("GitHub at git.acme.dev answered 404: Not Found")
        }),
    )
  })

  it("says GitLab's labels need the read_api scope when it refuses the token, and not for any other status", async () => {
    let status = 403
    const refuses: Forges = {
      gitlab: {
        listLabels: () =>
          Effect.fail(new GitLabApiError({ status, message: "insufficient_scope" })),
      },
    }
    await withLookups(refuses, ({ ask, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("gl", "pr-gl")
        for (const refused of [401, 403]) {
          status = refused
          expect(messageOf(yield* Effect.flip(ask("pr-gl", LABELS)))).toContain("read_api")
        }
        status = 500
        expect(messageOf(yield* Effect.flip(ask("pr-gl", LABELS)))).not.toContain("read_api")
      }),
    )
  })

  it("says to wait, not to sign in again, for a rate limit, and what a certificate failure means", async () => {
    let failure: GitHubApiError = new GitHubApiError({
      status: 429,
      message: "Retry later",
      rateLimited: true,
      retryAfterMillis: 120_000,
    })
    await withLookups({ github: { listLabels: () => Effect.fail(failure) } }, ({ ask, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("gh", "pr-gh")
        const limited = messageOf(yield* Effect.flip(ask("pr-gh", LABELS)))
        expect(limited).toMatch(/no more requests/)
        expect(limited).toMatch(/2 minutes/)
        expect(limited).not.toMatch(/sign in again/i)
        failure = new GitHubApiError({ status: 0, message: "self signed certificate", kind: "tls" })
        const certificate = messageOf(yield* Effect.flip(ask("pr-gh", LABELS)))
        expect(certificate).toContain("isn't signed by an authority Runbooks trusts")
      }),
    )
  })

  it("says how to fix a certificate failure in the app's words where the app gives its trust store, and in the command's where it gives none", async () => {
    const failure = new GitHubApiError({
      status: 0,
      message: "self signed certificate",
      kind: "tls",
    })
    const trust: SystemTrustShape = { reread: Effect.succeedNone, caBundleFile: Effect.succeedNone }
    const certificateFailure = (given?: SystemTrustShape) =>
      withLookups(
        { github: { listLabels: () => Effect.fail(failure) } },
        ({ ask, signIn }) =>
          Effect.gen(function* () {
            yield* signIn("gh", "pr-gh")
            return messageOf(yield* Effect.flip(ask("pr-gh", LABELS)))
          }),
        given,
      )
    const inApp = await certificateFailure(trust)
    expect(inApp).toContain("Custom CA Certificate")
    expect(inApp).toContain("then try again.")
    expect(await certificateFailure()).toContain("NODE_EXTRA_CA_CERTS")
  })

  /**
   * Each way a forge's words quote the token the lookup sent: a 401, a 429
   * rate limit, and a 403 that asks to wait.
   */
  const QUOTING = [
    ["a 401", { status: 401 }],
    ["a rate limit", { status: 429, rateLimited: true }],
    ["a 403 with retry-after", { status: 403, retryAfterMillis: 60_000 }],
  ] as const

  for (const [name, refusal] of QUOTING)
    it(`never shows the token GitHub's words quote, for ${name}`, async () => {
      const { token } = ACCOUNTS.ghplain
      const github: Partial<GitHubClientShape> = {
        listLabels: (sent) =>
          Effect.fail(new GitHubApiError({ ...refusal, message: `Bearer ${sent} refused` })),
      }
      await withLookups({ github }, ({ ask, calls, signIn }) =>
        Effect.gen(function* () {
          yield* signIn("ghplain", "pr-ghplain")
          const failed = yield* Effect.flip(ask("pr-ghplain", LABELS))
          // The forge quoted the token the lookup sent, so the check is not vacuous.
          expect(calls.map((sent) => sent.token)).toEqual([token])
          expect(failed).toBeInstanceOf(LookupFailed)
          expect(JSON.stringify(failed)).not.toContain(token)
        }),
      )
    })

  it("never shows the token a remote holds, in the labels listed or in what it says of plain http", async () => {
    const { token } = ACCOUNTS.ghplain
    await withLookups(labelled(["bug"]), ({ ask, calls, signIn, wire }) =>
      Effect.gen(function* () {
        yield* signIn("ghplain", "pr-embedded")
        yield* signIn("ghplain", "pr-embeddedplain")
        const listed = yield* ask("pr-embedded", LABELS)
        const refused = yield* ask("pr-embeddedplain", LABELS)
        expect(listed).toEqual({ _tag: "Labels", names: ["bug"], truncated: false })
        expect(refused).toMatchObject({ _tag: "NoLabels", why: "otherHost" })
        expect(calls.map((sent) => sent.host)).toEqual(["github.com"])
        expect(wire(listed) + wire(refused)).not.toContain(token)
        expect(wire(refused)).not.toContain("someone")
      }),
    )
  })
})

describe("GitPullRequest's lookup, for GitLab's token", () => {
  it("never shows the token a GitLab refusal quotes", async () => {
    const { token } = ACCOUNTS.glplain
    const gitlab: Partial<GitLabClientShape> = {
      listLabels: (sent) =>
        Effect.fail(new GitLabApiError({ status: 401, message: `Invalid token ${sent}` })),
    }
    await withLookups({ gitlab }, ({ ask, calls, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("glplain", "pr-glplain")
        const failed = yield* Effect.flip(ask("pr-glplain", LABELS))
        expect(calls.map((sent) => sent.token)).toEqual([token])
        expect(JSON.stringify(failed)).not.toContain(token)
      }),
    )
  })
})
