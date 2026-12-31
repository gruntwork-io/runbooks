import { describe, expect, it } from "bun:test"
import { Effect, Layer, Option, Redacted, Result, Schema, Stream } from "effect"
import { BlockId, defineTask, LookupFailed } from "@runbooks/blocks-core/contract"
import {
  FileNotFoundError,
  GitError,
  GitHubApiError,
  GitLabApiError,
  RetryAfterMillis,
  SpawnError,
  type StartFailure,
} from "@runbooks/core/errors"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { type EngineClient, Forbidden, LIMITS, type SessionId } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import type { GitClientShape, StatusEntry } from "@runbooks/core/services/GitClient"
import type { GitHubClientShape } from "@runbooks/core/services/GitHubClient"
import type { GitLabClientShape } from "@runbooks/core/services/GitLabClient"
import { SystemTrust, type SystemTrustShape } from "@runbooks/core/services/SystemTrust"
import { runWritingEnv } from "@runbooks/core/test-utils/envSessions"
import { testCredentialProviders } from "@runbooks/core/test-utils/TestCredentialProviders"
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
import {
  type Call,
  COMMON_ACCOUNTS,
  type Forges,
  forgeLogin,
  forgeProvider,
} from "@runbooks/core/test-utils/forgeLogin"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { asCredential, asTask } from "@runbooks/core/test-utils/views"
import { gitHubPullRequest, gitPullRequest } from "./block.ts"
import { LabelsReply, MAX_LABEL_CHARS, MAX_LABELS } from "./asks.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const ACCOUNTS = {
  ...COMMON_ACCOUNTS,
  corp: { provider: "gitlab", host: "gitlab.corp.example", token: "glpat-fake-token-corp-66" },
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
} as const
type Account = keyof typeof ACCOUNTS

const forge = forgeProvider(ACCOUNTS)

/** A token the block holds that isn't its login's, as one of a variable it takes is. */
const HELD = "fake-gitlab-token-held-91d4"

const holdsNoToken = (text: string) => {
  for (const { token } of Object.values(ACCOUNTS)) expect(text).not.toContain(token)
}

const REMOTES: Readonly<Record<string, string | undefined>> = {
  infra: "https://github.com/acme/infra.git",
  ghes: "https://git.acme.dev/acme/infra.git",
  lab: "https://gitlab.com/acme/platform/lab.git",
  selfhosted: "https://gitlab.corp.example/acme/infra.git",
  plain: "http://github.com/acme/plain.git",
  embedded: "https://someone:FAKESECRET1234@github.com/acme/embedded.git",
  embeddedplain: "http://someone:FAKESECRET1234@github.com/acme/embeddedplain.git",
  keys: "git@github.com:../../user/keys.git",
  noorigin: undefined,
  trunk: "https://github.com/acme/trunk.git",
  late: "https://github.com/acme/late.git",
  filehost: "file:///srv/git/acme/infra.git",
  pathonly: "/srv/git/acme/infra.git",
  longhost: `http://${"a".repeat(1_000_000)}/acme/infra.git`,
  sshgh: "ssh://git@github.com/acme/infra.git",
  sshcorp: "ssh://git@gitlab.corp.example:2222/acme/infra.git",
  sshgh22: "ssh://git@github.com:22/acme/infra.git",
  sshevil: "ssh://git@evil.example/acme/infra.git",
  sshevil22: "ssh://git@evil.example:22/acme/infra.git",
  scpgh: "git@github.com:acme/infra.git",
}

type PageBlock = { tag?: string; repository: string; account?: Account; envFrom?: string }

const PAGE = {
  "pr-gh": { repository: "infra", account: "gh" },
  "pr-ghe": { repository: "ghes", account: "ghe" },
  "pr-gl": { repository: "lab", account: "gl" },
  "pr-corp": { repository: "selfhosted", account: "corp" },
  "pr-corpurl": { repository: "selfhosted", account: "corpurl" },
  "pr-gheurl": { repository: "ghes", account: "gheurl" },
  "pr-bare": { repository: "infra", envFrom: "script" },
  "pr-other": { repository: "infra", account: "other" },
  "pr-locked": { tag: "GitHubPullRequest", repository: "infra", account: "gl" },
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
  "pr-sshelsewhere": { repository: "sshgh", account: "ghe" },
  "pr-sshevil": { repository: "sshevil", account: "gh" },
  "pr-sshevil22": { repository: "sshevil22", account: "gh" },
  "pr-scpelsewhere": { repository: "scpgh", account: "ghe" },
} as const satisfies Record<string, PageBlock>
type Page = keyof typeof PAGE

