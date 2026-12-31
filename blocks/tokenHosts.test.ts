import { describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  Effect,
  Fiber,
  Layer,
  Option,
  Record as Rec,
  Redacted,
  Schema,
  type Scope,
  Stream,
} from "effect"
import { TestClock } from "effect/testing"
import { type CallExpression, type Node, parseSync, Visitor } from "oxc-parser"
import { BlockId } from "@runbooks/blocks-core/contract"
import type { FieldValue } from "@runbooks/blocks-core/form"
import { EnvPrefix } from "@runbooks/blocks-core/given"
import type { ResolvedSource } from "@runbooks/core/credential/provider"
import { githubHosts, providerOfHost, tokenForHost } from "@runbooks/core/domain/git/hostToken"
import { gitCredentialUsername } from "@runbooks/core/domain/git/url"
import { gitCredentialProvider } from "@runbooks/core/domain/gitAuth/live"
import { oauthClientIdSetting } from "@runbooks/core/domain/gitAuth/request"
import { type GitHubApiError, type GitLabApiError, OpenRequestExists } from "@runbooks/core/errors"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import type { ForgeApiError, ForgeClientShape } from "@runbooks/core/services/ForgeClient"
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
  readonly token: unknown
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
    const to = typeof host === "string" ? hostOf(host) : "nowhere"
    sent.push({ call, to, token: args[0], from })
  })

const notingGit = (sent: Array<Sent>, answers: GitClientShape): GitClientShape =>
  noting(answers, (_call, args, from) => {
    const { auth } = (args.at(-1) ?? {}) as { auth?: { url: string; token?: string } }
    if (auth?.token !== undefined)
      sent.push({ call: "auth", to: new URL(auth.url).host, token: auth.token, from })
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
  const given = (token = TOKEN) => givenTo([...started, ...spawner.calls.map(asStarted)], token)
  return { layer, given, calls: spawner.calls }
}

const asStarted = ({ args, env = {}, stdin }: RecordedSpawn): Started => ({ args, env, stdin })

const PROBED = [
  "git.acme.dev",
  "acme.ghe.com",
  "gitlab.corp.example",
  "git_lab.corp.example",
  "other.example",
]
const WRITTEN = "git's command line or settings"

const basic = (token: string) =>
  ["x-access-token", "oauth2"].map((user) => Buffer.from(`${user}:${token}`).toString("base64"))

/** git's own answer, with the settings git was started with, to which host it has the token for. */
const answersFor = (env: Started["env"], host: string, token: string) => {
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
  }).stdout.includes(`password=${token}\n`)
}

const answers = new Map<string, ReadonlyArray<string>>()

const hostsGiven = ({ args, env, stdin }: Started, token: string): ReadonlyArray<string> => {
  const { RUNBOOKS_GIT_TOKEN: held, ...rest } = env
  const written = [...args, ...Object.values(rest), stdin].some((text) =>
    [token, ...basic(token)].some((secret) => text?.includes(secret) === true),
  )
  if (written) return [WRITTEN]
  if (held !== token) return []
  const key = JSON.stringify(env)
  const known =
    answers.get(key) ??
    [...PROBED, ...Object.values(DEFAULT_HOST)].filter((host) => answersFor(env, host, token))
  answers.set(key, known)
  return known
}

const givenTo = (started: ReadonlyArray<Started>, token: string) =>
  [...new Set(started.flatMap((each) => hostsGiven(each, token)))].sort()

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

type Variables = Readonly<Record<string, string>>

const redacted = (variables: Variables) => Rec.map(variables, (value) => Redacted.make(value))

type Holds = { readonly login: Login } | { readonly variables: Variables }

