import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Exit, Layer, Option, Redacted, Schema, Stream } from "effect"
import * as registry from "@runbooks/blocks"
import {
  BlockId,
  ifClass,
  type LookupBadRequest,
  type LookupFailed,
  type ResumedCheck,
  type TaskError,
} from "@runbooks/blocks-core/contract"
import type { FieldValue } from "@runbooks/blocks-core/form"
import { blocksOf } from "@runbooks/blocks-core/registry"
import { savedEnv } from "@runbooks/core/test-utils/savedEnv"
import { REAL_GIT_TEST_TIMEOUT_MS } from "@runbooks/core/test-utils/realProcessTimeout"
import { makeTestGitHubClient, makeTestGitLabClient } from "@runbooks/core/test-utils/TestLayer"
import { ChildProcessSpawnerLive } from "@runbooks/platform-node/layers/ChildProcessSpawner"
import { GitCliClientLive } from "@runbooks/platform-node/layers/GitCliClient"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"

const blockId = Schema.decodeSync(BlockId)
const TOKEN = "fake-github-token-5d1e"
const ORIGIN = "https://github.com/acme/infra.git"
const OUTER_ORIGIN = "https://github.com/me/outer.git"

const resumable = new Map(
  Object.keys(registry)
    .flatMap((tag) => blocksOf(registry, tag))
    .flatMap((block) => ifClass(block, "task") ?? [])
    .filter(
      (task) =>
        task.lookup !== undefined &&
        task.checkResumed !== undefined &&
        task.repository === undefined,
    )
    .map((task) => [task.run, task]),
)
const [found] = resumable.values()
if (resumable.size !== 1 || found?.lookup === undefined || found.checkResumed === undefined)
  throw new Error("Expected one such task block that makes no repository.")
const props = Schema.decodeUnknownSync(found.props)({ title: "Open", repository: "infra" })

type Services = Layer.Success<ReturnType<typeof fakeHost>["layer"]>
const { run: taskRun, lookup, checkResumed: taskCheck } = found
const run = taskRun as (
  ...args: Parameters<typeof taskRun>
) => Stream.Stream<unknown, TaskError, Services>
const answerLookup = lookup.answer as (
  ...args: Parameters<typeof lookup.answer>
) => Effect.Effect<Schema.Json, LookupFailed | LookupBadRequest, Services>
const checkResumed = taskCheck as (
  ...args: Parameters<typeof taskCheck>
) => Effect.Effect<Option.Option<ResumedCheck>, never, Services>

const [seeding] = Object.keys(registry)
  .flatMap((tag) => blocksOf(registry, tag))
  .flatMap((block) => ifClass(block, "task") ?? [])
  .filter((task) => task.question?.choices.some((choice) => choice.key === "seed"))
if (seeding === undefined) throw new Error("Expected a task block that seeds an empty clone.")
const seedingProps = Schema.decodeUnknownSync(seeding.props)({ title: "Clone" })
const seed = seeding.run as typeof run
const EMPTY_URL = "https://git.example.com/acme/infra.git"

const env = savedEnv(process.env)
let root = ""
let outer = ""
let clone = ""
let outerGitDir = ""
let outerOrigin = ""

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env: process.env, stdio: "pipe" }).toString()

const repository = (folder: string, origin: string) => {
  fs.mkdirSync(folder, { recursive: true })
  git(folder, "init", "-q")
  fs.writeFileSync(path.join(folder, "readme.md"), "one\n")
  git(folder, "add", "readme.md")
  git(folder, "commit", "-qm", "one")
  git(folder, "remote", "add", "origin", origin)
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-pr-repository-")))
  outer = path.join(root, "outer")
  outerGitDir = path.join(outer, ".git")
  clone = path.join(outer, "infra")
  outerOrigin = path.join(root, "outer-origin.git")
  const infraOrigin = path.join(root, "infra.git")
  const config = path.join(root, "gitconfig")
  fs.writeFileSync(
    config,
    `[user]\n\tname = Test\n\temail = test@example.com\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n[url "file://${outerOrigin}"]\n\tpushInsteadOf = ${OUTER_ORIGIN}\n[url "file://${infraOrigin}"]\n\tpushInsteadOf = ${ORIGIN}\n`,
  )
  env.set("HOME", root)
  env.set("NETRC", undefined)
  env.set("GIT_CONFIG_GLOBAL", config)
  env.set("GIT_CONFIG_SYSTEM", "/dev/null")
  env.set("GIT_CONFIG_NOSYSTEM", "1")
  env.set("GIT_ALLOW_PROTOCOL", "file")
  env.set("GIT_CEILING_DIRECTORIES", path.dirname(root))
  git(root, "init", "-q", "--bare", outerOrigin)
  git(root, "init", "-q", "--bare", infraOrigin)
  repository(outer, OUTER_ORIGIN)
  git(outer, "push", "-q", "origin", "main")
  repository(clone, ORIGIN)
  fs.writeFileSync(path.join(clone, "vpc.tf"), "# vpc\n")
  fs.writeFileSync(path.join(outer, "notes.txt"), "untracked\n")
  fs.writeFileSync(path.join(outer, "readme.md"), "two\n")
})