interface World {
  readonly status: ReadonlyArray<StatusEntry>
  readonly files?: Readonly<Record<string, string>>
  readonly counts?: GitClientShape["diffCounts"]
  readonly ahead: (ref: string) => ReturnType<GitClientShape["countCommitsNotIn"]>
  readonly unreadable?: GitError
  readonly branches?: ReadonlySet<string>
  readonly branchUnreadable?: GitError
  readonly originUnread?: GitError | SpawnError
  readonly folderThere?: boolean
}

const checkout = defineTask({
  name: "Checkout",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ url: Schema.String }),
  children: { kind: "none" },
  references: {},
  effects: ["network"],
  outputs: () => ({}),
  paths: (p) => ({
    target: { root: "working", path: p.url.split("/").at(-1) ?? "repo" },
  }),
  repository: { path: "target" },
  outsideState: true,
  run: () => Stream.make({ _tag: "CheckedOut" as const, branch: "trunk" }),
  instruction: () => [],
})

interface Lookups {
  readonly person: EngineClient
  readonly agent: EngineClient
  readonly session: SessionId
  readonly calls: Array<Call>
  readonly asked: Array<string>
  readonly changed: Array<string>
  readonly counted: Array<string>
  readonly signIn: (account: Account, block: Page) => Effect.Effect<void, unknown>
  readonly ask: (block: Page, request: unknown) => Effect.Effect<unknown, unknown>
  readonly wire: (reply: unknown) => string
}

const runbook = (): string =>
  [
    ...(Object.keys(ACCOUNTS) as Array<Account>).map((id) => `<ForgeLogin id="${id}" />`),
    `<Run id="script" args={["GITHUB_TOKEN=fake-script-token-5c"]} />`,
    ...Object.keys(REMOTES).map(
      (name) =>
        `<${name === "trunk" ? "Checkout" : "Clone"} id="${name}" url="https://github.com/acme/${name}" />`,
    ),
    ...(Object.entries(PAGE) as Array<[Page, PageBlock]>).map(
      ([id, { tag = "GitPullRequest", repository, account, envFrom }]) =>
        `<${tag} id="${id}" title="Open" repository="${repository}"${
          account === undefined ? "" : ` gitAuthId="${account}"`
        }${envFrom === undefined ? "" : ` envFrom={["${envFrom}"]}`} />`,
    ),
  ].join("\n\n")

const withLookups = <A>(
  forges: Forges,
  use: (lookups: Lookups) => Effect.Effect<A, unknown>,
  options: {
    readonly appTrust?: SystemTrustShape
    readonly world?: World
    readonly workingFolders?: string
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
    hasRef: () => Effect.succeed(true),
    countCommitsNotIn: (_folder, ref) =>
      world === undefined
        ? nothing("to count commits")
        : Effect.suspend(() => {
            counted.push(ref)
            return world.ahead(ref)
          }),
    ...(world?.branches === undefined
      ? {}
      : {
          hasLocalBranch: (_folder: string, branch: string) =>
            world.branchUnreadable !== undefined
              ? Effect.fail(world.branchUnreadable)
              : Effect.succeed(world.branches?.has(branch) === true),
        }),
    getRemoteUrl: (folder) =>
      Effect.suspend(() => {
        if (world?.originUnread !== undefined) return Effect.fail(world.originUnread)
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
  const inRepository = /^.*\/(?:infra|trunk)\//
  const heldAt = (at: string) => world?.files?.[at.replace(inRepository, "")]
  const files = {
    ...base,
    stat: (at: string) => {
      if (world?.folderThere !== undefined && at.endsWith("/infra"))
        return world.folderThere
          ? Effect.succeed({
              size: 0,
              isFile: false,
              isDirectory: true,
              mtime: new Date(0),
              mode: Option.none(),
              identity: Option.none(),
            })
          : Effect.fail(new FileNotFoundError({ path: at }))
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
      Run: runWritingEnv,
      GitPullRequest: gitPullRequest,
      GitHubPullRequest: gitHubPullRequest,
    },
    appVersion: "0.31.0",
    workingFolders: options.workingFolders ?? "/work",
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
        for (const name of ["script", ...Object.keys(REMOTES).filter((each) => each !== "late")]) {
          yield* person.RunBlock({ session, block: blockId(name) })
          yield* person.WaitForBlock({ session, block: blockId(name), timeoutMillis: 10_000 })
        }
        const script = yield* person.GetBlock({ session, block: blockId("script") })
        expect(asTask(script).status).toEqual({ _tag: "Done", outcome: "success" })
        const signIn = (account: Account, block: Page) =>
          Effect.gen(function* () {
            yield* person.ActOnCredential({
              session,
              block: blockId(account),
              action: { _tag: "SignIn", method: "token", fields: { token: Redacted.make("x") } },
            })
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
            person
              .Lookup({
                session,
                block: blockId(block),
                request: request as never,
              })
              .pipe(
                Effect.tap((reply) => Effect.sync(() => holdsNoToken(JSON.stringify(reply)))),
                Effect.tapError((failure) =>
                  Effect.sync(() =>
                    holdsNoToken(failure instanceof LookupFailed ? failure.message : ""),
                  ),
                ),
              ),
          wire: (reply) => JSON.stringify(reply),
        })
      }),
    ).pipe(Effect.provide(layer)),
  )
}

