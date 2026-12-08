import { describe, expect, it } from "bun:test"
import { Effect, Layer, Option, Redacted, Schema, Stream } from "effect"
import { BlockId, defineCredential, defineTask, LookupFailed } from "@runbooks/blocks-core/contract"
import type { ProviderConfig, ProviderInfo } from "@runbooks/core/credential/provider"
import { GitError, GitHubApiError, GitLabApiError } from "@runbooks/core/errors"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { type EngineClient, Forbidden, LIMITS, type SessionId } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import type { GitClientShape, StatusEntry } from "@runbooks/core/services/GitClient"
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
  // Logins whose host is written as a URL, as a self-hosted instance's sign-in may keep it.
  corpurl: {
    provider: "gitlab",
    host: "https://gitlab.corp.example/",
    token: "glpat-fake-token-corp-url-77",
  },
  gheurl: {
    provider: "github",
    host: "https://git.acme.dev/api/v3",
    token: "ghp-fake-token-ghes-url-88",
  },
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
  // A repository whose clone checked out the branch trunk (`RepositoryRef.branch`).
  trunk: "https://github.com/acme/trunk.git",
  late: "https://github.com/acme/late.git",
  // Origins that name no host: a file:// URL, and a path on this computer.
  filehost: "file:///srv/git/acme/infra.git",
  pathonly: "/srv/git/acme/infra.git",
  // An origin on plain http whose host is a megabyte long: the words that name it are the lookup's to cut.
  longhost: `http://${"a".repeat(1_000_000)}/acme/infra.git`,
  // Origins written as ssh:// URLs, one with an SSH port: the token goes to the host alone.
  sshgh: "ssh://git@github.com/acme/infra.git",
  sshcorp: "ssh://git@gitlab.corp.example:2222/acme/infra.git",
  sshgh22: "ssh://git@github.com:22/acme/infra.git",
  // ssh:// origins on a host no login of the page is for, one with an SSH port.
  sshevil: "ssh://git@evil.example/acme/infra.git",
  sshevil22: "ssh://git@evil.example:22/acme/infra.git",
  // An origin written scp-like, as git takes an SSH address with no scheme.
  scpgh: "git@github.com:acme/infra.git",
}

