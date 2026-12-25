import { describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect, Fiber, Layer, Option, Redacted, Schema, type Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { type CallExpression, type Node, parseSync, Visitor } from "oxc-parser"
import { BlockId } from "@runbooks/blocks-core/contract"
import type { FieldValue } from "@runbooks/blocks-core/form"
import { gitCredentialProvider } from "@runbooks/core/domain/gitAuth/live"
import { oauthClientIdSetting } from "@runbooks/core/domain/gitAuth/request"
import { type GitHubApiError, type GitLabApiError, OpenRequestExists } from "@runbooks/core/errors"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import type { ForgeClientShape } from "@runbooks/core/services/ForgeClient"
import {
  GitClient,
  type GitClientShape,
  type GitEnvironment,
} from "@runbooks/core/services/GitClient"
import { GitHubClient, type GitHubClientShape } from "@runbooks/core/services/GitHubClient"
import { GitLabClient, type GitLabClientShape } from "@runbooks/core/services/GitLabClient"
import { makeTestEnvironment } from "@runbooks/core/test-utils/TestEnvironment"
import { TEST_GIT_PATH, testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { gitClientOver, makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import {
  makeRecordingSpawner,
  makeTestSpawner,
  type RecordedSpawn,
} from "@runbooks/core/test-utils/TestSpawner"
import { browseLookup } from "./git-clone/lookup.ts"
import { runGitClone } from "./git-clone/run.ts"
import { pullRequestLookup } from "./git-pull-request/lookup.ts"
import { runPullRequest } from "./git-pull-request/run.ts"

const REPO = path.resolve(import.meta.dirname, "..")

/** Where each call takes its host. A forge call missing here doesn't compile. */
const HOST_AT = {
  validateToken: 1,
  startOAuthDeviceFlow: 2,
  pollOAuthToken: 2,
  listOrgs: 1,
  listNamespaces: 1,
  listRepos: 3,
  listProjects: 3,
  getRepo: 3,
  listRefs: 4,
  listLabels: 3,
  createPullRequest: 2,
  findOpenPullRequest: 2,
  pullRequestState: 2,
} as const satisfies Record<keyof GitHubClientShape | keyof GitLabClientShape, number>

type NamesOf<T> = T extends object ? (string extends keyof T ? never : keyof T) : never
type GitCallWithToken = {
  [Name in keyof GitClientShape]: Extract<
    NamesOf<Parameters<GitClientShape[Name]>[number]>,
    "token" | "auth"
  > extends never
    ? never
    : Name
}[keyof GitClientShape]

/** How the code gives git a token. A git call that takes one and is missing here doesn't compile. */
const GIVEN_TO_GIT = {
  cloneSimple: "cloneSimple",
  listRemoteRefs: "listRemoteRefs",
  environment: "auth",
  push: "auth",
} as const satisfies Record<GitCallWithToken, string>

type Call = keyof typeof HOST_AT | (typeof GIVEN_TO_GIT)[GitCallWithToken]

/** A runbook opened from a URL: packages/app-main/src/remoteRunbook.test.ts holds these two. */
const OPENING_A_URL = [
  "packages/app-main/src/remoteRunbook.ts cloneSimple",
  "packages/core/src/remote-source.ts listRemoteRefs",
]

const TEST_CODE = /\.test\.tsx?$|\/(?:test-utils|integration)\//
const NAMES: ReadonlySet<string> = new Set([
  ...Object.keys(HOST_AT),
  ...Object.values(GIVEN_TO_GIT).filter((call) => call !== "auth"),
])

interface Site {
  readonly file: string
  readonly call: string
  readonly lines: readonly [first: number, last: number]
}

const nameOf = (key: Node) =>
  key.type === "Identifier" ? key.name : key.type === "Literal" ? String(key.value) : ""

const sitesIn = (file: string): ReadonlyArray<Site> => {
  const text = readFileSync(path.join(REPO, file), "utf8")
  const lineAt = (offset: number) => text.slice(0, offset).split("\n").length
  const site = (call: string, { start, end }: Node): Site => ({
    file,
    call,
    lines: [lineAt(start), lineAt(end)],
  })
  const found: Array<Site> = []
  const given: Array<Node> = []
  const calls: Array<CallExpression> = []
  new Visitor({
    CallExpression: (node) => void calls.push(node),
    MemberExpression: (node) => {
      const name = nameOf(node.property)
      if (NAMES.has(name)) found.push(site(name, node))
    },
    ObjectPattern: (node) => {
      for (const property of node.properties)
        if (property.type === "Property" && NAMES.has(nameOf(property.key)))
          found.push(site(nameOf(property.key), property))
    },
    ObjectExpression: (node) => {
      for (const property of node.properties) {
        if (property.type !== "Property" || nameOf(property.key) !== "auth") continue
        const { value } = property
        const spoken =
          value.type !== "ObjectExpression" ||
          value.properties.some(
            (each) => each.type === "SpreadElement" || nameOf(each.key) === "url",
          )
        if (spoken) given.push(property)
      }
    },
  }).visit(parseSync(file, text).program)
  const callAround = ({ start, end }: Node) =>
    calls
      .filter((each) => each.start <= start && end <= each.end)
      .reduce<CallExpression | undefined>(
        (inner, each) => (inner === undefined || each.start > inner.start ? each : inner),
        undefined,
      )
  return [...found, ...given.map((auth) => site("auth", callAround(auth)?.callee ?? auth))]
}

const TOKEN = "fake-token-for-one-host"
const REPOSITORY = "/work/s/infra"
const blockId = Schema.decodeSync(BlockId)

interface Login {
  readonly provider: "github" | "gitlab"
  readonly host: string
}

interface Place {
  readonly file: string
  readonly line: number
}

interface Sent {
  readonly call: Call
  readonly to: string
  readonly from: ReadonlyArray<Place>
}

const hostOf = (host: string) => host.replace(/^https:\/\//, "")

const callerOf = ({ stack = "" }: Error): Place => {
  const [, file = "", line = ""] = /^.*\n.*\n.*?(\/[^()]*):(\d+):\d+\)?$/m.exec(stack) ?? []
  return { file: path.relative(REPO, file), line: Number(line) }
}

type Answer = (...args: ReadonlyArray<unknown>) => unknown

// A call in tail position leaves no frame of its caller. Reading the method leaves one, but bun may give it the line of a const it inlined.
const noting = <Client extends object>(
  answers: Client,
  note: (call: string, args: ReadonlyArray<unknown>, from: ReadonlyArray<Place>) => void,
): Client =>
  new Proxy(answers, {
    get: (client, call, receiver) => {
      const answer: unknown = Reflect.get(client, call, receiver)
      if (typeof answer !== "function" || typeof call !== "string") return answer
      const read = callerOf(new Error())
      return (...args: ReadonlyArray<unknown>) => {
        note(call, args, [read, callerOf(new Error())])
        return (answer as Answer)(...args)
      }
    },
  })

const forge = <E>(refusal: string): ForgeClientShape<E> => ({
  validateToken: () => Effect.succeed({ user: { login: "ada" } }),
  listLabels: () => Effect.succeed({ names: ["bug"], truncated: false }),
  listRefs: () => Effect.succeed([{ ref: "main", type: "branch" }]),
  createPullRequest: () => Effect.fail(new OpenRequestExists({ refusal })),
  findOpenPullRequest: (_token, { headBranch }) =>
    Effect.succeedSome({ url: "https://example.com/7", number: 7, branch: headBranch }),
  pullRequestState: () => Effect.succeed("open"),
})

const github: GitHubClientShape = {
  ...forge<GitHubApiError>("A pull request already exists"),
  startOAuthDeviceFlow: () =>
    Effect.succeed({
      deviceCode: "fake-device-code",
      userCode: "ABCD-1234",
      verificationUri: "https://example.com/device",
      interval: 1,
      expiresIn: 900,
    }),
  pollOAuthToken: () => Effect.succeed({ _tag: "Granted", token: Redacted.make(TOKEN) }),
  listOrgs: () => Effect.succeed([{ id: 1, login: "acme" }]),
  listRepos: () => Effect.succeed([]),
  getRepo: () =>
    Effect.succeed({
      id: 1,
      ownerId: 2,
      name: "infra",
      fullName: "acme/infra",
      private: true,
      defaultBranch: "main",
    }),
}

const gitlab: GitLabClientShape = {
  ...forge<GitLabApiError>("A merge request already exists"),
  listNamespaces: () => Effect.succeed([{ id: 1, kind: "group", fullPath: "acme" }]),
  listProjects: () => Effect.succeed({ projects: [], truncated: false }),
}

const notingForge = <Client extends object>(sent: Array<Sent>, answers: Client): Client =>
  noting(answers, (called, args, from) => {
    const call = called as keyof typeof HOST_AT
    const host = args[HOST_AT[call]]
    sent.push({ call, to: typeof host === "string" ? hostOf(host) : "nowhere", from })
  })

const notingGit = (sent: Array<Sent>, answers: GitClientShape): GitClientShape =>
  noting(answers, (_call, args, from) => {
    const { auth } = (args.at(-1) ?? {}) as { auth?: { url: string; token?: string } }
    if (auth?.token !== undefined) sent.push({ call: "auth", to: new URL(auth.url).host, from })
  })

interface Started {
  readonly args: ReadonlyArray<string>
  readonly env: Readonly<Record<string, string | undefined>>
  readonly stdin?: string | undefined
}

const answered = (args: string, url: string, empty: boolean): readonly [number, ...string[]] => {
  if (args.includes("rev-parse --verify")) return [empty ? 1 : 0]
  if (args.includes("rev-parse --show-toplevel")) return [0, REPOSITORY]
  if (args.includes("config --local")) return [0, "remote.origin.url", `${url}\0`]
  if (args.includes("config --list")) return [0, "local\0remote.origin.url", `${url}\0`]
  if (args.includes("remote get-url")) return [0, url]
  if (args.includes("branch --show-current")) return [0, "main"]
  return [0]
}

const linesOf = (lines: ReadonlyArray<string>) =>
  lines.map((line) => ({ line, source: "stdout" as const }))

const gitAt = (url: string, empty: boolean, started: Array<Started>) => {
  const environment = {} as GitEnvironment
  const fake = makeTestGitClient({
    environmentIn: () => Effect.succeed(environment),
    start: (args, env) => {
      started.push({ args, env })
      const [exitCode, ...lines] = answered(args.join(" "), url, empty)
      return Effect.succeed({
        output: Stream.fromIterable(linesOf(lines)),
        exitCode: Effect.succeed(exitCode),
        overMemoryLimit: Effect.succeed(false),
        kill: Effect.void,
      })
    },
    commit: () => Effect.void,
    getRemoteUrl: () => Effect.succeed(url),
    getCurrentBranch: () => Effect.succeed("main"),
    hasLocalBranch: () => Effect.succeed(false),
    status: () => Effect.succeed([{ path: "vpc.tf", status: "A" }]),
    stageAll: () => Effect.void,
    createBranch: () => Effect.void,
  })
  return { fake, ...realGit(url, empty, started) }
}

/** The app's own client, over a git that only notes what it was started with. */
const realGit = (url: string, empty: boolean, started: Array<Started>) => {
  const spawner = makeRecordingSpawner(
    (_command, args) => {
      const [exitCode, ...lines] = answered(args.join(" "), url, empty)
      return { exitCode, lines: linesOf(lines) }
    },
    { answersGitVersion: true },
  )
  const layer = gitClientOver(spawner.layer, {
    files: Layer.succeed(FileSystem, testFileSystem({}, ["/work/s", REPOSITORY])),
  })
  const given = () => givenTo([...started, ...spawner.calls.map(asStarted)])
  return { layer, given, calls: spawner.calls }
}

const asStarted = ({ args, env = {}, stdin }: RecordedSpawn): Started => ({ args, env, stdin })

const PROBED = ["git.acme.dev", "gitlab.corp.example", "git_lab.corp.example", "other.example"]
const WRITTEN = "git's command line or settings"

const BASIC = ["x-access-token", "oauth2"].map((user) =>
  Buffer.from(`${user}:${TOKEN}`).toString("base64"),
)

/** git's own answer, with the settings git was started with, to which host it has the token for. */
const answersFor = (env: Started["env"], host: string) => {
  const count = Number(env.GIT_CONFIG_COUNT ?? 0)
  const settings = Array.from({ length: count }, (_, at) => [
    "-c",
    `${env[`GIT_CONFIG_KEY_${at}`]}=${env[`GIT_CONFIG_VALUE_${at}`]}`,
  ]).flat()
  return spawnSync("git", [...settings, "credential", "fill"], {
    cwd: tmpdir(),
    env: {
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: env.GIT_ASKPASS,
      RUNBOOKS_GIT_USERNAME: env.RUNBOOKS_GIT_USERNAME,
      RUNBOOKS_GIT_TOKEN: env.RUNBOOKS_GIT_TOKEN,
      RUNBOOKS_GIT_ORIGIN: env.RUNBOOKS_GIT_ORIGIN,
    },
    input: `protocol=https\nhost=${host}\n\n`,
    encoding: "utf8",
  }).stdout.includes(`password=${TOKEN}\n`)
}

const answers = new Map<string, ReadonlyArray<string>>()

const hostsGiven = ({ args, env, stdin }: Started): ReadonlyArray<string> => {
  const { RUNBOOKS_GIT_TOKEN: held, ...rest } = env
  const written = [...args, ...Object.values(rest), stdin].some((text) =>
    [TOKEN, ...BASIC].some((secret) => text?.includes(secret) === true),
  )
  if (written) return [WRITTEN]
  if (held === undefined) return []
  const key = JSON.stringify(env)
  const known =
    answers.get(key) ??
    [...PROBED, ...Object.values(DEFAULT_HOST)].filter((host) => answersFor(env, host))
  answers.set(key, known)
  return known
}

const givenTo = (started: ReadonlyArray<Started>) =>
  [...new Set(started.flatMap(hostsGiven))].sort()

const named = ({ provider, host }: Login) => ({
  block: blockId("login"),
  provider,
  host,
  token: Redacted.make(TOKEN),
})

const repositoryAt = (url: string) => ({
  block: blockId("infra"),
  path: REPOSITORY,
  branch: Option.some("main"),
  remoteUrl: Option.some(url),
})

const inputOf = (login: Login, url: string, values: Readonly<Record<string, FieldValue>>) => ({
  env: { PATH: Redacted.make(TEST_GIT_PATH) },
  cwd: "/work/s",
  roots: { runbook: "/rb", working: "/work/s", generated: "/work/s/generated" },
  paths: { clone: REPOSITORY },
  repository: repositoryAt(url),
  gitCredential: named(login),
  values: new Map(Object.entries(values).map(([name, value]) => [name, Redacted.make(value)])),
  outputs: new Map(),
  sensitive: { values: new Set<string>(), outputs: new Map() },
  files: new Map(),
  fileBytes: new Map(),
  envSources: new Map(),
})

const looked = (login: Login, url: string) => ({
  gitCredential: Option.some(named(login)),
  repository: Option.some(repositoryAt(url)),
})

interface Way {
  readonly does: string
  readonly sends: Readonly<Record<Login["provider"], ReadonlyArray<Call>>>
  readonly emptyClone?: true
  readonly picksNoRepository?: true
  readonly run: (login: Login, url: string) => Effect.Effect<unknown, unknown, Services>
}
type Services =
  | GitClient
  | GitHubClient
  | GitLabClient
  | Layer.Success<ReturnType<typeof makeTestEnvironment>>
  | Layer.Success<ReturnType<typeof makeTestSpawner>>
  | FileSystem
  | Scope.Scope

const WAYS: ReadonlyArray<Way> = [
  {
    does: "browsing its repositories",
    sends: {
      github: ["listOrgs", "listRepos", "listRefs"],
      gitlab: ["listNamespaces", "listProjects", "listRefs"],
    },
    picksNoRepository: true,
    run: (login, url) => {
      const owner = {
        id: 1,
        kind: login.provider === "github" ? ("organization" as const) : ("group" as const),
        path: "acme",
      }
      return Effect.forEach(
        [
          { _tag: "Owners" },
          { _tag: "Repositories", owner },
          { _tag: "Refs", path: "acme/infra" },
        ] as const,
        (request) => browseLookup.answer({}, looked(login, url), request),
      )
    },
  },
  {
    does: "a clone",
    sends: { github: ["auth", "getRepo"], gitlab: ["auth"] },
    run: (login, url) =>
      Stream.runDrain(
        runGitClone({ ...inputOf(login, url, { gitUrl: url }), answer: Option.none() }),
      ),
  },
  {
    does: "the first push to an empty clone",
    sends: { github: ["auth", "getRepo"], gitlab: ["auth"] },
    emptyClone: true,
    run: (login, url) =>
      Stream.runDrain(
        runGitClone({ ...inputOf(login, url, { gitUrl: url }), answer: Option.some("seed") }),
      ),
  },
  {
    does: "a request's labels and state",
    sends: {
      github: ["listLabels", "pullRequestState"],
      gitlab: ["listLabels", "pullRequestState"],
    },
    run: (login, url) =>
      Effect.forEach(
        [{ _tag: "Labels" }, { _tag: "State", number: 7, branch: "add-vpc" }] as const,
        (request) =>
          pullRequestLookup.answer({ title: "Open" } as never, looked(login, url), request),
      ),
  },
  {
    does: "opening a request that is open already",
    sends: {
      github: ["validateToken", "auth", "createPullRequest", "findOpenPullRequest"],
      gitlab: ["validateToken", "auth", "createPullRequest", "findOpenPullRequest"],
    },
    run: (login, url) =>
      Stream.runDrain(
        runPullRequest({ title: "Open" } as never, {
          ...inputOf(login, url, { PRTitle: "Add the VPC", branchName: "add-vpc" }),
          answer: Option.none(),
        }),
      ),
  },
  {
    does: "its sign-in",
    sends: {
      github: ["startOAuthDeviceFlow", "pollOAuthToken", "validateToken"],
      gitlab: ["validateToken"],
    },
    picksNoRepository: true,
    run: ({ provider, host }) =>
      Effect.gen(function* () {
        const login = yield* (yield* gitCredentialProvider)({
          stateDir: "/state/login",
          environment: new Map(),
          caBundleFile: Option.none(),
          proxy: Option.none(),
          settings: { [oauthClientIdSetting(host)]: "fake-client" },
        })
        const pins = { provider, host: provider === "github" ? host : `https://${host}` }
        const [method, fields] =
          provider === "github" ? ["oauth", {}] : ["pat", { token: Redacted.make(TOKEN) }]
        const signing = yield* Effect.forkChild(
          Stream.runDrain(login.signIn(method, fields, { pins, requirements: [] })),
          { startImmediately: true },
        )
        yield* TestClock.adjust("1 minute")
        yield* Fiber.join(signing)
      }).pipe(Effect.provide(TestClock.layer())),
  },
]

const sentBy = (way: Way, login: Login, originHost: string) => {
  const sent: Array<Sent> = []
  const url = `https://${originHost}/acme/infra.git`
  const git = gitAt(url, way.emptyClone === true, [])
  const services = Layer.mergeAll(
    Layer.succeed(GitHubClient, notingForge(sent, github)),
    Layer.succeed(GitLabClient, notingForge(sent, gitlab)),
    Layer.effect(
      GitClient,
      Effect.gen(function* () {
        const fake = yield* GitClient
        const { environment, push } = yield* Effect.provide(GitClient, git.layer)
        return notingGit(sent, { ...fake, environment, push })
      }),
    ).pipe(Layer.provide(git.fake)),
    makeTestEnvironment({}),
    makeTestSpawner([]),
    Layer.succeed(
      FileSystem,
      testFileSystem({}, way.emptyClone === true ? ["/work/s", REPOSITORY] : ["/work/s"]),
    ),
  )
  return Effect.runPromise(
    Effect.scoped(way.run(login, url)).pipe(
      Effect.exit,
      Effect.provide(services),
      Effect.map((exit) => ({ sent, exit, given: git.given() })),
    ),
  )
}

const LOGINS: ReadonlyArray<Login> = [
  { provider: "github", host: "git.acme.dev" },
  { provider: "gitlab", host: "gitlab.corp.example" },
]
const DEFAULT_HOST = { github: "github.com", gitlab: "gitlab.com" } as const

describe("a git login's token goes only to the login's own host", () => {
  for (const way of WAYS) {
    it(`in ${way.does}`, async () => {
      for (const login of LOGINS) {
        const { sent, exit, given } = await sentBy(way, login, login.host)
        expect(exit).toMatchObject({ _tag: "Success" })
        expect(sent.map(({ call, to }) => ({ call, to }))).toEqual(
          way.sends[login.provider].map((call) => ({ call, to: login.host })),
        )
        expect(given).toEqual(way.sends[login.provider].includes("auth") ? [login.host] : [])
      }
    })

    if (way.picksNoRepository === true) continue
    it(`in ${way.does}, and nowhere when the repository is on another host`, async () => {
      const nothing = { sent: [], given: [] }
      for (const { provider, host } of LOGINS) {
        const usual = DEFAULT_HOST[provider]
        expect(await sentBy(way, { provider, host }, usual)).toMatchObject(nothing)
        expect(await sentBy(way, { provider, host: usual }, host)).toMatchObject(nothing)
      }
    })
  }

  it("in the client's own clone and ref list, as a runbook opened from a URL makes them", async () => {
    // git finds a host's helper another way when its name holds a `_`.
    for (const host of [...LOGINS.map((login) => login.host), "git_lab.corp.example"]) {
      const url = `https://${host}/acme/infra.git`
      for (const call of [
        (git: GitClientShape) => git.cloneSimple(url, "/work/s/infra", { token: TOKEN }),
        (git: GitClientShape) => git.listRemoteRefs(url, { token: TOKEN }),
      ]) {
        const git = realGit(url, false, [])
        await Effect.runPromise(
          Effect.flatMap(GitClient, call).pipe(Effect.exit, Effect.provide(git.layer)),
        )
        expect(git.given()).toEqual([host])
      }
    }
  })

  it("in every call the app makes with a token: a new one needs a way here that makes it", async () => {
    const files = ["blocks", "packages"]
      .flatMap((top) =>
        readdirSync(path.join(REPO, top), { recursive: true, encoding: "utf8" }).map((file) =>
          `${top}/${file}`.replaceAll("\\", "/"),
        ),
      )
      .filter((file) => /\.tsx?$/.test(file) && !TEST_CODE.test(file))
    const attaching = files.filter((file) =>
      readFileSync(path.join(REPO, file), "utf8").includes("withGitHttpAuth"),
    )
    expect(attaching.sort()).toEqual([
      "packages/core/src/domain/git/gitCliClient.ts",
      "packages/core/src/domain/git/url.ts",
    ])
    const sites = files.flatMap(sitesIn)
    const made = await Promise.all(
      WAYS.flatMap((way) => LOGINS.map((login) => sentBy(way, login, login.host))),
    )
    const from = made.flatMap(({ sent }) => sent)
    const isAt = (site: Site, sent: Sent) =>
      sent.call === site.call &&
      sent.from.some(
        ({ file, line }) => file === site.file && site.lines[0] <= line && line <= site.lines[1],
      )
    expect(from.filter((each) => !sites.some((site) => isAt(site, each)))).toEqual([])
    expect(
      sites
        .filter((site) => !from.some((each) => isAt(site, each)))
        .map(({ file, call }) => `${file} ${call}`)
        .sort(),
    ).toEqual(OPENING_A_URL)
  })
})