const LABELS = { _tag: "Labels" } as const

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

  it("takes in a reply no names out of order, twice in another case or unreadable, and takes what it lists of the same names", async () => {
    const decodes = (reply: unknown) =>
      Result.isSuccess(Schema.decodeUnknownResult(LabelsReply)(reply))
    for (const names of [
      ["b", "a"],
      ["Bug", "bug"],
      ["   "],
      ["bell\u0007"],
      ["x".repeat(MAX_LABEL_CHARS + 1)],
    ]) {
      const shown = JSON.stringify(names)
      expect(decodes({ _tag: "Labels", names, truncated: false }), shown).toBe(false)
      await withLookups(labelled(names), ({ ask, signIn }) =>
        Effect.gen(function* () {
          yield* signIn("gh", "pr-gh")
          expect(decodes(yield* ask("pr-gh", LABELS)), shown).toBe(true)
        }),
      )
    }
  })

  it("takes in a reply what it lists of names whose case folds oddly or whose order differs from their lowercase one", async () => {
    const names = [
      ..."a_ a B Z z \u0130 i\u0307 i I \u0131 \u00df \u1e9e SS ss \u03a3 \u03c3 \u03c2 K \u212a \u00e9 e\u0301 \u00c9 \ufb01 __proto__ 10 9".split(
        " ",
      ),
      "\u{1f41b} bug",
      "\u{1f41b} Bug",
      "bug ",
      "bug",
      "\u0130".repeat(MAX_LABEL_CHARS),
      ...Array.from({ length: MAX_LABELS }, (_, i) => `${i % 2 === 0 ? "Area" : "area"}: ${i}`),
    ]
    await withLookups(labelled(names), ({ ask, signIn }) =>
      Effect.gen(function* () {
        yield* signIn("gh", "pr-gh")
        const reply = Schema.decodeUnknownSync(LabelsReply)(yield* ask("pr-gh", LABELS))
        expect(reply._tag === "Labels" && [reply.names.length, reply.truncated]).toEqual([
          MAX_LABELS,
          true,
        ])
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

  it("names git's command where it can't read the origin, not that there is none, and none of git's words, which may hold a token", async () => {
    for (const token of [ACCOUNTS.gh.token, HELD]) {
      const originUnread = new GitError({
        command: "git remote get-url origin",
        stderr: `fatal: bad config, https://${token}@github.com/acme/infra`,
        exitCode: 128,
      })
      await withLookups(
        never,
        ({ ask, calls, signIn }) =>
          Effect.gen(function* () {
            yield* signIn("gh", "pr-gh")
            for (const request of [LABELS, { _tag: "State", number: 7, branch: "add-vpc" }]) {
              const failed = yield* Effect.flip(ask("pr-gh", request))
              expect(failed).toEqual(
                new LookupFailed({ message: "git remote get-url origin failed." }),
              )
            }
            expect(calls).toEqual([])
          }),
        { world: { status: [], ahead: () => Effect.succeed(0), originUnread } },
      )
    }
  })

  it("says to update Git where the git it finds is too old", async () => {
    const needs =
      "Runbooks needs Git 2.31.0 or later, and found Git 2.20.0. Update Git and try again."
    await withLookups(
      never,
      ({ ask, signIn }) =>
        Effect.gen(function* () {
          yield* signIn("gh", "pr-gh")
          for (const request of [LABELS, { _tag: "State", number: 7, branch: "add-vpc" }]) {
            const failed = yield* Effect.flip(ask("pr-gh", request))
            expect(failed).toEqual(new LookupFailed({ message: needs }))
          }
        }),
      {
        world: {
          status: [],
          ahead: () => Effect.succeed(0),
          originUnread: new GitError({ command: "git --version", stderr: needs, exitCode: 1 }),
        },
      },
    )
  })

  it("says why git couldn't start by how the start failed, whatever is in the folder's place by then", async () => {
    const reasons: ReadonlyArray<readonly [StartFailure, boolean, string]> = [
      [
        { why: "folderMissing", folder: "/work/s/infra", fileInItsPlace: false },
        true,
        "The repository's folder is gone. Clone the repository again, then try again. The folder was /work/s/infra.",
      ],
      [
        { why: "programMissing" },
        false,
        "Runbooks could not start git. Install Git and try again.",
      ],
    ]
    for (const [failure, folderThere, message] of reasons) {
      const originUnread = new SpawnError({
        command: "git",
        cause: new Error("spawn git ENOENT"),
        failure,
      })
      await withLookups(
        never,
        ({ ask, signIn }) =>
          Effect.gen(function* () {
            yield* signIn("gh", "pr-gh")
            for (const request of [LABELS, { _tag: "State", number: 7, branch: "add-vpc" }]) {
              const failed = yield* Effect.flip(ask("pr-gh", request))
              expect(failed).toEqual(new LookupFailed({ message }))
            }
          }),
        { world: { status: [], ahead: () => Effect.succeed(0), originUnread, folderThere } },
      )
    }
  })

  it("keeps what to do about a folder that is gone where its path is long enough to be cut", async () => {
    const originUnread = new SpawnError({
      command: "git",
      cause: new Error("spawn git ENOENT"),
      failure: {
        why: "folderMissing",
        folder: `/${"deep/".repeat(60)}work/s/infra`,
        fileInItsPlace: false,
      },
    })
    await withLookups(
      never,
      ({ ask, signIn }) =>
        Effect.gen(function* () {
          yield* signIn("gh", "pr-gh")
          const failed = yield* Effect.flip(ask("pr-gh", LABELS))
          const message = failed instanceof LookupFailed ? failed.message : ""
          expect(message).toStartWith(
            "The repository's folder is gone. Clone the repository again, then try again. The folder was /deep/",
          )
          expect(message).toEndWith("…")
        }),
      { world: { status: [], ahead: () => Effect.succeed(0), originUnread } },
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
      retryAfterMillis: RetryAfterMillis.make(120_000),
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

  const QUOTING = [
    ["a 401", { status: 401 }],
    ["a rate limit", { status: 429, rateLimited: true }],
    ["a 403 with retry-after", { status: 403, retryAfterMillis: RetryAfterMillis.make(60_000) }],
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
          yield* signIn("gh", "pr-late")
          expect(yield* ask("pr-late", CHANGES)).toEqual({ _tag: "NoRepository" })
          expect(changed).toEqual([])
        }),
      { world: empty() },
    )
  })

  it("fails with git's command and words, and no password, where git can't count the commits ahead", async () => {
    const world = empty({
      ahead: () =>
        Effect.fail(
          new GitError({
            command: "git rev-list",
            stderr: "fatal: unable to read https://bot:hunter2pw@github.com/acme/infra",
            exitCode: 128,
          }),
        ),
    })
    await withLookups(
      {},
      ({ ask }) =>
        Effect.gen(function* () {
          const failed = yield* Effect.flip(ask("pr-bare", { ...CHANGES, base: "main" }))
          expect(failed).toBeInstanceOf(LookupFailed)
          const message = failed instanceof LookupFailed ? failed.message : ""
          expect(message).toContain("git rev-list failed: fatal: unable to read https://")
          expect(message).not.toContain("hunter2pw")
        }),
      { world },
    )
  })

  it("fails with git's words, with no control character in them, when git can't list the changes", async () => {
    const unreadable = new GitError({
      command: "git status",
      stderr: "\u001b[31mfatal: not a git repository: sub/../.git/modules/sub\u001b[0m",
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
            "fatal: not a git repository: sub/../.git/modules/sub",
          )
          expect(failed instanceof LookupFailed && failed.message).not.toContain("\u001b")
        }),
      { world: empty({ unreadable }) },
    )
  })

  it("shows no token of the block's git credential in git's words when git can't list the changes", async () => {
    const unreadable = new GitError({
      command: "git status",
      stderr: `fatal: refused ${ACCOUNTS.gh.token}`,
      exitCode: 128,
    })
    await withLookups(
      {},
      ({ ask, signIn }) =>
        Effect.gen(function* () {
          yield* signIn("gh", "pr-gh")
          const failed = yield* Effect.flip(ask("pr-gh", CHANGES))
          expect(failed instanceof LookupFailed && failed.message).toContain("fatal: refused")
          holdsNoToken(failed instanceof LookupFailed ? failed.message : "")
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

describe("GitPullRequest's lookup, for the state of a request it opened", () => {
  const STATE = { _tag: "State", number: 7, branch: "add-vpc" } as const
  const world = (over: Partial<World> = {}): World => ({
    status: [],
    ahead: () => Effect.succeed(0),
    branches: new Set(["main", "add-vpc"]),
    ...over,
  })
  const answering = (state: "open" | "merged" | "closed"): Forges => ({
    github: { pullRequestState: () => Effect.succeed(state) },
    gitlab: { pullRequestState: () => Effect.succeed(state) },
  })
  const messageOf = (failure: unknown): string =>
    failure instanceof LookupFailed ? failure.message : ""

  it("says whether it is open, merged or closed, and whether its branch is in the repository, as the account its credential is signed in as", async () => {
    for (const state of ["open", "merged", "closed"] as const)
      await withLookups(
        answering(state),
        ({ ask, calls, signIn }) =>
          Effect.gen(function* () {
            yield* signIn("gh", "pr-gh")
            expect(yield* ask("pr-gh", STATE)).toEqual({ _tag: "State", state, branchLocal: true })
            expect(
              calls.map(({ call, token, host, args }) => [call, token, host, ...args]),
            ).toEqual([
              [
                "pullRequestState",
                ACCOUNTS.gh.token,
                "github.com",
                { owner: "acme", repo: "infra", number: 7 },
              ],
            ])
          }),
        { world: world() },
      )
  })

  it("reads a merge request on GitLab, a nested group's too", async () => {
    await withLookups(
      answering("merged"),
      ({ ask, calls, signIn }) =>
        Effect.gen(function* () {
          yield* signIn("gl", "pr-gl")
          expect(yield* ask("pr-gl", STATE)).toEqual({
            _tag: "State",
            state: "merged",
            branchLocal: true,
          })
          expect(calls.map(({ call, token, host, args }) => [call, token, host, ...args])).toEqual([
            [
              "pullRequestState",
              ACCOUNTS.gl.token,
              "gitlab.com",
              { owner: "acme/platform", repo: "lab", number: 7 },
            ],
          ])
        }),
      { world: world() },
    )
  })

  it("says the branch is not in the repository when it isn't, whatever the request's state", async () => {
    await withLookups(
      answering("open"),
      ({ ask, signIn }) =>
        Effect.gen(function* () {
          yield* signIn("gh", "pr-gh")
          expect(yield* ask("pr-gh", { ...STATE, branch: "gone" })).toEqual({
            _tag: "State",
            state: "open",
            branchLocal: false,
          })
        }),
      { world: world() },
    )
  })

  it("gives no state, and still says whether the branch is there, when the forge can't be read, with no token in what it says", async () => {
    for (const status of [401, 403, 404, 500])
      await withLookups(
        {
          github: {
            pullRequestState: () =>
              Effect.fail(new GitHubApiError({ status, message: `no for ${ACCOUNTS.gh.token}` })),
          },
        },
        ({ ask, signIn }) =>
          Effect.gen(function* () {
            yield* signIn("gh", "pr-gh")
            expect(yield* ask("pr-gh", STATE), String(status)).toEqual({
              _tag: "State",
              branchLocal: true,
            })
          }),
        { world: world() },
      )
  })

  it("fails with words that say why when it can't tell where the request is", async () => {
    await withLookups(
      answering("merged"),
      ({ ask, calls, signIn }) =>
        Effect.gen(function* () {
          const bare = messageOf(yield* Effect.flip(ask("pr-bare", STATE)))
          expect(bare).toContain("gitAuthId")
          yield* signIn("ghe", "pr-elsewhere")
          const elsewhere = messageOf(yield* Effect.flip(ask("pr-elsewhere", STATE)))
          expect(elsewhere).toContain("git.acme.dev")
          expect(elsewhere).toContain("github.com")
          expect(calls).toEqual([])
        }),
      { world: world() },
    )
  })

  it("fails when git can't say whether the branch is there", async () => {
    await withLookups(
      answering("open"),
      ({ ask, signIn }) =>
        Effect.gen(function* () {
          yield* signIn("gh", "pr-gh")
          const failed = yield* Effect.flip(ask("pr-gh", STATE))
          expect(failed).toBeInstanceOf(LookupFailed)
          expect(messageOf(failed)).toBe("git rev-parse failed.")
        }),
      {
        world: world({
          branchUnreadable: new GitError({
            command: "git rev-parse",
            stderr: "fatal: no",
            exitCode: 128,
          }),
        }),
      },
    )
  })

  it("gives none of git's words about the branch, which may hold a token", async () => {
    for (const token of [ACCOUNTS.gh.token, HELD])
      await withLookups(
        answering("open"),
        ({ ask, signIn }) =>
          Effect.gen(function* () {
            yield* signIn("gh", "pr-gh")
            const failed = yield* Effect.flip(ask("pr-gh", STATE))
            expect(failed).toEqual(new LookupFailed({ message: "git rev-parse failed." }))
          }),
        {
          world: world({
            branchUnreadable: new GitError({
              command: "git rev-parse",
              stderr: `fatal: no ${token}`,
              exitCode: 128,
            }),
          }),
        },
      )
  })

  it("refuses a request with no number a request has, or a branch of over 255 characters, asking nothing, and an agent too", async () => {
    await withLookups(
      answering("merged"),
      (lookups) =>
        Effect.gen(function* () {
          yield* lookups.signIn("gh", "pr-gh")
          for (const request of [
            { ...STATE, number: 0 },
            { ...STATE, number: -3 },
            { ...STATE, number: 1.5 },
            { ...STATE, number: "7" },
            { _tag: "State", branch: "add-vpc" },
            { _tag: "State", number: 7 },
            { ...STATE, branch: "a".repeat(256) },
          ]) {
            const refused = yield* Effect.flip(lookups.ask("pr-gh", request))
            expect(refused, JSON.stringify(request)).toMatchObject({
              _tag: "LookupRefused",
              reason: "badRequest",
            })
          }
          const agent = yield* Effect.flip(
            lookups.agent.Lookup({
              session: lookups.session,
              block: blockId("pr-gh"),
              request: STATE,
            }),
          )
          expect(agent).toEqual(
            new Forbidden({ command: "Lookup", origin: "agent", reason: "personOnly" }),
          )
          expect(lookups.calls).toEqual([])
        }),
      { world: world() },
    )
  })
})

describe("GitPullRequest's lookups, in a folder git finds no repository in", () => {
  const answered = (command: string) =>
    new GitError({
      command,
      stderr: "fatal: not a git repository",
      exitCode: 128,
      noRepository: true,
    })
  const workingFolders = `/work/${"a".repeat(200)}`
  const state = { _tag: "State", number: 7, branch: "add-vpc" }

  it.each<[string, unknown, Partial<World>]>([
    ["Labels", LABELS, { originUnread: answered("git remote get-url origin") }],
    ["State, reading origin", state, { originUnread: answered("git remote get-url origin") }],
    [
      "State, reading the branch",
      state,
      { branches: new Set(), branchUnreadable: answered("git rev-parse") },
    ],
    ["Changes", CHANGES, { unreadable: answered("git status") }],
  ])(
    "fails with what to do, whole, for a path longer than 200 characters: %s",
    async (_, request, unread) => {
      await withLookups(
        { github: { pullRequestState: () => Effect.succeed("open") } },
        ({ ask, session, signIn }) =>
          Effect.gen(function* () {
            yield* signIn("gh", "pr-gh")
            const failed = yield* Effect.flip(ask("pr-gh", request))
            expect(failed).toBeInstanceOf(LookupFailed)
            expect(failed instanceof LookupFailed && failed.message).toBe(
              `${workingFolders}/${session}/infra is not a git repository any more: git finds no repository there. Clone it again, or select another checkout, then try again.`,
            )
          }),
        { workingFolders, world: { status: [], ahead: () => Effect.succeed(0), ...unread } },
      )
    },
  )
})