afterEach(() => {
  env.restore()
  fs.rmSync(root, { recursive: true, force: true })
})

const ofOuter = (...args: string[]) => git(outer, "--git-dir", outerGitDir, ...args)

const outerPicture = () => ({
  head: ofOuter("rev-parse", "--revs-only", "--symbolic-full-name", "HEAD"),
  commit: ofOuter("rev-parse", "--revs-only", "HEAD"),
  refs: ofOuter("for-each-ref"),
  config: fs.readFileSync(path.join(outerGitDir, "config")),
  originRefs: git(outerOrigin, "for-each-ref"),
  ...(outerGitDir.endsWith(".git")
    ? {
        index: ofOuter("ls-files", "-s"),
        status: ofOuter("status", "--porcelain", "--untracked-files=all"),
      }
    : {}),
})

const personHook = (name: string, script: string) => {
  const hooks = path.join(root, "hooks")
  fs.mkdirSync(hooks)
  fs.writeFileSync(path.join(hooks, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  fs.appendFileSync(path.join(root, "gitconfig"), `[core]\n\thooksPath = ${hooks}\n`)
}

const fakeHost = () => {
  const asked: string[] = []
  const answering =
    <A>(name: string, answer: A) =>
    () =>
      Effect.sync(() => {
        asked.push(name)
        return answer
      })
  const layer = Layer.mergeAll(
    GitCliClientLive.pipe(Layer.provide(ChildProcessSpawnerLive)),
    NodeFileSystemLive,
    makeTestGitHubClient({
      validateToken: answering("validateToken", { user: { login: "me" } }),
      findOpenPullRequest: answering("findOpenPullRequest", Option.none()),
      pullRequestState: answering("pullRequestState", "open" as const),
      listLabels: answering("listLabels", { names: ["infra"], truncated: false }),
      createPullRequest: answering("createPullRequest", {
        url: "https://github.com/acme/infra/pull/8",
        number: 8,
        branch: "add-vpc",
      }),
    }),
    makeTestGitLabClient(),
  )
  return { asked, layer }
}

const EARLIER = {
  provider: "github",
  number: 7,
  url: "https://github.com/acme/infra/pull/7",
  branch: "add-vpc",
  alreadyOpen: false,
  changed: true,
}

const cloned = () => ({
  block: blockId("infra"),
  path: clone,
  remoteUrl: Option.none<string>(),
  branch: Option.some("main"),
})

const tokens = () => ({ GITHUB_TOKEN: Redacted.make(TOKEN) })

const failureOf = async (
  stream: Stream.Stream<unknown, TaskError, Services>,
  layer: ReturnType<typeof fakeHost>["layer"],
) => {
  const exit = await Effect.runPromiseExit(Stream.runDrain(stream).pipe(Effect.provide(layer)))
  return Exit.isFailure(exit)
    ? Option.getOrUndefined(Exit.findErrorOption(exit))?.message
    : undefined
}

const unused = () => ({
  outputs: new Map(),
  files: new Map(),
  sensitive: { values: new Set<string>(), outputs: new Map() },
  fileBytes: new Map(),
  envSources: new Map(),
})

const runBlock = (
  layer: ReturnType<typeof fakeHost>["layer"],
  { branchName, findings }: { readonly branchName: string; readonly findings?: Schema.Json },
) =>
  failureOf(
    run(props, {
      ...unused(),
      env: tokens(),
      cwd: clone,
      roots: { runbook: root, working: root, generated: path.join(root, "generated") },
      paths: {},
      repository: cloned(),
      values: new Map(
        Object.entries<FieldValue>({ PRTitle: "Add the VPC", branchName }).map(([k, v]) => [
          k,
          Redacted.make(v),
        ]),
      ),
      answer: Option.none(),
      ...(findings === undefined ? {} : { findings }),
    }),
    layer,
  )

const ask = (layer: ReturnType<typeof fakeHost>["layer"], request: Schema.Json) =>
  answerLookup(
    props,
    {
      gitCredential: Option.some({
        block: blockId("signin"),
        provider: "github",
        host: "github.com",
        token: Redacted.make(TOKEN),
      }),
      repository: Option.some(cloned()),
    },
    request,
  ).pipe(Effect.provide(layer))

const checkAsResumed = (layer: ReturnType<typeof fakeHost>["layer"]) =>
  Effect.runPromise(
    checkResumed(props, {
      env: tokens(),
      repository: Option.none(),
      findings: EARLIER,
      namedRepository: cloned(),
    }).pipe(Effect.provide(layer)),
  )

const LOOKUPS = [
  { _tag: "Labels" },
  { _tag: "State", number: 7, branch: "add-vpc" },
  { _tag: "Changes" },
]

const BROKEN = [
  {
    clone: "whose .git is gone",
    broken: () => fs.renameSync(path.join(clone, ".git"), path.join(root, "moved")),
  },
  {
    clone: "whose HEAD is empty",
    broken: () => fs.writeFileSync(path.join(clone, ".git/HEAD"), ""),
  },
  {
    clone: "with no objects folder",
    broken: () => fs.renameSync(path.join(clone, ".git/objects"), path.join(root, "moved")),
  },
]

const RUNS = [
  { is: "a first run", input: { branchName: "add-vpc" }, asks: "createPullRequest" },
  {
    is: "a Git Push on an open request",
    input: { branchName: "add-vpc", findings: EARLIER },
    asks: "pullRequestState",
  },
  {
    is: "a run for another request",
    input: { branchName: "add-subnets", findings: EARLIER },
    asks: "createPullRequest",
  },
]

const HOLDERS = [
  { holder: "a work tree", lay: () => {} },
  {
    holder: "a bare repository",
    lay: () => {
      outerGitDir = path.join(outer, ".bare")
      fs.renameSync(path.join(outer, ".git"), outerGitDir)
      ofOuter("config", "core.bare", "true")
      fs.writeFileSync(path.join(outer, ".git"), "gitdir: ./.bare\n")
    },
  },
]

const sentence = () =>
  `${clone} is not a git repository any more: git finds no repository there. Clone it again, or select another checkout, then try again.`

const EMPTY_CLONES = [
  {
    clone: "that is healthy",
    does: "undoes the commit",
    hook: "",
    gitDir: "outer/empty/.git",
    branch: "",
    says: "git could not push main",
  },
  {
    clone: "whose .git goes away after the commit",
    does: "stops",
    hook: "mv .git ../../moved",
    gitDir: "moved",
    branch: "refs/heads/main",
    says: "is not a git checkout: git finds no repository there.",
  },
  {
    clone: "whose .git goes away as the push ends",
    does: "says the branch was pushed",
    hook: "",
    onPush: "mv .git ../../moved",
    gitDir: "moved",
    branch: "refs/heads/main",
    says: /pushed the default branch main to .+ is not a git checkout: git finds no repository there\. Choose Delete & Clone to clone it again, or set Local Path to another folder\./,
  },
  {
    clone: "whose folder goes away as the push ends",
    does: "says the folder is gone",
    hook: "",
    onPush: 'mv "$PWD" ../../moved',
    gitDir: "moved/.git",
    branch: "refs/heads/main",
    says: /pushed the default branch main to .+ The repository's folder is gone\. Clone the repository again/,
  },
]

describe.each(HOLDERS)("a clone inside $holder", ({ lay }) => {
  beforeEach(lay)

  describe("GitPullRequest's run, lookups and resumed check", () => {
    it.each(RUNS)(
      "on a healthy clone, $is commits, pushes and asks the host",
      async ({ input, asks }) => {
        const host = fakeHost()
        expect(await runBlock(host.layer, input)).toBeUndefined()
        expect(
          git(root, "--git-dir", "infra.git", "ls-tree", "--name-only", input.branchName),
        ).toContain("vpc.tf")
        expect(host.asked).toContain(asks)
        for (const request of LOOKUPS) await Effect.runPromise(ask(host.layer, request))
        expect(host.asked).toContain("listLabels")
        const resumed = fakeHost()
        await checkAsResumed(resumed.layer)
        expect(resumed.asked).toContain("pullRequestState")
      },
      REAL_GIT_TEST_TIMEOUT_MS,
    )

    describe.each(BROKEN)("on a clone $clone", ({ broken }) => {
      it.each(RUNS)(
        "refuses $is, asking the host for nothing",
        async ({ input }) => {
          broken()
          const before = outerPicture()
          const host = fakeHost()
          const failure = await runBlock(host.layer, input)
          expect(outerPicture()).toEqual(before)
          expect(host.asked).toEqual([])
          expect(failure).toBe(sentence())
        },
        REAL_GIT_TEST_TIMEOUT_MS,
      )

      it(
        "refuses the lookups and gives the resumed check no notice, asking the host for nothing",
        async () => {
          broken()
          const before = outerPicture()
          const host = fakeHost()
          const answers: unknown[] = []
          for (const request of LOOKUPS)
            answers.push(
              await Effect.runPromise(
                Effect.match(ask(host.layer, request), {
                  onFailure: (failure) => failure,
                  onSuccess: (answer) => answer,
                }),
              ),
            )
          const notice = await checkAsResumed(host.layer)
          expect(outerPicture()).toEqual(before)
          expect(host.asked).toEqual([])
          for (const answer of answers) expect(answer).toMatchObject({ message: sentence() })
          expect(notice).toEqual(Option.none())
        },
        REAL_GIT_TEST_TIMEOUT_MS,
      )
    })
  })

  describe("GitClone's Create default branch in an empty clone", () => {
    it.each(EMPTY_CLONES)(
      "$does in a clone $clone",
      async ({ hook, onPush, gitDir, branch, says }) => {
        const folder = path.join(outer, "empty")
        git(outer, "init", "-q", folder)
        git(folder, "remote", "add", "origin", EMPTY_URL)
        fs.appendFileSync(path.join(outerGitDir, "info/exclude"), "empty/\n")
        personHook("post-commit", hook)
        const bin = path.join(root, "bin")
        if (onPush !== undefined) {
          const real = execFileSync("/bin/sh", ["-c", "command -v git"]).toString().trim()
          fs.mkdirSync(bin)
          fs.writeFileSync(
            path.join(bin, "git"),
            `#!/bin/sh\nfor arg; do [ "$arg" = push ] && exec ${onPush}; done\nexec '${real}' "$@"\n`,
            { mode: 0o755 },
          )
          env.set("PATH", `${bin}${path.delimiter}${process.env.PATH}`)
        }
        const before = outerPicture()
        const failure = await failureOf(
          seed(seedingProps, {
            ...unused(),
            env: Object.fromEntries(
              Object.entries(process.env)
                .filter(([name]) => name === "PATH" || name === "HOME" || name.startsWith("GIT_"))
                .map(([name, value]) => [name, Redacted.make(value ?? "")]),
            ),
            cwd: outer,
            roots: { runbook: root, working: outer, generated: path.join(root, "generated") },
            paths: { clone: folder },
            values: new Map([["gitUrl", Redacted.make(EMPTY_URL)]]),
            answer: Option.some("seed"),
          }),
          fakeHost().layer,
        )
        expect(outerPicture()).toEqual(before)
        expect(failure).toMatch(says)
        expect(git(root, "--git-dir", gitDir, "for-each-ref", "--format=%(refname)").trim()).toBe(
          branch,
        )
      },
      REAL_GIT_TEST_TIMEOUT_MS,
    )
  })
})

describe("GitPullRequest with a pre-push hook of the person's own", () => {
  it(
    "keeps the hook's words in the failure and the commit in the clone",
    async () => {
      personHook("pre-push", "echo 'fatal: not a git repository' >&2\nexit 1")
      const failure = await runBlock(fakeHost().layer, { branchName: "add-vpc" })
      expect(failure).toContain("fatal: not a git repository")
      expect(git(clone, "ls-tree", "--name-only", "add-vpc")).toContain("vpc.tf")
    },
    REAL_GIT_TEST_TIMEOUT_MS,
  )
})