/** Each GitPullRequest block of the page: its tag, the Clone it names, and the account whose login it names. */
const PAGE = {
  "pr-gh": { repository: "infra", account: "gh" },
  "pr-ghe": { repository: "ghes", account: "ghe" },
  "pr-gl": { repository: "lab", account: "gl" },
  "pr-corp": { repository: "selfhosted", account: "corp" },
  "pr-corpurl": { repository: "selfhosted", account: "corpurl" },
  "pr-gheurl": { repository: "ghes", account: "gheurl" },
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
  "pr-trunk": { repository: "trunk" },
  "pr-ghplain": { repository: "infra", account: "ghplain" },
  "pr-glplain": { repository: "lab", account: "glplain" },
  "pr-embedded": { repository: "embedded", account: "ghplain" },
  "pr-embeddedplain": { repository: "embeddedplain", account: "ghplain" },
  "pr-longhost": { repository: "longhost", account: "gh" },
  "pr-filehost": { repository: "filehost", account: "gh" },
  "pr-pathonly": { repository: "pathonly", account: "gh" },
  "pr-sshgh": { repository: "sshgh", account: "gh" },
  "pr-sshcorp": { repository: "sshcorp", account: "corp" },
  "pr-sshgh22": { repository: "sshgh22", account: "gh" },
  // ssh:// origins on another host than the login's: GitHub Enterprise's token for github.com, and github.com's for evil.example.
  "pr-sshelsewhere": { repository: "sshgh", account: "ghe" },
  "pr-sshevil": { repository: "sshevil", account: "gh" },
  "pr-sshevil22": { repository: "sshevil22", account: "gh" },
  // An scp-like origin on github.com with GitHub Enterprise's login.
  "pr-scpelsewhere": { repository: "scpgh", account: "ghe" },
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

/** What git and the disk say of a repository: what changed, the files as they are, and the commits ahead of each ref. */
interface World {
  readonly status: ReadonlyArray<StatusEntry>
  /** The files on disk, by their path in the repository. */
  readonly files?: Readonly<Record<string, string>>
  /** git's line counts of the tracked files it is asked about. */
  readonly counts?: GitClientShape["diffCounts"]
  /** git's count of the commits `HEAD` has that `ref` doesn't. */
  readonly ahead: (ref: string) => ReturnType<GitClientShape["countCommitsNotIn"]>
  /** git can't list the changes: its failure. */
  readonly unreadable?: GitError
}

/** A clone that checked out the branch trunk, as GitClone's does of the branch it cloned. */
const checkout = defineTask({
  name: "Checkout",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ url: Schema.String }),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["network"],
  outputs: () => ({}),
  paths: (p) => ({
    target: { root: "working", path: p.url.split("/").at(-1) ?? "repo" },
  }),
  repository: "target",
  outsideState: true,
  run: () => Stream.make({ _tag: "CheckedOut" as const, branch: "trunk" }),
  instruction: () => [],
})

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
  /** The folders git was asked for the changes of, and the refs it was asked to count commits since. */
  readonly changed: Array<string>
  readonly counted: Array<string>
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
      (name) =>
        `<${name === "trunk" ? "Checkout" : "Clone"} id="${name}" url="https://github.com/acme/${name}" />`,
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
  options: {
    /** The app's reading of the system's trust store, which only the app gives (`SystemTrust`). */
    readonly appTrust?: SystemTrustShape
    /** What git and the disk say of the repository `infra` and `trunk` hold: none unless given, and git is then asked nothing. */
    readonly world?: World
  } = {},
): Promise<A> => {
  const { appTrust, world } = options
  const calls: Array<Call> = []
  const asked: Array<string> = []
  const changed: Array<string> = []
  const counted: Array<string> = []
  const unasked: Array<string> = []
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
  const nothing = (what: string) =>
    Effect.sync(() => unasked.push(what)).pipe(
      Effect.flatMap(() =>
        Effect.fail(new GitError({ command: "git", stderr: `git was asked ${what}`, exitCode: 1 })),
      ),
    )
  const git = makeTestGitClient({
    status: (folder) =>
      world === undefined
        ? nothing("for the changes")
        : Effect.suspend(() => {
            changed.push(folder)
            return world.unreadable === undefined
              ? Effect.succeed([...world.status])
              : Effect.fail(world.unreadable)
          }),
    diffCounts: (...args) => world?.counts?.(...args) ?? nothing("for line counts"),
    countCommitsNotIn: (_folder, ref) =>
      world === undefined
        ? nothing("to count commits")
        : Effect.suspend(() => {
            counted.push(ref)
            return world.ahead(ref)
          }),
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
  const base = testFileSystem({ [RUNBOOK]: runbook() }, ["/rb"])
  // The repository's files, wherever the engine puts its folder: read by their path in it.
  const inRepository = /^.*\/(?:infra|trunk)\//
  /** What the world holds of the file at `at`, a path under the repository. */
  const heldAt = (at: string) => world?.files?.[at.replace(inRepository, "")]
  const files = {
    ...base,
    stat: (at: string) => {
      const held = heldAt(at)
      return held === undefined
        ? base.stat(at)
        : Effect.succeed({
            size: Buffer.byteLength(held),
            isFile: true,
            isDirectory: false,
            mtime: new Date(0),
            mode: Option.none(),
            identity: Option.none(),
          })
    },
    isSymbolicLink: (at: string) =>
      heldAt(at) === undefined ? base.isSymbolicLink(at) : Effect.succeed(false),
    readFileRange: (at: string, start: number, end: number) => {
      const held = heldAt(at)
      return held === undefined
        ? base.readFileRange(at, start, end)
        : Stream.make(new TextEncoder().encode(held).subarray(start, end + 1))
    },
    isContainedInReal: (at: string, container: string) =>
      inRepository.test(at) ? Effect.succeed(true) : base.isContainedInReal(at, container),
    readFileUpTo: (at: string, limit: number) => {
      const held = world?.files?.[at.replace(inRepository, "")]
      return held === undefined
        ? base.readFileUpTo(at, limit)
        : Effect.succeed({ text: held, truncated: false })
    },
  }
  const layer = serveEngine({
    registry: {
      ...TOY_REGISTRY,
      ForgeLogin: forgeLogin,
      Checkout: checkout,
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
            throw new Error(
              `${block} stayed blocked on ${account}: ${JSON.stringify(asTask(yield* person.GetBlock({ session, block: blockId(block) })).status)}`,
            )
          })
        return yield* use({
          person,
          agent,
          session,
          calls,
          asked,
          changed,
          counted,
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

/** Forges whose labels are `names`, wherever they are asked: all of them, unless `truncated` says the forge had more than it read. */
const labelled = (names: ReadonlyArray<string>, truncated = false): Forges => ({
  github: { listLabels: () => Effect.succeed({ names: [...names], truncated }) },
  gitlab: { listLabels: () => Effect.succeed({ names: [...names], truncated }) },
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

  it("sends the token to origin's host when the login keeps its host as a URL, for a self-hosted GitLab and GitHub Enterprise Server", async () => {
    await withLookups(labelled(["bug"]), ({ ask, calls, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("corpurl", "pr-corpurl")
        yield* signIn("gheurl", "pr-gheurl")
        for (const block of ["pr-corpurl", "pr-gheurl"] as const)
          expect(yield* ask(block, LABELS)).toEqual({
            _tag: "Labels",
            names: ["bug"],
            truncated: false,
          })
        expect(calls.map(({ call, token, host, args }) => [call, token, host, ...args])).toEqual([
          ["listLabels", ACCOUNTS.corpurl.token, "gitlab.corp.example", "acme", "infra"],
          ["listLabels", ACCOUNTS.gheurl.token, "git.acme.dev", "acme", "infra"],
        ])
      }),
    )
  })

  it("sends the token to origin's host when origin is an ssh:// URL, and never to its SSH port", async () => {
    await withLookups(labelled(["bug"]), ({ ask, calls, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("gh", "pr-sshgh")
        yield* signIn("corp", "pr-sshcorp")
        yield* signIn("gh", "pr-sshgh22")
        for (const block of ["pr-sshgh", "pr-sshcorp", "pr-sshgh22"] as const)
          expect(yield* ask(block, LABELS)).toEqual({
            _tag: "Labels",
            names: ["bug"],
            truncated: false,
          })
        expect(calls.map(({ call, token, host, args }) => [call, token, host, ...args])).toEqual([
          ["listLabels", ACCOUNTS.gh.token, "github.com", "acme", "infra"],
          ["listLabels", ACCOUNTS.corp.token, "gitlab.corp.example", "acme", "infra"],
          ["listLabels", ACCOUNTS.gh.token, "github.com", "acme", "infra"],
        ])
      }),
    )
  })

  it("sends the token nowhere when an SSH origin, as an ssh:// URL or scp-like, is on another host than the login's, though the forge would answer", async () => {
    await withLookups(labelled(["bug"]), ({ ask, calls, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("ghe", "pr-sshelsewhere")
        yield* signIn("gh", "pr-sshevil")
        yield* signIn("gh", "pr-sshevil22")
        yield* signIn("ghe", "pr-scpelsewhere")
        expect(yield* ask("pr-sshelsewhere", LABELS)).toEqual({
          _tag: "NoLabels",
          why: "otherHost",
          said: "The GitHub token (the credential of ghe) is for git.acme.dev, but this repository's origin is on github.com. Name a block that signs in to github.com in `gitAuthId`, then run this block again.",
        })
        for (const block of ["pr-sshevil", "pr-sshevil22", "pr-scpelsewhere"] as const)
          expect(yield* ask(block, LABELS)).toMatchObject({ _tag: "NoLabels", why: "otherHost" })
        expect(calls).toEqual([])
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

  it("lists the labels a forge read of a list longer than it reads, sorted and cut as for any list, and says it is cut", async () => {
    // Ten thousand names, the 100 pages of 100 a forge's client reads, in the reverse of their order.
    const name = (at: number) => `label-${String(at).padStart(5, "0")}`
    const read = Array.from({ length: 10_000 }, (_, at) => name(at)).reverse()
    for (const block of ["pr-gh", "pr-gl"] as const)
      await withLookups(labelled(read, true), ({ ask, signIn }) =>
        Effect.gen(function* () {
          yield* signIn(block === "pr-gh" ? "gh" : "gl", block)
          expect(yield* ask(block, LABELS)).toEqual({
            _tag: "Labels",
            names: Array.from({ length: MAX_LABELS }, (_, at) => name(at)),
            truncated: true,
          })
        }),
      )
  })

  it("says the list is cut when the forge says it read only part, even when what it read is short", async () => {
    await withLookups(labelled(["zeta", "alpha"], true), ({ ask, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("gh", "pr-gh")
        expect(yield* ask("pr-gh", LABELS)).toEqual({
          _tag: "Labels",
          names: ["alpha", "zeta"],
          truncated: true,
        })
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

  it("keeps the words about an origin's host to a few hundred characters however long the host, and they still say what is wrong", async () => {
    await withLookups(never, ({ ask, calls, signIn, wire }) =>
      Effect.gen(function* () {
        yield* signIn("gh", "pr-longhost")
        const reply = yield* ask("pr-longhost", LABELS)
        expect(reply).toMatchObject({ _tag: "NoLabels", why: "otherHost" })
        const said = (reply as { said: string }).said
        expect(said.length).toBeLessThan(500)
        expect(wire(reply).length).toBeLessThan(500)
        expect(said).toContain(
          "uses plain http, and the GitHub token is only sent over https. Point origin at an https or SSH URL",
        )
        expect(said).toContain("This repository's origin on aaaa")
        expect(calls).toEqual([])
      }),
    )
  })

  it("says origin names no host, so the token was sent nowhere, for a file URL and for a path, and not that there is no origin", async () => {
    await withLookups(never, ({ ask, calls, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("gh", "pr-filehost")
        for (const block of ["pr-filehost", "pr-pathonly"] as const) {
          const reply = yield* ask(block, LABELS)
          expect(reply).toMatchObject({ _tag: "NoLabels", why: "otherHost" })
          expect((reply as { said: string }).said).toContain(
            "couldn't tell which host this repository's origin is on, so the GitHub token was not sent anywhere",
          )
        }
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
        given === undefined ? {} : { appTrust: given },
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

const CHANGES = { _tag: "Changes" } as const

/** A tracked file's line counts, as git gives them. */
const tracked = (path: string, [additions, deletions]: [number, number]) => ({
  path,
  additions,
  deletions,
  isBinary: false,
})

describe("GitPullRequest's lookup, for the changes a request would commit", () => {
  const empty = (over: Partial<World> = {}): World => ({
    status: [],
    ahead: () => Effect.succeed(0),
    ...over,
  })

  it("counts the files and lines the commit would carry and the commits ahead of the base, of the repository the block names, with no credential and no call to a forge", async () => {
    const world = empty({
      status: [
        { path: "main.tf", status: "M" },
        { path: "added.txt", status: "??" },
      ],
      files: { "main.tf": "a\nb\nc\n", "added.txt": "one\ntwo\n" },
      counts: () => Effect.succeed([tracked("main.tf", [2, 1])]),
      ahead: (ref) =>
        ref === "refs/remotes/origin/main" ? Effect.succeed(3) : Effect.die("origin's copy first"),
    })
    await withLookups(
      {},
      ({ ask, asked, calls, changed, counted }) =>
        Effect.gen(function* () {
          expect(yield* ask("pr-bare", { ...CHANGES, base: "main" })).toEqual({
            _tag: "Changes",
            files: 2,
            counted: 2,
            // added.txt +2; main.tf a, x -> a, b, c: +2 -1.
            additions: 4,
            deletions: 1,
            nested: [],
            nestedCount: 0,
            listed: [
              { path: "added.txt", change: "created" },
              { path: "main.tf", change: "modified" },
            ],
            ahead: 3,
          })
          expect(changed).toHaveLength(1)
          expect(changed[0]).toMatch(/^\/work\/.+\/infra$/)
          expect(counted).toEqual(["refs/remotes/origin/main"])
          // No origin was read and no forge asked: nothing here needs a login.
          expect(asked).toEqual([])
          expect(calls).toEqual([])
        }),
      { world },
    )
  })

  it("reads the folder of the repository the block names, whatever the request says", async () => {
    await withLookups(
      {},
      ({ ask, changed }) =>
        Effect.gen(function* () {
          yield* ask("pr-bare", { ...CHANGES, folder: "/etc", path: "/root", repository: "late" })
          expect(changed).toHaveLength(1)
          expect(changed[0]).toMatch(/^\/work\/.+\/infra$/)
        }),
      { world: empty() },
    )
  })

  it("counts the commits ahead of the Base Branch typed, else of the branch the repository's block checked out, and none when it has none", async () => {
    await withLookups(
      {},
      ({ ask, counted }) =>
        Effect.gen(function* () {
          yield* ask("pr-trunk", CHANGES)
          yield* ask("pr-trunk", { ...CHANGES, base: "  " })
          yield* ask("pr-trunk", { ...CHANGES, base: " release " })
          expect(counted).toEqual([
            "refs/remotes/origin/trunk",
            "refs/remotes/origin/trunk",
            "refs/remotes/origin/release",
          ])
          // A clone that checked out no branch (a tag, a commit) leaves none to count from.
          counted.length = 0
          expect(yield* ask("pr-bare", CHANGES)).toMatchObject({ _tag: "Changes", ahead: 0 })
          expect(counted).toEqual([])
        }),
      { world: empty({ ahead: () => Effect.succeed(1) }) },
    )
  })

  it("counts no commits for a base that is no branch name, and asks git for none", async () => {
    await withLookups(
      {},
      ({ ask, counted }) =>
        Effect.gen(function* () {
          for (const base of ["-x", "a b", "../x", "x..y", "main.lock", "a~b", "a\nb"])
            expect(yield* ask("pr-trunk", { ...CHANGES, base })).toMatchObject({
              _tag: "Changes",
              ahead: 0,
            })
          expect(counted).toEqual([])
        }),
      { world: empty({ ahead: () => Effect.succeed(9) }) },
    )
  })

  it("takes a base of 255 characters, and refuses one of a character more", async () => {
    await withLookups(
      {},
      ({ ask }) =>
        Effect.gen(function* () {
          expect(yield* ask("pr-bare", { ...CHANGES, base: "b".repeat(255) })).toMatchObject({
            _tag: "Changes",
          })
          const refused = yield* Effect.flip(ask("pr-bare", { ...CHANGES, base: "b".repeat(256) }))
          expect(refused).toMatchObject({ _tag: "LookupRefused", reason: "badRequest" })
        }),
      { world: empty() },
    )
  })

  it("counts every file past the 500 the tab lists, the lines of the first 500 only, and names the nested repositories, even those after them", async () => {
    const paths = Array.from({ length: 520 }, (_, at) => `f${String(at).padStart(3, "0")}.txt`)
    const world = empty({
      status: [
        ...paths.map((path) => ({ path, status: "??" })),
        { path: "z-lib/", status: "??" },
        { path: "vendor/", status: "??" },
      ],
      files: Object.fromEntries(paths.map((path) => [path, "line\n"])),
    })
    await withLookups(
      {},
      ({ ask }) =>
        Effect.gen(function* () {
          expect(yield* ask("pr-bare", CHANGES)).toEqual({
            _tag: "Changes",
            files: 520,
            counted: 500,
            additions: 500,
            deletions: 0,
            nested: ["vendor", "z-lib"],
            nestedCount: 2,
            // The first 50 files, which the reply names with how each changed.
            listed: paths.slice(0, 50).map((path) => ({ path, change: "created" })),
            ahead: 0,
          })
        }),
      { world },
    )
  })

  it("says there is no repository before the block that makes it is done, and reads nothing", async () => {
    await withLookups(
      {},
      ({ ask, changed, signIn }) =>
        Effect.gen(function* () {
          // The engine asks the login the block names to be signed in, whatever is asked of it.
          yield* signIn("gh", "pr-late")
          expect(yield* ask("pr-late", CHANGES)).toEqual({ _tag: "NoRepository" })
          expect(changed).toEqual([])
        }),
      { world: empty() },
    )
  })

  it("fails with git's words, with no control character in them, when git can't list the changes", async () => {
    const unreadable = new GitError({
      command: "git status",
      stderr: "\u001b[31mfatal: not a git repository\u001b[0m",
      exitCode: 128,
    })
    await withLookups(
      {},
      ({ ask }) =>
        Effect.gen(function* () {
          const failed = yield* Effect.flip(ask("pr-bare", CHANGES))
          expect(failed).toBeInstanceOf(LookupFailed)
          expect(failed instanceof LookupFailed && failed.message).toContain(
            "git could not list the changes in /work/",
          )
          expect(failed instanceof LookupFailed && failed.message).toContain(
            "fatal: not a git repository",
          )
          expect(failed instanceof LookupFailed && failed.message).not.toContain("\u001b")
        }),
      { world: empty({ unreadable }) },
    )
  })

  it("is refused to an agent, which has the Changed files of a repository by no tool of the summary's", async () => {
    await withLookups(
      {},
      (lookups) =>
        Effect.gen(function* () {
          const refused = yield* Effect.flip(
            lookups.agent.Lookup({
              session: lookups.session,
              block: blockId("pr-bare"),
              request: CHANGES,
            }),
          )
          expect(refused).toEqual(
            new Forbidden({ command: "Lookup", origin: "agent", reason: "personOnly" }),
          )
          expect(lookups.changed).toEqual([])
        }),
      { world: empty() },
    )
  })
})