const inputOf = (holds: Holds, url: string, values: Readonly<Record<string, FieldValue>>) => ({
  env: redacted({ PATH: TEST_GIT_PATH, ...("variables" in holds ? holds.variables : {}) }),
  cwd: "/work/s",
  roots: { runbook: "/rb", working: "/work/s", generated: "/work/s/generated" },
  paths: { clone: REPOSITORY },
  repository: repositoryAt(url),
  ...("login" in holds ? { gitCredential: named(holds.login) } : {}),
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

const cloning = (holds: Holds, url: string, answer: Option.Option<"seed"> = Option.none()) =>
  Stream.runDrain(runGitClone({ ...inputOf(holds, url, { gitUrl: url }), answer }))

const openingRequest = (holds: Holds, url: string) =>
  Stream.runDrain(
    runPullRequest({ title: "Open" } as never, {
      ...inputOf(holds, url, { PRTitle: "Add the VPC", branchName: "add-vpc" }),
      answer: Option.none(),
    }),
  )

const gitAuth = (variables: Variables, settings: Variables = {}) =>
  Effect.flatMap(gitCredentialProvider, (start) =>
    start({
      stateDir: "/state/login",
      environment: new Map(Object.entries(redacted(variables))),
      caBundleFile: Option.none(),
      proxy: Option.none(),
      settings,
    }),
  )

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
    run: (login, url) => cloning({ login }, url),
  },
  {
    does: "the first push to an empty clone",
    sends: { github: ["auth", "getRepo"], gitlab: ["auth"] },
    emptyClone: true,
    run: (login, url) => cloning({ login }, url, Option.some("seed")),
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
    run: (login, url) => openingRequest({ login }, url),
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
        const login = yield* gitAuth({}, { [oauthClientIdSetting(host)]: "fake-client" })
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

const noted = (
  run: (url: string) => Effect.Effect<unknown, unknown, Services>,
  originHost: string,
  { emptyClone = false }: { readonly emptyClone?: boolean },
  variables: Variables = {},
) => {
  const sent: Array<Sent> = []
  const url = `https://${originHost}/acme/infra.git`
  const git = gitAt(url, emptyClone, [])
  const services = Layer.mergeAll(
    Layer.succeed(GitHubClient, notingForge(sent, github)),
    Layer.succeed(GitLabClient, notingForge(sent, gitlab)),
    Layer.effect(
      GitClient,
      Effect.gen(function* () {
        const fake = yield* GitClient
        const { environment, push, cloneSimple, listRemoteRefs } = yield* Effect.provide(
          GitClient,
          git.layer,
        )
        return notingGit(sent, { ...fake, environment, push, cloneSimple, listRemoteRefs })
      }),
    ).pipe(Layer.provide(git.fake)),
    makeTestEnvironment(variables),
    makeTestSpawner([]),
    Layer.succeed(
      FileSystem,
      testFileSystem({}, emptyClone ? ["/work/s", REPOSITORY] : ["/work/s"]),
    ),
  )
  return Effect.runPromise(
    Effect.scoped(run(url)).pipe(
      Effect.exit,
      Effect.provide(services),
      Effect.map((exit) => ({ sent, exit, given: git.given(), givenOf: git.given })),
    ),
  )
}

const sentBy = (way: Way, login: Login, originHost: string) =>
  noted((url) => way.run(login, url), originHost, way)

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

interface Reader extends Pick<Way, "does" | "emptyClone" | "picksNoRepository"> {
  readonly readsNo?: ReadonlyArray<string>
  readonly run: (variables: Variables, url: string) => Effect.Effect<unknown, unknown, Services>
}

const refusingEach = <Client extends ForgeClientShape<ForgeApiError>>(client: Client): Client => ({
  ...client,
  validateToken: (token: string, host?: string) =>
    Effect.map(client.validateToken(token, host), (checked) => ({
      ...checked,
      expiresAt: "2000-01-01T00:00:00Z",
    })),
})

const detecting = (source: ResolvedSource, variables: Variables = {}) =>
  Effect.flatMap(gitAuth(variables), (login) =>
    login.detect([source], { pins: {}, requirements: [] }),
  ).pipe(
    Effect.updateService(GitHubClient, refusingEach),
    Effect.updateService(GitLabClient, refusingEach),
  )

const PREFIX = Schema.decodeSync(EnvPrefix)("MYAPP_")

const READERS: ReadonlyArray<Reader> = [
  {
    does: "a clone",
    readsNo: ["GITLAB_ACCESS_TOKEN"],
    run: (variables, url) => cloning({ variables }, url),
  },
  {
    does: "the first push to an empty clone",
    emptyClone: true,
    readsNo: ["GITLAB_ACCESS_TOKEN"],
    run: (variables, url) => cloning({ variables }, url, Option.some("seed")),
  },
  {
    does: "opening a request",
    readsNo: ["GITLAB_ACCESS_TOKEN"],
    run: (variables, url) => openingRequest({ variables }, url),
  },
  {
    does: "GitAuth's detection",
    picksNoRepository: true,
    run: (variables) => detecting({ kind: "env", prefix: Option.none() }, variables),
  },
  {
    does: "GitAuth's detection with a prefix",
    picksNoRepository: true,
    run: (variables) =>
      detecting(
        { kind: "env", prefix: Option.some(PREFIX) },
        Rec.mapKeys(variables, (name) => `${PREFIX}${name}`),
      ),
  },
  {
    does: "GitAuth's { block } source",
    picksNoRepository: true,
    readsNo: ["GH_ENTERPRISE_TOKEN", "GITLAB_ACCESS_TOKEN"],
    run: (variables) =>
      detecting({
        kind: "values",
        from: "mint",
        values: Rec.map(redacted(variables), (value) => ({ value, secret: true })),
      }),
  },
  {
    does: "opening a runbook",
    run: (_variables, url) =>
      Effect.gen(function* () {
        const { host } = new URL(url)
        const provider = yield* providerOfHost(host, yield* githubHosts)
        const token = provider === undefined ? undefined : yield* tokenForHost(provider, host)
        const auth = {
          ...(token === undefined ? {} : { token: Redacted.value(token) }),
          username: gitCredentialUsername(provider),
        }
        const git = yield* GitClient
        yield* Effect.exit(git.listRemoteRefs(url, auth))
        yield* Effect.exit(git.cloneSimple(url, REPOSITORY, auth))
      }),
  },
]

const SERVER = "git.acme.dev"
const TENANT = "acme.ghe.com"
const INSTANCE = "gitlab.corp.example"
const TARGETS = [...PROBED, ...Object.values(DEFAULT_HOST)]

const EACH_TOKEN = ["GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITLAB_TOKEN"]

const TABLE: ReadonlyArray<
  readonly [hosts: Variables, sends: Variables, tokens?: ReadonlyArray<string>]
> = [
  [{}, { GITHUB_TOKEN: "github.com", GITLAB_TOKEN: "gitlab.com" }],
  [{ GITHUB_HOST: SERVER }, { GITHUB_TOKEN: SERVER, GITLAB_TOKEN: "gitlab.com" }],
  [
    { GH_HOST: SERVER },
    { GITHUB_TOKEN: "github.com", GH_ENTERPRISE_TOKEN: SERVER, GITLAB_TOKEN: "gitlab.com" },
  ],
  [
    { GITHUB_HOST: SERVER, GH_HOST: "other.example" },
    { GITHUB_TOKEN: SERVER, GITLAB_TOKEN: "gitlab.com" },
  ],
  [
    { GITHUB_HOST: SERVER, GH_HOST: SERVER },
    { GITHUB_TOKEN: SERVER, GITLAB_TOKEN: "gitlab.com" },
  ],
  [{ GH_HOST: TENANT }, { GITHUB_TOKEN: TENANT, GITLAB_TOKEN: "gitlab.com" }],
  [{ GITLAB_HOST: INSTANCE }, { GITHUB_TOKEN: "github.com", GITLAB_TOKEN: INSTANCE }],
  [{ GITLAB_HOST: `http://${INSTANCE}` }, { GITHUB_TOKEN: "github.com" }],
  [{ GITLAB_HOST: INSTANCE }, { GITLAB_ACCESS_TOKEN: INSTANCE }, ["GITLAB_ACCESS_TOKEN"]],
]

const MADE_UP = "fake-token-of-"

describe("a token the environment holds goes only to the host it is for", () => {
  for (const [hosts, sends, tokens = EACH_TOKEN] of TABLE) {
    const held = Object.fromEntries(tokens.map((name) => [name, `${MADE_UP}${name}`]))
    const variables = { ...hosts, ...held }
    const written = Object.entries(hosts).map(([name, host]) => `${name}=${host}`)
    for (const { does, readsNo = [], run, ...way } of READERS)
      it(`with ${[...tokens, ...written].join(", ")}, in ${does}`, async () => {
        const read = Object.entries(sends).filter(([name]) => !readsNo.includes(name))
        for (const target of way.picksNoRepository === true ? [undefined] : TARGETS) {
          const { sent, givenOf } = await noted(
            (url) => run(variables, url),
            target ?? "other.example",
            way,
            variables,
          )
          const got = [
            ...sent.map(({ token, to }) => `${String(token).replace(MADE_UP, "")} to ${to}`),
            ...Object.entries(held).flatMap(([name, token]) =>
              givenOf(token).map((to) => `${name} to ${to}`),
            ),
          ]
          const wanted = read.filter(([, host]) => target === undefined || host === target)
          expect({ target, sent: [...new Set(got)].sort() }).toEqual({
            target,
            sent: wanted.map(([name, host]) => `${name} to ${host}`).sort(),
          })
        }
      })
  }
})
