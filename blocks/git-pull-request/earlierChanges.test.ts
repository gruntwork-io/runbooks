import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect, Layer, Schema, Stream } from "effect"
import { BlockId, defineTask } from "@runbooks/blocks-core/contract"
import { uncommittedFiles } from "@runbooks/core/domain/git/earlierChanges"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { ProcessSpawner, scopedSpawner } from "@runbooks/core/services/ProcessSpawner"
import { testCredentialProviders } from "@runbooks/core/test-utils/TestCredentialProviders"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import {
  gitClientOver,
  makeTestBoilerplate,
  makeTestGitHubClient,
  makeTestGitLabClient,
} from "@runbooks/core/test-utils/TestLayer"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { asTask, statusOf } from "@runbooks/core/test-utils/views"
import { gitPullRequest } from "./block.ts"

const blockId = Schema.decodeSync(BlockId)
const RUNBOOK = "/rb/runbook.mdx"
const root = realpathSync(mkdtempSync(path.join(tmpdir(), "runbooks-earlier-changes-")))
afterAll(() => rmSync(root, { recursive: true, force: true }))
setDefaultTimeout(60_000)

const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ALLOW_PROTOCOL: "none",
  GIT_AUTHOR_NAME: "Someone",
  GIT_AUTHOR_EMAIL: "someone@example.com",
  GIT_COMMITTER_NAME: "Someone",
  GIT_COMMITTER_EMAIL: "someone@example.com",
}

const realGitWithoutANetwork = Layer.succeed(
  ProcessSpawner,
  scopedSpawner((_command, args, options) =>
    Effect.sync(() => {
      const remote = args.some((arg) => ["push", "fetch", "ls-remote"].includes(arg))
      const ran = remote
        ? { stdout: "", stderr: "", status: 0 }
        : spawnSync("git", args, {
            cwd: options?.cwd,
            env: { PATH: "/usr/bin:/bin", ...GIT_ENV },
            input: options?.stdin,
            encoding: "utf8",
            maxBuffer: 64 * 1024 ** 2,
          })
      const lines = (text: string, source: "stdout" | "stderr") =>
        text === ""
          ? []
          : text
              .replace(/\n$/, "")
              .split("\n")
              .map((line) => ({ line, source }))
      return {
        output: Stream.fromIterable([
          ...lines(ran.stdout, "stdout"),
          ...lines(ran.stderr, "stderr"),
        ]),
        exitCode: Effect.succeed(ran.status ?? 1),
        overMemoryLimit: Effect.succeed(false),
        kill: Effect.void,
      }
    }),
  ),
)

const takesCheckout = defineTask({
  ...TOY_REGISTRY.Clone,
  run: (_p, { paths }) =>
    Stream.fromEffect(
      uncommittedFiles(paths.target).pipe(
        Effect.map((changes) => ({ _tag: "EarlierChanges" as const, ...changes })),
        Effect.orDie,
      ),
    ),
})

interface Session {
  readonly git: (...args: Array<string>) => string
  readonly write: (...files: Array<string>) => void
  readonly remove: (file: string) => void
  /** "Asked", or how the run it started ended. */
  readonly press: (answer?: "include") => Effect.Effect<string, unknown>
  readonly question: Effect.Effect<ReadonlyArray<string>, unknown>
}

/** A session that has taken a checkout which already held `changed`. */
const inSession = <A>(
  changed: ReadonlyArray<string>,
  use: (session: Session) => Effect.Effect<A, unknown>,
): Promise<A> => {
  const work = mkdtempSync(path.join(root, "work-"))
  const runbook = `<Clone id="infra" url="https://github.com/acme/infra" />\n\n<GitPullRequest id="pr" title="Open" repository="infra" />`
  const files = testFileSystem({ [RUNBOOK]: runbook }, ["/rb", work])
  const github = makeTestGitHubClient({
    validateToken: () => Effect.succeed({ user: { login: "someone" } }),
    findOpenPullRequest: () => Effect.succeedNone,
    createPullRequest: (_token, params) =>
      Effect.succeed({
        url: "https://github.com/acme/infra/pull/7",
        number: 7,
        branch: params.headBranch,
      }),
  })
  return Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* makeInProcessClient("person")
      const opened = yield* client.OpenSession({ path: RUNBOOK })
      if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join())
      const { session, trust } = opened.session
      yield* client.TrustSession({ session, hash: trust.hash })

      const repo = path.join(work, session, "infra")
      mkdirSync(repo, { recursive: true })
      const git = (...args: Array<string>) =>
        execFileSync("git", args, {
          cwd: repo,
          env: { PATH: "/usr/bin:/bin", ...GIT_ENV },
          encoding: "utf8",
          stdio: "pipe",
        })
      const write = (...names: Array<string>) => {
        for (const name of names) {
          mkdirSync(path.dirname(path.join(repo, name)), { recursive: true })
          writeFileSync(path.join(repo, name), `${name}, written by the test\n`)
        }
      }
      git("init", "--initial-branch=main")
      git("remote", "add", "origin", "https://github.com/acme/infra.git")
      writeFileSync(path.join(repo, "main.tf"), "committed\n")
      git("add", "main.tf")
      git("commit", "--message=Start")
      write(...changed)
      for (const folder of [path.dirname(repo), repo, path.join(repo, ".git")]) {
        yield* files.mkdir(folder, { recursive: true })
      }

      const target = (block: string) => ({ session, block: blockId(block) })
      const run = (block: string, answer?: "include") =>
        Effect.gen(function* () {
          const { question } = asTask(yield* client.GetBlock(target(block)))
          const result = yield* client.RunBlock({
            ...target(block),
            ...(answer === undefined
              ? {}
              : { answer: { choice: answer, subject: question?.subject ?? "" } }),
          })
          if (result._tag === "Asked") return result._tag
          const ended = yield* client.WaitForBlock({ ...target(block), timeoutMillis: 30_000 })
          const status = statusOf(ended.block)
          return status?._tag === "Failed" && status.error._tag === "TaskFailed"
            ? status.error.message
            : (status?._tag ?? "")
        })
      const taken = yield* run("infra")
      if (taken !== "Done") throw new Error(`Clone: ${taken}`)
      yield* client.SetValues({
        ...target("pr"),
        values: { PRTitle: "Add the VPC", branchName: "add-vpc", baseBranch: "main" },
      })
      return yield* use({
        git,
        write,
        remove: (file) => rmSync(path.join(repo, file), { recursive: true }),
        press: (answer) => run("pr", answer),
        question: Effect.map(client.GetBlock(target("pr")), (block) =>
          (asTask(block).question?.message ?? "").split("\n"),
        ),
      })
    }).pipe(
      Effect.scoped,
      Effect.provide(
        serveEngine({
          registry: { ...TOY_REGISTRY, Clone: takesCheckout, GitPullRequest: gitPullRequest },
          appVersion: "0.31.0",
          workingFolders: work,
          stateFolders: "/state",
          processEnvironment: {
            PATH: "/usr/bin:/bin",
            HOME: "/home/someone",
            GITHUB_TOKEN: "fake-github-token-5d1e",
          },
        }),
      ),
      Effect.provide(testCredentialProviders({}, [])),
      Effect.provide(testSettingsStore({})),
      Effect.provide(makeTestBoilerplate()),
      Effect.provide(testSessionStore()),
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(FileSystem, files),
          realGitWithoutANetwork,
          gitClientOver(realGitWithoutANetwork, { files: Layer.succeed(FileSystem, files) }),
          github,
          makeTestGitLabClient({}),
        ),
      ),
    ),
  )
}

describe("changes made before the runbook used the repository stay recorded", () => {
  const changed = [".env", "main.tf"]
  const bothNamed = [".env (added)", "main.tf (modified)"]
  const setAside = ["stash", "push", "--include-untracked", "--", ...changed]

  it("asks about set-aside files that come back after GitPullRequest ran without them", async () => {
    const result = await inSession(changed, (s) =>
      Effect.gen(function* () {
        s.git(...setAside)
        s.write("vpc.tf")
        const first = yield* s.press()
        const committed = s.git("show", "--name-only", "--format=", "HEAD").trim()
        s.git("stash", "pop")
        const second = yield* s.press()
        return { first, committed, second, named: (yield* s.question).slice(2) }
      }),
    )
    expect(result).toEqual({
      first: "Done",
      committed: "vpc.tf",
      second: "Asked",
      named: bothNamed,
    })
  })

  const tooMany = Array.from(
    { length: 1_100 },
    (_, i) => `generated/${String(i).padStart(4, "0")}${"x".repeat(186)}`,
  )
  const overflowing = [...tooMany, "main.tf"]

  it("names a modified file among more added ones than it can record, also once those are gone", async () => {
    const result = await inSession(overflowing, (s) =>
      Effect.gen(function* () {
        yield* s.press()
        const [first = "", , ...named] = yield* s.question
        s.remove("generated")
        yield* s.press()
        return { first, named, left: (yield* s.question).slice(2) }
      }),
    )
    expect(result.left).toEqual(["main.tf (modified)"])
    expect(result.first).toMatch(
      /^More than \d,\d{3} files were changed before this runbook used the repository\./,
    )
    expect(result.named.filter((line) => line.endsWith("(added)"))).toHaveLength(10)
  })

  it("asks about any uncommitted file once every one it could record of too many is gone", async () => {
    const result = await inSession(overflowing, (s) =>
      Effect.gen(function* () {
        s.remove("generated")
        s.git("checkout", "--", "main.tf")
        s.write("other.tf")
        return { pressed: yield* s.press(), lines: yield* s.question }
      }),
    )
    expect(result.pressed).toBe("Asked")
    expect(result.lines[0]).toStartWith(
      "This repository had more changed files than Runbooks can keep track of, so it can't tell which of these are the runbook's own.",
    )
    expect(result.lines).toContain("other.tf (added)")
  })
})
