import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from "bun:test"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as http from "node:http"
import type { AddressInfo } from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { Effect, Fiber, Result, Layer, Stream } from "effect"
import { TestClock } from "effect/testing"
import {
  CLONE_DEADLINE_MS,
  CLONE_MAX_BYTES,
  CLONE_MAX_FILES,
  GitClient,
  type GitClientShape,
} from "@runbooks/core/services/GitClient"
import {
  type ControlledProcess,
  isGit,
  makeControlledSpawner,
  makeRecordingSpawner,
} from "@runbooks/core/test-utils/TestSpawner"
import {
  COLLECTED_OUTPUT_BOUNDS,
  ERROR_TEXT_BOUNDS,
  ProcessSpawner,
} from "@runbooks/core/services/ProcessSpawner"
import type { OutputLine, SpawnOptions } from "@runbooks/core/services/ProcessSpawner"
import { FileWriteError, GitError } from "@runbooks/core/errors"
import { isNoCheckout, isNoOrigin } from "@runbooks/core/domain/git/failure"
import { deleteBranch, openRequest } from "@runbooks/core/domain/git/operations"
import {
  CHECK_IGNORE_DEADLINE_MS,
  DIFF_PATHS_CHARS,
  gitCliClient,
  pathRuns,
} from "@runbooks/core/domain/git/gitCliClient"
import { GitCliClientLive } from "./GitCliClient.ts"
import { NodeFileSystemLive } from "./NodeFileSystem.ts"
import { ProcessEnvironmentLive } from "./ProcessEnvironment.ts"
import { settle } from "@runbooks/core/test-utils/settle"
import { makeTestEnvironment } from "@runbooks/core/test-utils/TestEnvironment"
import { FileSystem, type FileSystemShape } from "@runbooks/core/services/FileSystem"
import {
  TEST_GIT_PATH,
  testFileSystem,
  withTestGit,
} from "@runbooks/core/test-utils/TestFileSystem"
import {
  gitClientOver,
  makeTestGitHubClient,
  makeTestGitLabClient,
} from "@runbooks/core/test-utils/TestLayer"
import { ChildProcessSpawnerLive } from "./ChildProcessSpawner.ts"
import { buildCloneSteps } from "@runbooks/core/domain/git/cloneSteps"
import { CLONE_SIZE_POLL_MS } from "@runbooks/core/domain/git/cloneBounds"
import { CONFIG_READ_TIMEOUT_MS, gitSpawnEnv } from "@runbooks/core/domain/git/env"
import {
  STOP_WAIT_MS,
  stopsWithin,
  writeStuckCommand,
  type StuckCommand,
} from "../test-utils/stuckCommand.ts"

const layer = GitCliClientLive.pipe(Layer.provide(ChildProcessSpawnerLive))

const runDiff = (repoPath: string, paths?: ReadonlyArray<string>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* GitClient
      return yield* client.diff(repoPath, paths)
    }).pipe(Effect.provide(layer)),
  )

const runStatus = (repoPath: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* GitClient
      return yield* client.status(repoPath)
    }).pipe(Effect.provide(layer)),
  )

const runCheckIgnored = (repoPath: string, paths: string[]) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* GitClient
      return yield* client.checkIgnored(repoPath, paths)
    }).pipe(Effect.provide(layer)),
  )

const runStageAll = (repoPath: string, excludePaths: string[] = []) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* GitClient
      return yield* client.stageAll(repoPath, excludePaths)
    }).pipe(Effect.provide(layer)),
  )

const runInfo = (repoPath: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* GitClient
      return yield* client.getInfo(repoPath)
    }).pipe(Effect.provide(layer)),
  )

const runCommitResult = (
  repoPath: string,
  message: string,
  options?: { allowEmpty?: boolean; author?: { name: string; email: string } },
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* GitClient
      return yield* client.commit(repoPath, message, options)
    }).pipe(Effect.provide(layer), Effect.result),
  )

const TEST_AUTHOR = { name: "Authed User", email: "authed@example.com" }

const GIT_CONFIG = [
  "-c",
  "user.email=test@example.com",
  "-c",
  "user.name=Test",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "init.defaultBranch=main",
]

function git(repoPath: string, ...args: string[]): void {
  execFileSync("git", [...GIT_CONFIG, ...args], { cwd: repoPath, stdio: "pipe", env: process.env })
}

function gitOut(repoPath: string, ...args: string[]): string {
  return execFileSync("git", [...GIT_CONFIG, ...args], {
    cwd: repoPath,
    stdio: ["pipe", "pipe", "pipe"],
    env: process.env,
  }).toString()
}

function restoreEnv(key: string, saved: string | undefined): void {
  if (saved === undefined) {
    delete process.env[key]
  } else {
    process.env[key] = saved
  }
}

function sandboxGitConfig(): void {
  const keys = ["HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"] as const
  const saved: Record<string, string | undefined> = {}
  let home: string

  beforeEach(() => {
    for (const key of keys) saved[key] = process.env[key]
    home = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-githome-"))
    process.env.HOME = home
    process.env.GIT_CONFIG_GLOBAL = "/dev/null"
    process.env.GIT_CONFIG_SYSTEM = "/dev/null"
  })

  afterEach(() => {
    for (const key of keys) restoreEnv(key, saved[key])
    fs.rmSync(home, { recursive: true, force: true })
  })
}

const FILE_SANDBOX_KEYS = [
  "HOME",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
  "NETRC",
] as const
const fileEnv: Record<string, string | undefined> = {}
let fileHome = ""

beforeAll(() => {
  for (const key of FILE_SANDBOX_KEYS) fileEnv[key] = process.env[key]
  fileHome = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-githome-"))
  process.env.HOME = fileHome
  delete process.env.NETRC
  process.env.GIT_CONFIG_GLOBAL = "/dev/null"
  process.env.GIT_CONFIG_SYSTEM = "/dev/null"
  process.env.GIT_CONFIG_NOSYSTEM = "1"
})

afterAll(() => {
  for (const key of FILE_SANDBOX_KEYS) restoreEnv(key, fileEnv[key])
  fs.rmSync(fileHome, { recursive: true, force: true })
})

describe("GitCliClientLive's command lines (real repo)", () => {
  let repoPath: string
  sandboxGitConfig()
  const spawned: Array<ReadonlyArray<string>> = []
  const recording = GitCliClientLive.pipe(
    Layer.provide(
      Layer.effect(
        ProcessSpawner,
        Effect.gen(function* () {
          const inner = yield* ProcessSpawner
          return {
            spawn: (command: string, args: string[], options?: SpawnOptions) => {
              spawned.push(args)
              return inner.spawn(command, args, options)
            },
          }
        }),
      ).pipe(Layer.provide(ChildProcessSpawnerLive)),
    ),
  )
  const run = <A>(program: (git: GitClientShape) => Effect.Effect<A, unknown>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        return yield* program(yield* GitClient)
      }).pipe(Effect.provide(recording), Effect.result),
    )
  const named = (verb: string) => spawned.filter((args) => args.includes(verb))

  beforeEach(() => {
    spawned.length = 0
    repoPath = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-gitargv-"))
    git(repoPath, "init")
    fs.writeFileSync(path.join(repoPath, "tracked.txt"), "one\n")
    git(repoPath, "add", "tracked.txt")
    git(repoPath, "commit", "-m", "initial")
    git(repoPath, "remote", "add", "origin", "https://example.invalid/o/r.git")
  })

  afterEach(() => {
    fs.rmSync(repoPath, { recursive: true, force: true })
  })

  it("runs each diff and show with no external diff and no textconv", async () => {
    fs.writeFileSync(path.join(repoPath, "tracked.txt"), "two\n")
    await run((client) => client.diff(repoPath))
    expect(named("diff").length).toBeGreaterThan(0)
    expect(named("show").length).toBeGreaterThan(0)
    for (const args of named("diff"))
      expect(args).toEqual(expect.arrayContaining(["--no-ext-diff", "--no-textconv"]))
    for (const args of named("show")) expect(args).toContain("--no-textconv")
  })

  it("statusOf of no paths gives none and runs no git", async () => {
    fs.writeFileSync(path.join(repoPath, "tracked.txt"), "two\n")
    const result = await run((client) => client.statusOf(repoPath, []))
    expect(result).toEqual(Result.succeed([]))
    expect(spawned).toEqual([])
  })

  it("pushes with no file protocol, no submodule and git's own receive-pack", async () => {
    await run((client) => client.push(repoPath, "origin", "main"))
    expect(named("push")).toHaveLength(1)
    const [args = []] = named("push")
    const flags = args.slice(0, args.indexOf("push") + 3)
    expect(flags).toEqual(
      expect.arrayContaining([
        "protocol.file.allow=never",
        "--recurse-submodules=no",
        "--receive-pack=git-receive-pack",
      ]),
    )
  })
})

describe("GitCliClientLive.diff (real repo)", () => {
  let repoPath: string
  sandboxGitConfig()

  beforeEach(() => {
    repoPath = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-gitdiff-"))
    git(repoPath, "init")
    fs.writeFileSync(path.join(repoPath, "tracked.txt"), "line one\nline two\n")
    git(repoPath, "add", "tracked.txt")
    git(repoPath, "commit", "-m", "initial")
  })

  afterEach(() => {
    fs.rmSync(repoPath, { recursive: true, force: true })
  })

  it("populates originalContent from HEAD for a modified file", async () => {
    fs.writeFileSync(path.join(repoPath, "tracked.txt"), "line one\nCHANGED\n")

    const entries = await runDiff(repoPath)
    const entry = entries.find((e) => e.path === "tracked.txt")

    expect(entry).toBeDefined()
    expect(entry?.originalContent).toBe("line one\nline two")
    expect(entry?.additions).toBeGreaterThan(0)
    expect(entry?.deletions).toBeGreaterThan(0)
  })

  it("populates originalContent from HEAD for a deleted file", async () => {
    fs.rmSync(path.join(repoPath, "tracked.txt"))

    const entries = await runDiff(repoPath)
    const entry = entries.find((e) => e.path === "tracked.txt")

    expect(entry).toBeDefined()
    expect(entry?.originalContent).toBe("line one\nline two")
  })

  it("leaves originalContent undefined for a file not in HEAD", async () => {
    fs.writeFileSync(path.join(repoPath, "fresh.txt"), "brand new\n")
    git(repoPath, "add", "fresh.txt")
    fs.writeFileSync(path.join(repoPath, "fresh.txt"), "brand new\nmore\n")

    const entries = await runDiff(repoPath, ["fresh.txt"])
    const entry = entries.find((e) => e.path === "fresh.txt")

    expect(entry).toBeDefined()
    expect(entry?.originalContent).toBeUndefined()
    expect(entry?.additions).toBe(2)
    expect(entry?.deletions).toBe(0)
  })

  it("gives only the files it is asked for, each path taken literally", async () => {
    fs.mkdirSync(path.join(repoPath, "sub"))
    const names = ["b*", "bx", "b[x]", ":(glob)c", "c", "sub/x"]
    for (const name of names) fs.writeFileSync(path.join(repoPath, name), "one\n")
    git(repoPath, "add", ".")
    git(repoPath, "commit", "-m", "names")
    for (const name of [...names, "tracked.txt"])
      fs.writeFileSync(path.join(repoPath, name), "two\n")
    const paths = async (asked?: ReadonlyArray<string>) =>
      (await runDiff(repoPath, asked))
        .map((entry): [string, string | undefined] => [entry.path, entry.originalContent])
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    expect(await paths(["b*"])).toEqual([["b*", "one"]])
    expect(await paths(["b[x]", ":(glob)c"])).toEqual([
      [":(glob)c", "one"],
      ["b[x]", "one"],
    ])
    expect(await paths([])).toEqual([])
    expect(await paths(["sub"])).toEqual([])
    expect((await paths()).map(([at]) => at)).toEqual([
      ":(glob)c",
      "b*",
      "b[x]",
      "bx",
      "c",
      "sub/x",
      "tracked.txt",
    ])
  })

  it("names many paths in more than one diff, so no command line is past what a system takes", async () => {
    const folder = "d".repeat(200)
    fs.mkdirSync(path.join(repoPath, folder))
    const names = Array.from(
      { length: 90 },
      (_, i) => `${folder}/${"e".repeat(200)}${String(i).padStart(3, "0")}`,
    )
    for (const name of names) fs.writeFileSync(path.join(repoPath, name), "new\n")
    git(repoPath, "add", ".")
    const diffs: Array<ReadonlyArray<string>> = []
    const recording = GitCliClientLive.pipe(
      Layer.provide(
        Layer.effect(
          ProcessSpawner,
          Effect.gen(function* () {
            const inner = yield* ProcessSpawner
            return {
              spawn: (command: string, args: string[], options?: SpawnOptions) => {
                if (args.includes("diff")) diffs.push(args.slice(args.indexOf("--") + 1))
                return inner.spawn(command, args, options)
              },
            }
          }),
        ).pipe(Layer.provide(ChildProcessSpawnerLive)),
      ),
    )
    const entries = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* GitClient).diff(repoPath, names)
      }).pipe(Effect.provide(recording)),
    )
    expect(entries.map((entry) => entry.path).sort()).toEqual(names)
    expect(entries.every((entry) => entry.additions === 1)).toBe(true)
    expect(diffs.map((run) => run.length)).toEqual([40, 40, 10])
    expect(diffs.flat()).toEqual(names)
    for (const run of diffs)
      expect(run.reduce((chars, at) => chars + at.length + 1, 0)).toBeLessThanOrEqual(
        DIFF_PATHS_CHARS,
      )
  })

  it("gives a path longer than one run's characters a diff of its own", () => {
    const long = "l".repeat(DIFF_PATHS_CHARS + 10)
    expect(pathRuns(["a", long, "b"])).toEqual([["a"], [long], ["b"]])
    expect(pathRuns([])).toEqual([])
    const fill = "f".repeat(DIFF_PATHS_CHARS - 1)
    expect(pathRuns([fill, "c"])).toEqual([[fill], ["c"]])
    expect(pathRuns([fill.slice(1), "c"])).toEqual([[fill.slice(1)], ["c"]])
    expect(pathRuns([fill.slice(2), "c"])).toEqual([[fill.slice(2), "c"]])
  })

  it("counts a staged modification against HEAD", async () => {
    fs.writeFileSync(path.join(repoPath, "tracked.txt"), "line one\nCHANGED\n")
    git(repoPath, "add", "tracked.txt")

    const entries = await runDiff(repoPath)

    expect(entries).toEqual([
      {
        path: "tracked.txt",
        changeType: "modified",
        additions: 1,
        deletions: 1,
        originalContent: "line one\nline two",
        isBinary: false,
      },
    ])
  })

  it("reports a staged deletion with its HEAD content", async () => {
    git(repoPath, "rm", "-q", "tracked.txt")

    const entries = await runDiff(repoPath)
    const entry = entries.find((e) => e.path === "tracked.txt")

    expect(entry?.deletions).toBe(2)
    expect(entry?.originalContent).toBe("line one\nline two")
  })

  it("returns a non-ASCII path verbatim with its HEAD content", async () => {
    fs.writeFileSync(path.join(repoPath, "café.txt"), "before\n")
    git(repoPath, "add", "café.txt")
    git(repoPath, "commit", "-m", "add café")
    fs.writeFileSync(path.join(repoPath, "café.txt"), "after\n")

    for (const entries of [await runDiff(repoPath), await runDiff(repoPath, ["café.txt"])]) {
      const entry = entries.find((e) => e.path === "café.txt")
      expect(entry?.originalContent).toBe("before")
      expect(entry?.additions).toBe(1)
    }
  })

  it("falls back to the index on an unborn branch instead of failing", async () => {
    const unborn = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-gitdiff-unborn-"))
    try {
      git(unborn, "init")
      fs.writeFileSync(path.join(unborn, "staged.txt"), "a\nb\n")
      git(unborn, "add", "staged.txt")
      fs.rmSync(path.join(unborn, "staged.txt"))

      const entries = await runDiff(unborn)

      expect(entries).toEqual([
        {
          path: "staged.txt",
          changeType: "modified",
          additions: 0,
          deletions: 2,
          originalContent: undefined,
          isBinary: false,
        },
      ])
    } finally {
      fs.rmSync(unborn, { recursive: true, force: true })
    }
  })
})

describe("GitCliClientLive.status (real repo)", () => {
  let repoPath: string
  sandboxGitConfig()

  beforeEach(() => {
    repoPath = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-gitstatus-"))
    git(repoPath, "init")
    fs.writeFileSync(path.join(repoPath, "my file.txt"), "one\n")
    fs.writeFileSync(path.join(repoPath, "café.txt"), "one\n")
    fs.writeFileSync(path.join(repoPath, "old.txt"), "one\n")
    git(repoPath, "add", ".")
    git(repoPath, "commit", "-m", "initial")
  })

  afterEach(() => {
    fs.rmSync(repoPath, { recursive: true, force: true })
  })

  it("returns paths with spaces and non-ASCII characters verbatim", async () => {
    // Without -z these come back as `"my file.txt"` and `"caf\303\251.txt"`.
    fs.writeFileSync(path.join(repoPath, "my file.txt"), "two\n")
    fs.writeFileSync(path.join(repoPath, "café.txt"), "two\n")
    fs.writeFileSync(path.join(repoPath, "new file.txt"), "new\n")

    const entries = await runStatus(repoPath)

    expect(entries).toHaveLength(3)
    expect(entries).toContainEqual({ path: "my file.txt", status: "M" })
    expect(entries).toContainEqual({ path: "café.txt", status: "M" })
    expect(entries).toContainEqual({ path: "new file.txt", status: "??" })
  })

  it("reports a staged rename as the new path, with the old one in origPath", async () => {
    git(repoPath, "mv", "old.txt", "new name.txt")

    expect(await runStatus(repoPath)).toEqual([
      { path: "new name.txt", status: "R", origPath: "old.txt" },
    ])
  })

  it("reports an untracked embedded repo whose name has a space as one directory entry", async () => {
    const sub = path.join(repoPath, "my repo")
    fs.mkdirSync(sub)
    git(sub, "init")
    fs.writeFileSync(path.join(sub, "inner.txt"), "inner\n")
    git(sub, "add", "inner.txt")
    git(sub, "commit", "-m", "sub initial")

    expect(await runStatus(repoPath)).toEqual([{ path: "my repo/", status: "??" }])
  })

  it("statusOf tells the asked paths only, as written, a rename as a deletion and an addition", async () => {
    const write = (name: string, text: string) => fs.writeFileSync(path.join(repoPath, name), text)
    write("[ab].txt", "one\n")
    write("a.txt", "one\n")
    write("same.txt", "one\n")
    git(repoPath, "add", ".")
    git(repoPath, "commit", "-m", "more")
    write("my file.txt", "two\n")
    write("[ab].txt", "two\n")
    write("a.txt", "two\n")
    write("new.txt", "new\n")
    fs.rmSync(path.join(repoPath, "café.txt"))
    git(repoPath, "mv", "old.txt", "renamed.txt")
    fs.utimesSync(path.join(repoPath, "same.txt"), new Date(0), new Date(0))
    const index = fs.readFileSync(path.join(repoPath, ".git", "index"))

    const entries = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* GitClient
        return yield* client.statusOf(repoPath, [
          "[ab].txt",
          "café.txt",
          "new.txt",
          "old.txt",
          "renamed.txt",
          "same.txt",
          "never.txt",
        ])
      }).pipe(Effect.provide(layer)),
    )

    expect(entries).toHaveLength(5)
    expect(entries).toEqual(
      expect.arrayContaining([
        { path: "[ab].txt", status: "M" },
        { path: "café.txt", status: "D" },
        { path: "new.txt", status: "??" },
        { path: "old.txt", status: "D" },
        { path: "renamed.txt", status: "A" },
      ]),
    )
    expect(fs.readFileSync(path.join(repoPath, ".git", "index"))).toEqual(index)
  })
})

describe("GitCliClientLive.getInfo (real repo)", () => {
  let repoPath: string
  sandboxGitConfig()

  beforeEach(() => {
    repoPath = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-gitinfo-"))
    git(repoPath, "init")
    git(repoPath, "commit", "--allow-empty", "-m", "first")
    git(repoPath, "commit", "--allow-empty", "-m", "second")
    git(repoPath, "tag", "v1.0.0")
  })

  afterEach(() => {
    fs.rmSync(repoPath, { recursive: true, force: true })
  })

  it("reports a branch whose tip is tagged as a branch", async () => {
    expect(await runInfo(repoPath)).toMatchObject({ branch: "main", refType: "branch" })
  })

  it("reports a checked-out tag as that tag", async () => {
    git(repoPath, "checkout", "-q", "v1.0.0")
    const sha = gitOut(repoPath, "rev-parse", "HEAD").trim()

    expect(await runInfo(repoPath)).toMatchObject({
      branch: "v1.0.0",
      refType: "tag",
      commitSha: sha,
    })
  })

  it("reports a checked-out untagged commit as detached", async () => {
    const sha = gitOut(repoPath, "rev-parse", "HEAD~1").trim()
    git(repoPath, "checkout", "-q", sha)

    expect(await runInfo(repoPath)).toMatchObject({
      branch: "HEAD",
      refType: "detached",
      commitSha: sha,
    })
  })

  it("fails with noRepository when .git goes away before its last read", async () => {
    git(repoPath, "remote", "add", "origin", "https://github.com/acme/infra.git")
    const bin = path.join(repoPath, "bin")
    fs.mkdirSync(bin)
    fs.writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh\n'${Bun.which("git")}' "$@"\ncode=$?\nif [ "$2" = --abbrev-ref ]; then mv .git gone; fi\nexit $code\n`,
      { mode: 0o755 },
    )
    const saved = process.env.PATH
    process.env.PATH = [bin, saved].join(path.delimiter)
    try {
      const result = await Effect.runPromise(
        Effect.flatMap(GitClient, (client) => client.getInfo(repoPath)).pipe(
          Effect.provide(layer),
          Effect.result,
        ),
      )
      expect(result).toMatchObject(Result.fail({ _tag: "GitError", noRepository: true }))
    } finally {
      restoreEnv("PATH", saved)
    }
  })
})

describe("GitCliClientLive.getInfo on a repository with no commit yet", () => {
  let repoPath: string
  sandboxGitConfig()

  beforeEach(() => {
    repoPath = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-gitinfo-unborn-"))
    git(repoPath, "init")
  })

  afterEach(() => {
    fs.rmSync(repoPath, { recursive: true, force: true })
  })

  it("reports the branch HEAD names, with no commit", async () => {
    const info = await runInfo(repoPath)

    expect(info).toMatchObject({ branch: "main", refType: "branch" })
    expect(info.commitSha).toBeUndefined()
  })

  it("reports the origin it already has", async () => {
    git(repoPath, "remote", "add", "origin", "https://github.com/acme/infra.git")

    expect(await runInfo(repoPath)).toMatchObject({
      branch: "main",
      remoteUrl: "https://github.com/acme/infra.git",
    })
  })

  it("still fails for a folder that is not a repository", async () => {
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-gitinfo-none-"))
    const saved = process.env.GIT_CEILING_DIRECTORIES
    process.env.GIT_CEILING_DIRECTORIES = path.dirname(elsewhere)
    try {
      const result = await Effect.runPromise(
        Effect.flatMap(GitClient, (client) => client.getInfo(elsewhere)).pipe(
          Effect.provide(layer),
          Effect.result,
        ),
      )
      expect(result._tag).toBe("Failure")
      if (result._tag === "Failure") expect(result.failure).toMatchObject({ _tag: "GitError" })
    } finally {
      restoreEnv("GIT_CEILING_DIRECTORIES", saved)
      fs.rmSync(elsewhere, { recursive: true, force: true })
    }
  })
})

describe("a pull request from a repository with a commit git can't read", () => {
  let repoPath: string
  sandboxGitConfig()

  beforeEach(() => {
    repoPath = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-gitbroken-"))
    git(repoPath, "init")
    git(repoPath, "commit", "--allow-empty", "-m", "base")
    git(repoPath, "update-ref", "refs/remotes/origin/main", "HEAD")
    git(repoPath, "checkout", "-q", "-b", "topic")
  })

  afterEach(() => {
    fs.rmSync(repoPath, { recursive: true, force: true })
  })

  it("fails with git's words, not with nothing to commit", async () => {
    git(repoPath, "commit", "--allow-empty", "-m", "lost")
    const lost = gitOut(repoPath, "rev-parse", "HEAD").trim()
    git(repoPath, "commit", "--allow-empty", "-m", "tip")
    fs.rmSync(path.join(repoPath, ".git", "objects", lost.slice(0, 2), lost.slice(2)), {
      force: true,
    })

    const failure = await Effect.runPromise(
      openRequest("github", "tok", {
        owner: "acme",
        repo: "infra",
        title: "Change",
        baseBranch: "main",
        headBranch: "runbook/2",
        commitMessage: "Change",
        repoPath,
        remoteUrl: "https://github.com/acme/infra.git",
      }).pipe(
        Effect.flip,
        Effect.provide(
          Layer.mergeAll(layer, makeTestGitHubClient(), makeTestGitLabClient(), NodeFileSystemLive),
        ),
      ),
    )

    expect(failure).toBeInstanceOf(GitError)
    expect((failure as GitError).stderr).toContain(
      "git rev-list --count refs/remotes/origin/main..HEAD -- failed:",
    )
    expect((failure as GitError).stderr).toContain(`Could not read ${lost}`)
  })
})

describe("GitCliClientLive.getRemoteUrl (real repo)", () => {
  let repoPath: string
  sandboxGitConfig()

  const noOrigin = () =>
    Effect.runPromise(
      Effect.flatMap(GitClient, (client) => client.getRemoteUrl(repoPath)).pipe(
        Effect.flip,
        Effect.map(isNoOrigin),
        Effect.provide(layer),
      ),
    )

  beforeEach(() => {
    repoPath = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-gitorigin-"))
    git(repoPath, "init")
  })

  afterEach(() => {
    fs.rmSync(repoPath, { recursive: true, force: true })
  })

  it("fails as no origin where there is none, and as something else where git can't read", async () => {
    expect(await noOrigin()).toBe(true)

    fs.writeFileSync(path.join(repoPath, ".git", "config"), "[broken\n")

    expect(await noOrigin()).toBe(false)
  })
})

describe("GitCliClientLive.hasRef (real repo)", () => {
  let repoPath: string
  sandboxGitConfig()

  const has = (folder: string, ref: string) =>
    Effect.runPromise(
      Effect.flatMap(GitClient, (client) => client.hasRef(folder, ref)).pipe(
        Effect.result,
        Effect.provide(layer),
      ),
    )

  beforeEach(() => {
    repoPath = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-gitref-"))
    git(repoPath, "init")
  })

  afterEach(() => {
    fs.rmSync(repoPath, { recursive: true, force: true })
  })

  it("says whether the repository has a ref, HEAD included", async () => {
    expect(await has(repoPath, "HEAD")).toEqual(Result.succeed(false))

    git(repoPath, "commit", "--allow-empty", "-m", "first")

    expect(await has(repoPath, "HEAD")).toEqual(Result.succeed(true))
    expect(await has(repoPath, "refs/heads/main")).toEqual(Result.succeed(true))
    expect(await has(repoPath, "refs/remotes/origin/main")).toEqual(Result.succeed(false))
  })

  it("fails, not says no, when git can't answer", async () => {
    fs.writeFileSync(path.join(repoPath, ".git", "config"), "[broken\n")

    expect(Result.isFailure(await has(repoPath, "HEAD"))).toBe(true)
  })
})

describe("GitCliClientLive.getCurrentBranch (real repo)", () => {
  let repoPath: string
  sandboxGitConfig()

  const runCurrentBranch = (folder: string) =>
    Effect.runPromise(
      Effect.flatMap(GitClient, (client) => client.getCurrentBranch(folder)).pipe(
        Effect.provide(layer),
      ),
    )

  beforeEach(() => {
    repoPath = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-gitbranch-"))
    git(repoPath, "init")
  })

  afterEach(() => {
    fs.rmSync(repoPath, { recursive: true, force: true })
  })

  it("names the branch checked out", async () => {
    git(repoPath, "commit", "--allow-empty", "-m", "first")
    git(repoPath, "checkout", "-q", "-b", "feature/x")

    expect(await runCurrentBranch(repoPath)).toBe("feature/x")
  })

  it("says HEAD when HEAD is detached", async () => {
    git(repoPath, "commit", "--allow-empty", "-m", "first")
    git(repoPath, "checkout", "-q", "--detach")

    expect(await runCurrentBranch(repoPath)).toBe("HEAD")
  })

  it("names the branch HEAD names in a repository with no commit yet", async () => {
    expect(await runCurrentBranch(repoPath)).toBe("main")

    git(repoPath, "checkout", "-q", "-b", "feature/x")
    expect(await runCurrentBranch(repoPath)).toBe("feature/x")
  })

  it("fails, not names a branch, for a folder that isn't a repository, and for one git can't run in", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-gitbranch-none-")))
    const saved = process.env.GIT_CEILING_DIRECTORIES
    process.env.GIT_CEILING_DIRECTORIES = path.dirname(root)
    try {
      const failureIn = (folder: string) =>
        Effect.runPromise(
          Effect.flatMap(GitClient, (client) => client.getCurrentBranch(folder)).pipe(
            Effect.flip,
            Effect.provide(layer),
          ),
        )
      expect(await failureIn(root)).toMatchObject({ _tag: "GitError", exitCode: 128 })
      expect(await failureIn(path.join(root, "missing"))).toMatchObject({ _tag: "SpawnError" })
    } finally {
      restoreEnv("GIT_CEILING_DIRECTORIES", saved)
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("deleteBranch of the branch a repository with no commit yet is on", () => {
  let repoPath: string
  sandboxGitConfig()

  beforeEach(() => {
    repoPath = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-gitdelete-"))
    git(repoPath, "init")
    git(repoPath, "checkout", "-q", "-b", "feature/x")
  })

  afterEach(() => {
    fs.rmSync(repoPath, { recursive: true, force: true })
  })

  it("refuses it as the branch checked out, in Runbooks' words, not git's about a worktree", async () => {
    const outcome = await Effect.runPromise(
      deleteBranch(repoPath, "feature/x").pipe(Effect.provide(layer), Effect.result),
    )

    expect(outcome._tag).toBe("Failure")
    const failure = outcome._tag === "Failure" ? outcome.failure : undefined
    expect(failure).toBeInstanceOf(GitError)
    expect(failure instanceof GitError ? failure.stderr : undefined).toBe(
      "Cannot delete branch feature/x because it is currently checked out",
    )
  })
})

describe("GitCliClientLive.hasLocalBranch (real repo)", () => {
  let root: string
  let work: string
  let savedCeiling: string | undefined
  sandboxGitConfig()

  const spawned: Array<{ args: ReadonlyArray<string>; env: SpawnOptions["env"] }> = []
  const recording = GitCliClientLive.pipe(
    Layer.provide(
      Layer.effect(
        ProcessSpawner,
        Effect.gen(function* () {
          const inner = yield* ProcessSpawner
          return {
            spawn: (command: string, args: string[], options?: SpawnOptions) => {
              spawned.push({ args, env: options?.env })
              return inner.spawn(command, args, options)
            },
          }
        }),
      ).pipe(Layer.provide(ChildProcessSpawnerLive)),
    ),
  )
  const run = <A>(program: (git: GitClientShape) => Effect.Effect<A, unknown>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        return yield* program(yield* GitClient)
      }).pipe(Effect.provide(recording), Effect.result),
    )

  beforeEach(() => {
    spawned.length = 0
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-gitqueries-")))
    savedCeiling = process.env.GIT_CEILING_DIRECTORIES
    process.env.GIT_CEILING_DIRECTORIES = root
    const origin = path.join(root, "origin.git")
    const seed = path.join(root, "seed")
    git(root, "init", "--bare", origin)
    git(root, "clone", origin, seed)
    git(seed, "commit", "--allow-empty", "-m", "first")
    git(seed, "push", "origin", "main", "main:feature")
    work = path.join(root, "work")
    git(root, "clone", origin, work)
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
    restoreEnv("GIT_CEILING_DIRECTORIES", savedCeiling)
  })

  it("hasLocalBranch says whether a local branch has the name, not a branch of origin's", async () => {
    expect(await run((g) => g.hasLocalBranch(work, "main"))).toEqual(Result.succeed(true))
    expect(await run((g) => g.hasLocalBranch(work, "feature"))).toEqual(Result.succeed(false))
    expect(await run((g) => g.hasLocalBranch(work, "nope"))).toEqual(Result.succeed(false))
  })

  it("fails, not answers, for a directory that isn't a repository", async () => {
    const plain = path.join(root, "plain")
    fs.mkdirSync(plain)
    for (const result of [await run((g) => g.hasLocalBranch(plain, "main"))]) {
      expect(result._tag).toBe("Failure")
      if (result._tag === "Failure") {
        expect(result.failure).toBeInstanceOf(GitError)
        expect((result.failure as GitError).exitCode).toBe(128)
      }
    }
  })

  it("fails with the version check's failure, naming the file, for a config git can't read", async () => {
    const global = path.join(root, "global.gitconfig")
    process.env.GIT_CONFIG_GLOBAL = global
    fs.writeFileSync(global, "[runbooks\n")
    expect(await run((g) => g.getCurrentBranch(work))).toEqual(
      Result.fail(
        new GitError({
          command: "git --version",
          stderr: `Runbooks could not read the version of the git it found: fatal: bad config line 1 in file ${global}.`,
          exitCode: 1,
          stoppedByRunbooks: true,
        }),
      ),
    )
  })

  it("fails with git's words, not noRepository, when its config gets a bad line after a good call", async () => {
    const global = path.join(root, "global.gitconfig")
    process.env.GIT_CONFIG_GLOBAL = global
    fs.writeFileSync(global, "")
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* GitClient
        yield* client.getCurrentBranch(work)
        fs.writeFileSync(global, "[runbooks\n")
        return yield* Effect.result(client.getCurrentBranch(work))
      }).pipe(Effect.provide(layer)),
    )
    expect(result).toEqual(
      Result.fail(
        new GitError({
          command: "git config --list",
          stderr: `fatal: bad config line 1 in file ${global}`,
          exitCode: 128,
        }),
      ),
    )
  })

  it(`environmentIn stops a listing of settings of more than ${COLLECTED_OUTPUT_BOUNDS.chars} characters with a GitError`, async () => {
    const global = path.join(root, "global.gitconfig")
    fs.writeFileSync(
      global,
      `[runbooks]\n\tprobed = ${"x".repeat(COLLECTED_OUTPUT_BOUNDS.chars + 1)}\n`,
    )
    const env = {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: global,
      GIT_CONFIG_NOSYSTEM: "1",
    }
    expect(await run((g) => g.environmentIn(work, env))).toEqual(
      Result.fail(
        new GitError({
          command: "git config --list",
          stderr: "Runbooks stopped git config --list: it printed more than 4,194,304 characters.",
          exitCode: 1,
          stoppedByRunbooks: true,
        }),
      ),
    )
  })

  it("listRemoteRefs names a remote's branches and tags, and nothing else it holds", async () => {
    const seed = path.join(root, "seed")
    git(seed, "tag", "v1.0.0")
    git(seed, "push", "origin", "v1.0.0", "main:release/v1.2", "main:refs/pull/7/head")
    const listed = await run((g) => g.listRemoteRefs(`file://${path.join(root, "origin.git")}`))
    expect(listed._tag).toBe("Success")
    if (listed._tag === "Success")
      expect([...listed.success].sort()).toEqual(["feature", "main", "release/v1.2", "v1.0.0"])
    expect(spawned.map(({ args }) => args[0])).toEqual(["--version", "config", "ls-remote"])
  })

  it("listRemoteRefs fails with git's stderr for a remote that isn't there", async () => {
    const listed = await run((g) => g.listRemoteRefs(`file://${path.join(root, "missing.git")}`))
    expect(listed._tag).toBe("Failure")
    if (listed._tag === "Failure") {
      expect(listed.failure).toBeInstanceOf(GitError)
      expect((listed.failure as GitError).stderr).toContain(
        "does not appear to be a git repository",
      )
      expect((listed.failure as GitError).stoppedByRunbooks).toBeUndefined()
    }
  })

  it("runs git with the app's environment through gitSpawnEnvIn, as every command does", async () => {
    await run((g) => g.hasLocalBranch(work, "main"))
    const queries = spawned.filter(({ args }) => args[0] === "rev-parse")
    expect(queries.map(({ args }) => args.slice(0, 2))).toEqual([
      ["rev-parse", "--resolve-git-dir"],
      ["rev-parse", "--verify"],
    ])
    for (const { env } of queries) {
      expect(env?.["GIT_TERMINAL_PROMPT"]).toBe("0")
      expect(Number(env?.["GIT_CONFIG_COUNT"])).toBeGreaterThan(0)
      expect(Object.keys(env ?? {}).filter((key) => /TOKEN/.test(key))).toEqual(
        Object.keys(process.env).filter((key) => /TOKEN/.test(key)),
      )
    }
  })
})

describe("GitCliClientLive.checkIgnored (real repo)", () => {
  let repoPath: string
  sandboxGitConfig()

  beforeEach(() => {
    repoPath = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-gitignore-"))
    git(repoPath, "init")
    fs.writeFileSync(path.join(repoPath, ".gitignore"), "*.log\n")
  })

  afterEach(() => {
    fs.rmSync(repoPath, { recursive: true, force: true })
  })

  it("matches ignored paths with non-ASCII characters", async () => {
    // Without -z git prints `"caf\303\251.log"`, which never matches the input.
    const ignored = await runCheckIgnored(repoPath, ["café.log", "notes.txt", "my debug.log"])

    expect([...ignored].sort()).toEqual(["café.log", "my debug.log"])
  })
})

describe("GitCliClientLive.stageAll (real repo)", () => {
  let repoPath: string

  beforeEach(() => {
    repoPath = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-gitstage-"))
    git(repoPath, "init")
    fs.writeFileSync(path.join(repoPath, "normal.txt"), "hello\n")
    const sub = path.join(repoPath, "sub")
    fs.mkdirSync(sub)
    git(sub, "init")
    fs.writeFileSync(path.join(sub, "inner.txt"), "inner\n")
    git(sub, "add", "inner.txt")
    git(sub, "commit", "-m", "sub initial")
  })

  afterEach(() => {
    fs.rmSync(repoPath, { recursive: true, force: true })
  })

  it("excludes an embedded repo from the index while staging the rest", async () => {
    await runStageAll(repoPath, ["sub"])

    const staged = gitOut(repoPath, "ls-files", "--stage")
    expect(staged).toContain("normal.txt")
    expect(staged).not.toContain("160000")
    expect(staged).not.toContain("sub")
  })

  it("excludes a folder by its name as written, not as a pattern", async () => {
    for (const file of ["[ab]/left-out.txt", "a", "b/kept.txt"]) {
      fs.mkdirSync(path.dirname(path.join(repoPath, file)), { recursive: true })
      fs.writeFileSync(path.join(repoPath, file), "x\n")
    }

    await runStageAll(repoPath, ["[ab]", "sub"])

    const staged = gitOut(repoPath, "ls-files").trim().split("\n")
    expect(staged).toEqual(["a", "b/kept.txt", "normal.txt"])
  })

  it("without excludes, stages the embedded repo as a gitlink (control)", async () => {
    await runStageAll(repoPath, [])

    const staged = gitOut(repoPath, "ls-files", "--stage")
    expect(staged).toContain("normal.txt")
    expect(staged).toContain("160000")
    expect(staged).toContain("sub")
  })
})

describe("GitCliClientLive.stageAll in a sparse checkout (real repo)", () => {
  const SANDBOX_VARS = [
    "HOME",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_KEY_0",
    "GIT_CONFIG_VALUE_0",
  ] as const
  const savedEnv: Record<string, string | undefined> = {}
  let root: string
  let work: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-gitsparse-"))
    for (const key of SANDBOX_VARS) savedEnv[key] = process.env[key]
    fs.mkdirSync(path.join(root, "home"))
    process.env.HOME = path.join(root, "home")
    process.env.GIT_CONFIG_GLOBAL = "/dev/null"
    process.env.GIT_CONFIG_SYSTEM = "/dev/null"

    const origin = path.join(root, "origin")
    for (const dir of ["vpc", "eks", "rds"]) {
      fs.mkdirSync(path.join(origin, "modules", dir), { recursive: true })
      fs.writeFileSync(path.join(origin, "modules", dir, "main.tf"), `# ${dir}\n`)
    }
    fs.symlinkSync("main.tf", path.join(origin, "modules", "eks", "current"))
    git(origin, "init")
    git(origin, "config", "uploadpack.allowFilter", "true")
    git(origin, "add", ".")
    git(origin, "commit", "-m", "initial")

    work = path.join(root, "work")
    const steps = Result.getOrThrow(
      buildCloneSteps(`file://${origin}`, work, { repoPath: "modules/vpc" }),
    )
    for (const step of steps) git(root, ...step.args)

    fs.mkdirSync(path.join(work, "modules", "eks"), { recursive: true })
    fs.writeFileSync(path.join(work, "modules", "eks", "main.tf"), "# eks, edited\n")
    fs.mkdirSync(path.join(work, "live"))
    fs.writeFileSync(path.join(work, "live", "new.hcl"), "new\n")
    fs.writeFileSync(path.join(work, "modules", "vpc", "new.tf"), "new\n")
  })

  afterEach(() => {
    for (const key of SANDBOX_VARS) restoreEnv(key, savedEnv[key])
    fs.rmSync(root, { recursive: true, force: true })
  })

  const staged = () => gitOut(work, "diff", "--cached", "--name-status").trim().split("\n").sort()
  const EVERY_CHANGE = ["A\tlive/new.hcl", "A\tmodules/vpc/new.tf", "M\tmodules/eks/main.tf"]

  it("stages every file a block wrote, inside the sparse checkout or not", async () => {
    await runStageAll(work)
    expect(staged()).toEqual(EVERY_CHANGE)
  })

  it("stages them all when embedded repos are excluded too", async () => {
    await runStageAll(work, ["vendor/lib"])
    expect(staged()).toEqual(EVERY_CHANGE)
  })

  it("stages an edit outside the cone whose skip-worktree bit the user's sparse.expectFilesOutsideOfPatterns keeps", async () => {
    process.env.GIT_CONFIG_COUNT = "1"
    process.env.GIT_CONFIG_KEY_0 = "sparse.expectFilesOutsideOfPatterns"
    process.env.GIT_CONFIG_VALUE_0 = "true"
    const flags = () =>
      gitOut(work, "ls-files", "-t", "--", "modules/eks/main.tf", "modules/rds/main.tf")
    expect(flags()).toBe("S modules/eks/main.tf\nS modules/rds/main.tf\n")

    await runStageAll(work)

    expect(staged()).toEqual(EVERY_CHANGE)
    expect(flags()).toBe("H modules/eks/main.tf\nS modules/rds/main.tf\n")
  })

  const keepSkipWorktreeBits = () => {
    process.env.GIT_CONFIG_COUNT = "1"
    process.env.GIT_CONFIG_KEY_0 = "sparse.expectFilesOutsideOfPatterns"
    process.env.GIT_CONFIG_VALUE_0 = "true"
  }

  it("stages a link outside the cone that a block pointed elsewhere", async () => {
    keepSkipWorktreeBits()
    const current = path.join(work, "modules", "eks", "current")
    fs.symlinkSync("v2.tf", current)
    expect(gitOut(work, "ls-files", "-t", "--", "modules/eks/current")).toBe(
      "S modules/eks/current\n",
    )

    await runStageAll(work)

    expect(staged()).toEqual([...EVERY_CHANGE, "M\tmodules/eks/current"].sort())
    expect(gitOut(work, "diff", "--cached", "--", "modules/eks/current")).toContain("+v2.tf")
  })
})

describe("GitCliClientLive's sparse clone (real repo)", () => {
  let root: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-gitcone-"))
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it("checks out a repo path in cone mode, with the files at the top, though the user's config turns cone mode off", async () => {
    const origin = path.join(root, "origin")
    for (const dir of ["vpc", "dns"]) {
      fs.mkdirSync(path.join(origin, "modules", dir), { recursive: true })
      fs.writeFileSync(path.join(origin, "modules", dir, "main.tf"), `# ${dir}\n`)
    }
    fs.writeFileSync(path.join(origin, "README.md"), "top\n")
    git(origin, "init")
    git(origin, "config", "uploadpack.allowFilter", "true")
    git(origin, "add", ".")
    git(origin, "commit", "-m", "initial")
    const global = path.join(root, "gitconfig")
    fs.writeFileSync(global, "[core]\n\tsparseCheckout = true\n\tsparseCheckoutCone = false\n")
    const work = path.join(root, "work")
    const steps = Result.getOrThrow(
      buildCloneSteps(`file://${origin}`, work, { repoPath: "modules/vpc" }),
    )

    const exits = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* GitClient
        const env = yield* client.environment({
          PATH: process.env.PATH,
          HOME: root,
          GIT_CONFIG_GLOBAL: global,
          GIT_CONFIG_NOSYSTEM: "1",
        })
        const codes: number[] = []
        for (const step of steps)
          codes.push(
            yield* Effect.scoped(
              Effect.flatMap(client.start(step.args, env), (proc) =>
                Effect.andThen(Stream.runDrain(proc.output), proc.exitCode),
              ),
            ),
          )
        return codes
      }).pipe(Effect.provide(layer)),
    )

    expect(exits).toEqual(steps.map(() => 0))
    expect(
      fs
        .readdirSync(work, { recursive: true, encoding: "utf8" })
        .filter((file) => !file.startsWith(".git") && fs.statSync(path.join(work, file)).isFile())
        .sort(),
    ).toEqual(["README.md", path.join("modules", "vpc", "main.tf")])
    expect(gitOut(work, "config", "core.sparseCheckoutCone").trim()).toBe("true")
  })
})

describe("GitCliClientLive option-like branch names (real repo)", () => {
  let root: string
  let work: string
  let marker: string
  let savedConfigGlobal: string | undefined
  let savedConfigSystem: string | undefined

  const run = <A, E>(program: (git: GitClientShape) => Effect.Effect<A, E>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        return yield* program(yield* GitClient)
      }).pipe(Effect.provide(layer), Effect.result),
    )

  beforeEach(() => {
    savedConfigGlobal = process.env.GIT_CONFIG_GLOBAL
    savedConfigSystem = process.env.GIT_CONFIG_SYSTEM
    process.env.GIT_CONFIG_GLOBAL = "/dev/null"
    process.env.GIT_CONFIG_SYSTEM = "/dev/null"

    root = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-gitopts-"))
    marker = path.join(root, "pwned")
    const origin = path.join(root, "origin.git")
    git(root, "init", "--bare", origin)
    work = path.join(root, "work")
    git(root, "clone", origin, work)
    git(work, "commit", "--allow-empty", "-m", "initial")
    git(work, "push", "-u", "origin", "main")
    git(work, "commit", "--allow-empty", "-m", "second")
  })

  afterEach(() => {
    restoreEnv("GIT_CONFIG_GLOBAL", savedConfigGlobal)
    restoreEnv("GIT_CONFIG_SYSTEM", savedConfigSystem)
    fs.rmSync(root, { recursive: true, force: true })
  })

  it("push takes an option-like branch as a refspec and never runs it", async () => {
    const branch = `--receive-pack=touch ${marker}; git-receive-pack`

    const result = await run((g) => g.push(work, "origin", branch, { setUpstream: true }))

    if (result._tag !== "Failure" || !(result.failure instanceof GitError)) {
      throw new Error("expected the push to fail with a GitError")
    }
    expect(result.failure.stderr).toContain("invalid refspec")
    expect(fs.existsSync(marker)).toBe(false)
    expect(gitOut(work, "rev-parse", "origin/main")).toBe(gitOut(work, "rev-parse", "HEAD~1"))
  })

  it("deleteBranch deletes the branch it is given, even one named like an option", async () => {
    git(work, "update-ref", "refs/heads/-D", "HEAD")

    const result = await run((g) => g.deleteBranch(work, "-D"))

    expect(result._tag).toBe("Success")
    expect(gitOut(work, "for-each-ref", "refs/heads/-D")).toBe("")
  })
})

describe("GitCliClientLive.commit (real repo)", () => {
  let repoPath: string
  let savedConfigGlobal: string | undefined
  let savedConfigSystem: string | undefined

  beforeEach(() => {
    savedConfigGlobal = process.env.GIT_CONFIG_GLOBAL
    savedConfigSystem = process.env.GIT_CONFIG_SYSTEM
    process.env.GIT_CONFIG_GLOBAL = "/dev/null"
    process.env.GIT_CONFIG_SYSTEM = "/dev/null"

    repoPath = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-gitcommit-"))
    git(repoPath, "init")
    fs.writeFileSync(path.join(repoPath, "tracked.txt"), "one\n")
    git(repoPath, "add", "tracked.txt")
    git(repoPath, "commit", "-m", "initial")
  })

  afterEach(() => {
    fs.rmSync(repoPath, { recursive: true, force: true })
    restoreEnv("GIT_CONFIG_GLOBAL", savedConfigGlobal)
    restoreEnv("GIT_CONFIG_SYSTEM", savedConfigSystem)
  })

  it("surfaces git's stdout reason when there is nothing to commit (exit 1)", async () => {
    // `git commit` with a clean tree exits 1 and prints "nothing to commit" to stdout, not stderr.
    const result = await runCommitResult(repoPath, "[skip ci] no-op commit", {
      author: TEST_AUTHOR,
    })

    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure") {
      const gitErr = result.failure as GitError
      expect(gitErr.exitCode).not.toBe(0)
      expect(gitErr.stderr.toLowerCase()).toContain("nothing to commit")
      expect(gitErr.command.startsWith("git commit")).toBe(true)
      expect(gitErr.command).not.toContain("authed@example.com")
    }
  })

  it("commits as the fallback author when the repo has no configured identity", async () => {
    fs.writeFileSync(path.join(repoPath, "tracked.txt"), "one\ntwo\n")
    await runStageAll(repoPath, [])

    const result = await runCommitResult(repoPath, "add line two", {
      author: TEST_AUTHOR,
    })

    expect(result._tag).toBe("Success")
    expect(gitOut(repoPath, "log", "--oneline")).toContain("add line two")
    expect(gitOut(repoPath, "log", "-1", "--format=%an <%ae>").trim()).toBe(
      "Authed User <authed@example.com>",
    )
  })

  it("respects the repo's configured identity over the fallback author", async () => {
    git(repoPath, "config", "user.name", "Local Dev")
    git(repoPath, "config", "user.email", "local@example.com")
    fs.writeFileSync(path.join(repoPath, "tracked.txt"), "one\ntwo\n")
    await runStageAll(repoPath, [])

    const result = await runCommitResult(repoPath, "respect local identity", {
      author: TEST_AUTHOR,
    })

    expect(result._tag).toBe("Success")
    expect(gitOut(repoPath, "log", "-1", "--format=%an <%ae>").trim()).toBe(
      "Local Dev <local@example.com>",
    )
  })

  it("fails with 'author identity unknown' when no identity and no fallback author", async () => {
    // useConfigOnly disables git's gecos-based auto-detection so the failure is the same on dev machines too.
    git(repoPath, "config", "user.useConfigOnly", "true")
    fs.writeFileSync(path.join(repoPath, "tracked.txt"), "one\ntwo\n")
    await runStageAll(repoPath, [])

    const result = await runCommitResult(repoPath, "no identity available")

    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure") {
      expect((result.failure as GitError).stderr.toLowerCase()).toContain("author identity unknown")
    }
  })

  it("leaves the message out of the command of a commit that a hook refuses, printing nothing", async () => {
    const hooks = path.join(repoPath, "hooks")
    fs.mkdirSync(hooks)
    fs.writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    const config = path.join(hooks, "gitconfig")
    fs.writeFileSync(config, `[core]\n\thooksPath = ${hooks}\n`)
    process.env.GIT_CONFIG_GLOBAL = config

    const result = await runCommitResult(repoPath, "Rotate fake-db-password-61c2", {
      allowEmpty: true,
      author: TEST_AUTHOR,
    })

    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      const { command, stderr, exitCode } = result.failure as GitError
      expect({ command, stderr, exitCode }).toEqual({
        command: "git commit -m … --allow-empty",
        stderr: "",
        exitCode: 1,
      })
    }
  })
})

describe("GitCliClientLive.cloneSimple (real git)", () => {
  let tmp: string

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-gitclone-"))
    fs.mkdirSync(path.join(tmp, "src"))
    fs.mkdirSync(path.join(tmp, "work"))
    git(path.join(tmp, "src"), "init")
    git(path.join(tmp, "src"), "commit", "--allow-empty", "-m", "initial")
  })

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it("never lets a clone's URL act as a git option", async () => {
    const marker = path.join(tmp, "upload-pack-ran")
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* GitClient
        return yield* client.cloneSimple(
          `--upload-pack=touch ${marker};`,
          `file://${path.join(tmp, "src")}`,
          { repoPath: path.join(tmp, "work") },
        )
      }).pipe(Effect.provide(layer), Effect.result),
    )

    expect(result._tag).toBe("Failure")
    expect(fs.existsSync(marker)).toBe(false)
  })
})

describe("GitCliClientLive ssh command (real git)", () => {
  const ENV_KEYS = ["GIT_SSH_COMMAND", "GIT_SSH", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"]
  const SSH_OPTIONS =
    "-o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=30 -o ServerAliveInterval=15 -o ServerAliveCountMax=2"
  const saved = new Map<string, string | undefined>()
  let tmp: string
  let sshLog: string
  let fakeSsh: string

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      saved.set(key, process.env[key])
      delete process.env[key]
    }
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-gitssh-"))
    process.env.GIT_CONFIG_GLOBAL = path.join(tmp, "gitconfig")
    process.env.GIT_CONFIG_SYSTEM = "/dev/null"
    // Named `ssh` so git treats the stand-in as OpenSSH.
    sshLog = path.join(tmp, "ssh-args.log")
    fakeSsh = path.join(tmp, "ssh")
    fs.writeFileSync(fakeSsh, `#!/bin/sh\necho "$*" >> '${sshLog}'\nexit 255\n`, { mode: 0o755 })
  })

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
    for (const key of ENV_KEYS) restoreEnv(key, saved.get(key))
  })

  it("pushes with the user's core.sshCommand, in batch mode, never the repo's own", async () => {
    const repoPath = path.join(tmp, "repo")
    fs.mkdirSync(repoPath)
    git(repoPath, "init")
    git(repoPath, "commit", "--allow-empty", "-m", "initial")
    git(repoPath, "remote", "add", "origin", "git@example.invalid:o/r.git")
    git(repoPath, "config", "core.sshCommand", "planted-ssh")
    fs.writeFileSync(
      process.env.GIT_CONFIG_GLOBAL!,
      `[core]\n\tsshCommand = '${fakeSsh}' -i /keys/id_work\n`,
    )

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* GitClient
        return yield* client.push(repoPath, "origin", "main")
      }).pipe(Effect.provide(layer), Effect.result),
    )

    expect(result._tag).toBe("Failure")
    const args = fs.readFileSync(sshLog, "utf8")
    expect(args).toContain(`-i /keys/id_work ${SSH_OPTIONS}`)
    expect(args).toContain("git-receive-pack")
  })

  it("clones with the global core.sshCommand, in batch mode", async () => {
    fs.writeFileSync(
      process.env.GIT_CONFIG_GLOBAL!,
      `[core]\n\tsshCommand = '${fakeSsh}' -i /keys/id_work\n`,
    )
    const work = path.join(tmp, "work")
    fs.mkdirSync(work)

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* GitClient
        return yield* client.cloneSimple("git@example.invalid:o/r.git", path.join(work, "r"), {
          repoPath: work,
        })
      }).pipe(Effect.provide(layer), Effect.result),
    )

    expect(result._tag).toBe("Failure")
    const args = fs.readFileSync(sshLog, "utf8")
    expect(args).toContain(`-i /keys/id_work ${SSH_OPTIONS}`)
    expect(args).toContain("git-upload-pack")
  })
})

describe("GitCliClientLive, interrupted (real git)", () => {
  const ENV_KEYS = ["GIT_SSH_COMMAND", "GIT_SSH", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "PATH"]
  const saved = new Map<string, string | undefined>()
  let tmp: string

  beforeEach(() => {
    for (const key of ENV_KEYS) saved.set(key, process.env[key])
    delete process.env.GIT_SSH_COMMAND
    delete process.env.GIT_SSH
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-gitstop-"))
    process.env.GIT_CONFIG_GLOBAL = path.join(tmp, "gitconfig")
    process.env.GIT_CONFIG_SYSTEM = "/dev/null"
  })

  afterEach(() => {
    for (const key of ENV_KEYS) restoreEnv(key, saved.get(key))
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  const interruptOnceStarted = async (
    op: (client: GitClientShape) => Effect.Effect<unknown, unknown>,
    stuck: StuckCommand,
    parentToo: boolean,
  ) => {
    const fiber = Effect.runFork(
      Effect.gen(function* () {
        return yield* op(yield* GitClient)
      }).pipe(Effect.provide(layer)),
    )
    const { pid, parent } = await stuck.started()
    await Effect.runPromise(Fiber.interrupt(fiber))
    return stopsWithin(parentToo ? [pid, parent] : [pid], STOP_WAIT_MS)
  }

  it("stops the git and the ssh of a clone", async () => {
    const ssh = writeStuckCommand(tmp, "ssh")
    fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL!, `[core]\n\tsshCommand = '${ssh.command}'\n`)
    const work = path.join(tmp, "work")
    fs.mkdirSync(work)

    const stopped = await interruptOnceStarted(
      (client) =>
        client.cloneSimple("git@example.invalid:o/r.git", path.join(work, "r"), { repoPath: work }),
      ssh,
      true,
    )
    expect(stopped).toBe(true)
  }, 30_000)

  it("stops the git of a status read and of an ignore check", async () => {
    const bin = path.join(tmp, "bin")
    fs.mkdirSync(bin)
    const stuckGit = writeStuckCommand(bin, "git")
    process.env.PATH = `${bin}${path.delimiter}${saved.get("PATH") ?? ""}`

    expect(await interruptOnceStarted((client) => client.status(tmp), stuckGit, false)).toBe(true)
    fs.rmSync(path.join(bin, "git.pids"))
    expect(
      await interruptOnceStarted((client) => client.checkIgnored(tmp, ["a"]), stuckGit, false),
    ).toBe(true)
  }, 30_000)
})

describe("GitCliClientLive's git version", () => {
  let tmp: string
  let home: string

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-git-version-"))
    home = path.join(tmp, "home")
    fs.mkdirSync(home)
  })

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  /** A git in a folder of its own that answers `--version` by running `answer`, writes down each call, and answers the rest with nothing. */
  const fakeGit = (name: string, answer: string) => {
    const bin = path.join(tmp, name)
    fs.mkdirSync(bin)
    const log = path.join(bin, "calls")
    fs.writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh\necho "$*" >> '${log}'\nif [ "$1" = --version ]; then ${answer}; fi\nexit 0\n`,
      { mode: 0o755 },
    )
    return {
      path: [bin, "/usr/bin", "/bin"].join(path.delimiter),
      calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []),
    }
  }

  const printing = (version: string) => fakeGit(version, `echo 'git version ${version}'`)

  const withClient = <A, E>(
    pathVar: string,
    use: (client: GitClientShape) => Effect.Effect<A, E>,
  ) =>
    Effect.runPromise(
      Effect.gen(function* () {
        return yield* use(yield* GitClient)
      }).pipe(
        Effect.provide(
          gitCliClient.pipe(
            Layer.provide(
              Layer.mergeAll(
                ChildProcessSpawnerLive,
                NodeFileSystemLive,
                makeTestEnvironment({ PATH: pathVar, HOME: home }, process.platform),
              ),
            ),
          ),
        ),
      ),
    )

  const start = (client: GitClientShape, pathVar: string, subcommand: string) =>
    Effect.scoped(
      Effect.flatMap(client.environment({ PATH: pathVar, HOME: home }), (env) =>
        Effect.flatMap(client.start([subcommand], env), (proc) => proc.exitCode),
      ),
    )

  const stderrOf = (result: Result.Result<unknown, unknown>) =>
    Result.isFailure(result) && result.failure instanceof GitError
      ? result.failure.stderr
      : `not a GitError: ${String(result)}`

  it.each(["2.37.9", "2.37.3", "2.30.0"])(
    "refuses Git %s with the version it found, before any other git runs",
    async (version) => {
      const old = printing(version)
      const result = await withClient(old.path, (client) => Effect.result(client.status(tmp)))
      expect(stderrOf(result)).toBe(
        `Runbooks needs Git 2.38 or later, and found Git ${version}. Update Git and try again.`,
      )
      expect(old.calls()).toEqual(["--version"])
    },
  )

  it("refuses a git whose version it can't read, or whose --version fails, with what it said, before any other git runs", async () => {
    const unknown = fakeGit("unknown", "echo 'git: unknown version'")
    const failing = fakeGit(
      "failing",
      "echo 'fatal: bad config line 1 in file /home/me/.gitconfig' >&2; exit 128",
    )
    const results = {
      unknown: stderrOf(
        await withClient(unknown.path, (client) => Effect.result(client.status(tmp))),
      ),
      failing: stderrOf(
        await withClient(failing.path, (client) => Effect.result(client.status(tmp))),
      ),
    }
    expect(results).toEqual({
      unknown:
        "Runbooks needs Git 2.38 or later, and could not read the version of the git it found.",
      failing:
        "Runbooks could not read the version of the git it found: fatal: bad config line 1 in file /home/me/.gitconfig.",
    })
    expect([unknown.calls(), failing.calls()]).toEqual([["--version"], ["--version"]])
  })

  const question = "git rev-parse --resolve-git-dir .git"
  const unreadable = "fatal: Unable to read current working directory: Operation not permitted"
  const noRepository = {
    command: question,
    stderr: "fatal: not a git repository",
    exitCode: 128,
    noRepository: true,
  } as const

  it.each([
    {
      name: "the question ends with 69",
      asked: "echo 'license not accepted' >&2; exit 69",
      expected: { command: question, stderr: "license not accepted", exitCode: 69 },
    },
    {
      name: "the question ends with 137",
      asked: "exit 137",
      expected: { command: question, stderr: "", exitCode: 137 },
    },
    {
      name: "git stops working after a good call",
      versionAgain: "exit 69",
      asked: "echo 'bad config' >&2; exit 128",
      expected: { command: question, stderr: "bad config", exitCode: 128 },
    },
    {
      name: "git may not read the folder",
      asked: `echo "fatal: not a gitdir '.git'" >&2; exit 128`,
      searched: `echo '${unreadable}' >&2; exit 128`,
      expected: { command: "git rev-parse --git-dir", stderr: unreadable, exitCode: 128 },
    },
    {
      name: "the folder holds no repository",
      asked: `echo "fatal: not a gitdir '.git'" >&2; exit 128`,
      searched: "echo 'fatal: not a git repository' >&2; exit 128",
      expected: noRepository,
    },
    {
      name: "a command fails in a folder with no repository",
      command: "echo 'bad config' >&2; exit 128",
      asked: `echo "fatal: not a gitdir '.git'" >&2; exit 128`,
      searched: "echo 'bad config' >&2; exit 128",
      expected: noRepository,
    },
    {
      name: "a .git file names a repository that is gone, and git says 'fatal: gitfile does not point to a valid repository: .git'",
      dotGit: "gitdir: /gone/.git/worktrees/infra\n",
      command: "echo 'fatal: gitfile does not point to a valid repository: .git' >&2; exit 128",
      asked: "echo 'fatal: gitfile does not point to a valid repository: .git' >&2; exit 128",
      expected: {
        command: question,
        stderr: "fatal: gitfile does not point to a valid repository: .git",
        exitCode: 128,
      },
    },
    {
      name: "a .git file names a repository that is gone, and git says 'Schwerwiegend: Kein Git-Repository: /weg/.git/worktrees/infra'",
      dotGit: "gitdir: /gone/.git/worktrees/infra\n",
      command: "echo 'Schwerwiegend: Kein Git-Repository: /weg/.git/worktrees/infra' >&2; exit 128",
      asked: "echo 'Schwerwiegend: Kein Git-Repository: /weg/.git/worktrees/infra' >&2; exit 128",
      expected: {
        command: "git config --list",
        stderr: "Schwerwiegend: Kein Git-Repository: /weg/.git/worktrees/infra",
        exitCode: 128,
      },
    },
  ])(
    "answers noRepository only for a folder with none: $name",
    async ({ dotGit, versionAgain = ":", command = ":", asked, searched = ":", expected }) => {
      if (dotGit !== undefined) fs.writeFileSync(path.join(tmp, ".git"), dotGit)
      const bin = path.join(tmp, "asked")
      fs.mkdirSync(bin)
      const seen = path.join(bin, "seen")
      fs.writeFileSync(
        path.join(bin, "git"),
        `#!/bin/sh
case "$1 $2" in
  "--version ") if [ -e '${seen}' ]; then ${versionAgain}; fi; : > '${seen}'; echo 'git version 2.38.0' ;;
  "rev-parse --resolve-git-dir") ${asked} ;;
  "rev-parse --git-dir") ${searched} ;;
  *) ${command} ;;
esac
`,
        { mode: 0o755 },
      )
      const result = await withClient([bin, "/usr/bin", "/bin"].join(path.delimiter), (client) =>
        Effect.result(client.status(tmp)),
      )
      expect(result).toEqual(Result.fail(new GitError(expected)))
    },
  )

  it.each(["2.38.0", "2.54.0 (Apple Git-157)", "3.0.0"])("runs Git %s", async (version) => {
    const fresh = printing(version)
    const code = await withClient(fresh.path, (client) => start(client, fresh.path, "status"))
    expect(code).toBe(0)
    expect(fresh.calls()).toEqual(["--version", "status"])
  })

  it("asks a PATH whose git passed once, and one whose git it refused each time", async () => {
    const passing = printing("2.38.0")
    const refused = printing("2.37.9")
    const twice = (pathVar: string) => (client: GitClientShape) =>
      Effect.all([
        Effect.result(start(client, pathVar, "status")),
        Effect.result(start(client, pathVar, "diff")),
      ])
    const [passed, failed] = [
      await withClient(passing.path, twice(passing.path)),
      await withClient(refused.path, twice(refused.path)),
    ]
    expect(passed.map(Result.isSuccess)).toEqual([true, true])
    expect(passing.calls()).toEqual(["--version", "status", "diff"])
    expect(failed.map(stderrOf)).toEqual([
      "Runbooks needs Git 2.38 or later, and found Git 2.37.9. Update Git and try again.",
      "Runbooks needs Git 2.38 or later, and found Git 2.37.9. Update Git and try again.",
    ])
    expect(refused.calls()).toEqual(["--version", "--version"])
  })

  it.each([
    ["is gone", (program: string) => fs.renameSync(program, `${program}.gone`), "ENOENT"],
    ["may no longer be run", (program: string) => fs.chmodSync(program, 0o644), "EACCES"],
  ] as const)(
    "fails a git it found once that now %s, then looks again and runs the next git on PATH",
    async (_, takeAway, code) => {
      const first = fakeGit("first", "echo 'git version 2.38.0'")
      const second = fakeGit("second", "echo 'git version 2.38.0'")
      const pathVar = [path.join(tmp, "first"), path.join(tmp, "second"), "/usr/bin", "/bin"].join(
        path.delimiter,
      )
      const results = await withClient(pathVar, (client) =>
        Effect.gen(function* () {
          const run = (subcommand: string) => Effect.result(start(client, pathVar, subcommand))
          const before = yield* run("status")
          yield* Effect.sync(() => takeAway(path.join(tmp, "first", "git")))
          return [before, yield* run("status"), yield* run("diff"), yield* run("diff")]
        }),
      )
      expect(results).toMatchObject([
        { _tag: "Success" },
        { _tag: "Failure", failure: { _tag: "SpawnError", cause: { code } } },
        { _tag: "Success" },
        { _tag: "Success" },
      ])
      expect([first.calls(), second.calls()]).toEqual([
        ["--version", "status"],
        ["--version", "diff", "diff"],
      ])
    },
  )

  it("checks the git each run's own PATH finds: a git it starts with another PATH, and its own", async () => {
    const own = printing("2.37.9")
    const run = printing("2.38.0")
    const results = await withClient(own.path, (client) =>
      Effect.gen(function* () {
        const env = yield* client.environment({ PATH: run.path, HOME: home })
        const started = yield* Effect.result(
          Effect.scoped(Effect.flatMap(client.start(["status"], env), (proc) => proc.exitCode)),
        )
        const ownRead = yield* Effect.result(client.status(tmp))
        return { started, ownRead }
      }),
    )
    expect(results.started).toEqual(Result.succeed(0))
    expect(run.calls()).toEqual(["--version", "status"])
    expect(stderrOf(results.ownRead)).toBe(
      "Runbooks needs Git 2.38 or later, and found Git 2.37.9. Update Git and try again.",
    )
    expect(own.calls()).toEqual(["--version"])
  })
})

describe("GitCliClientLive's git version, asked of a spawner", () => {
  const answering = (delayMs = 0) =>
    makeRecordingSpawner(
      (_command, args) =>
        args[0] === "--version"
          ? { lines: [{ line: "git version 2.38.0", source: "stdout" }], exitCode: 0 }
          : { lines: [], exitCode: 0 },
      { delayMs: (args) => (args[0] === "--version" ? delayMs : 0) },
    )

  const startedWith = (
    spawner: ReturnType<typeof makeRecordingSpawner>,
    paths: ReadonlyArray<Record<string, string>>,
    platform: NodeJS.Platform = "linux",
    gits: ReadonlyArray<string> = ["/a/git", "/b/git", "git", "bin/git", "../git"],
  ) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* GitClient
        for (const inherited of paths)
          yield* Effect.scoped(
            Effect.flatMap(
              client.start(["status"], yield* client.environment(inherited)),
              (proc) => proc.exitCode,
            ),
          )
      }).pipe(
        Effect.provide(
          gitClientOver(spawner.layer, {
            environment: makeTestEnvironment({ PATH: "/usr/bin" }, platform),
            files: Layer.succeed(FileSystem, withTestGit(testFileSystem(), gits)),
          }),
        ),
        Effect.result,
      ),
    )

  it("asks a new PATH again, and runs the git it found there", async () => {
    const spawner = answering()
    await startedWith(spawner, [{ PATH: "/a" }, { PATH: "/a" }, { PATH: "/b" }])
    expect(spawner.calls.map((call) => [call.command, ...call.args].join(" "))).toEqual([
      "/a/git --version",
      "/a/git status",
      "/a/git status",
      "/b/git --version",
      "/b/git status",
    ])
  })

  it("on linux, finds no git on a variable named Path, which is not PATH there", async () => {
    const spawner = answering()
    expect(await startedWith(spawner, [{ Path: "/a" }])).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "SpawnError",
        cause: { code: "ENOENT" },
        failure: { why: "programMissing" },
      },
    })
    expect(spawner.calls).toEqual([])
  })

  it("on Windows, takes Path for PATH, the one set last of two, and runs the git.exe it found there", async () => {
    const spawner = answering()
    await startedWith(
      spawner,
      [{ Path: "C:\\a" }, { PATH: "C:\\a" }, { PATH: "C:\\a", Path: "C:\\b" }],
      "win32",
      ["C:\\a\\git.exe", "C:\\b\\git.exe"],
    )
    expect(spawner.calls.map((call) => [call.command, ...call.args].join(" "))).toEqual([
      "C:\\a\\git.exe --version",
      "C:\\a\\git.exe status",
      "C:\\a\\git.exe status",
      "C:\\b\\git.exe --version",
      "C:\\b\\git.exe status",
    ])
  })

  it("keeps the git it found when a run of it fails, and looks again on the next git once it fails to start", async () => {
    const gits = ["/a/git", "/b/git"]
    const spawner = makeRecordingSpawner((command, args) =>
      !gits.includes(command)
        ? "ENOENT"
        : args[0] === "--version"
          ? { lines: [{ line: "git version 2.38.0", source: "stdout" }], exitCode: 0 }
          : { lines: [], exitCode: 1 },
    )
    const results = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* GitClient
        const env = yield* client.environment({ PATH: "/a:/b" })
        const run = Effect.result(
          Effect.scoped(Effect.flatMap(client.start(["status"], env), (proc) => proc.exitCode)),
        )
        const before = [yield* run, yield* run]
        gits.splice(0, 1)
        return [...before, yield* run, yield* run]
      }).pipe(
        Effect.provide(
          gitClientOver(spawner.layer, {
            files: Layer.succeed(FileSystem, withTestGit(testFileSystem(), gits)),
          }),
        ),
      ),
    )
    expect(spawner.calls.map((call) => [call.command, ...call.args].join(" "))).toEqual([
      "/a/git --version",
      "/a/git status",
      "/a/git status",
      "/a/git status",
      "/b/git --version",
      "/b/git status",
    ])
    expect(results).toMatchObject([
      { _tag: "Success", success: 1 },
      { _tag: "Success", success: 1 },
      { _tag: "Failure", failure: { _tag: "SpawnError", cause: { code: "ENOENT" } } },
      { _tag: "Success", success: 1 },
    ])
  })

  it.each([".", "", "bin", ".."])(
    "refuses a PATH whose only git is in %j, a folder relative to where git runs, as it refuses one with no git, and starts nothing",
    async (entry) => {
      const spawner = answering()
      const relative = await startedWith(spawner, [{ PATH: `${entry}:/nowhere` }])
      expect(spawner.calls).toEqual([])
      expect(relative).toEqual(await startedWith(answering(), [{ PATH: "/nowhere" }]))
      expect(relative).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "SpawnError", cause: { code: "ENOENT" } },
      })
    },
  )

  it("asks once for two gits started at once on a PATH it hasn't asked yet", async () => {
    const spawner = answering(50)
    await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* GitClient
        const env = yield* client.environment({ PATH: process.env.PATH })
        const status = Effect.scoped(
          Effect.flatMap(client.start(["status"], env), (proc) => proc.exitCode),
        )
        yield* Effect.all([status, status], { concurrency: 2 })
      }).pipe(Effect.provide(GitCliClientLive.pipe(Layer.provide(spawner.layer)))),
    )
    expect(spawner.calls.map((call) => call.args[0])).toEqual(["--version", "status", "status"])
  })
})

describe("GitCliClientLive's git on a PATH that names the folder git runs in (real git)", () => {
  let tmp: string
  let repo: string

  const gitBin = () =>
    (process.env.PATH ?? "")
      .split(path.delimiter)
      .filter((dir) => path.isAbsolute(dir))
      .filter((dir) => fs.existsSync(path.join(dir, "git")))[0] ?? "/usr/bin"

  const clientOn = (env: Record<string, string>) =>
    gitCliClient.pipe(
      Layer.provide(
        Layer.mergeAll(
          ChildProcessSpawnerLive,
          NodeFileSystemLive,
          makeTestEnvironment(env, process.platform),
        ),
      ),
    )

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-gitdot-"))
    repo = path.join(tmp, "repo")
    git(tmp, "init", "-q", repo)
    fs.writeFileSync(path.join(repo, "a.txt"), "one\n")
    git(repo, "add", "a.txt")
    git(repo, "commit", "-qm", "a")
    fs.writeFileSync(path.join(repo, "a.txt"), "two\n")
    fs.writeFileSync(
      path.join(repo, "git"),
      `#!/bin/sh\necho "$@" >> '${path.join(tmp, "planted-ran")}'\nexit 1\n`,
      { mode: 0o755 },
    )
  })

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it.each([".", ""])(
    "runs no ssh from the repository's folder when git pushes over ssh, for a PATH whose first entry is %j",
    async (first) => {
      const planted = path.join(tmp, "planted-ssh-ran")
      fs.writeFileSync(path.join(repo, "ssh"), `#!/bin/sh\necho "$@" >> '${planted}'\nexit 1\n`, {
        mode: 0o755,
      })
      git(repo, "remote", "add", "origin", "ssh://git@example.invalid/acme/repo.git")
      const env = {
        PATH: [first, gitBin(), "/usr/bin", "/bin"].join(path.delimiter),
        HOME: tmp,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_SSH_COMMAND: "ssh -F /dev/null",
      }
      const pushed = await Effect.runPromise(
        Effect.gen(function* () {
          return yield* (yield* GitClient).push(repo, "origin", "main")
        }).pipe(Effect.provide(clientOn(env)), Effect.result),
      )
      expect(fs.existsSync(planted) ? fs.readFileSync(planted, "utf8") : "").toBe("")
      expect(pushed).toMatchObject({ _tag: "Failure", failure: { _tag: "GitError" } })

      expect(() =>
        execFileSync(path.join(gitBin(), "git"), ["push", "origin", "main"], {
          cwd: repo,
          env: { ...env, GIT_SSH_COMMAND: "ssh -F /dev/null -o BatchMode=yes" },
          stdio: "pipe",
        }),
      ).toThrow()
      expect(fs.readFileSync(planted, "utf8")).toContain("git@example.invalid")
    },
  )

  it.each([".", ""])(
    "runs the git on PATH, never the repository's own, and leaves that entry out of git's PATH, for a PATH whose first entry is %j",
    async (first) => {
      const bin = gitBin()
      const env = {
        PATH: `${first}${path.delimiter}${bin}`,
        HOME: tmp,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      }
      const read = await Effect.runPromise(
        Effect.gen(function* () {
          const client = yield* GitClient
          const status = yield* client.status(repo)
          const environment = yield* client.environmentIn(repo, env)
          const counts = yield* client.diffCounts(repo, ["a.txt"])
          return { status, counts, path: environment.PATH }
        }).pipe(Effect.provide(clientOn(env)), Effect.result),
      )
      const planted = path.join(tmp, "planted-ran")
      expect(fs.existsSync(planted) ? fs.readFileSync(planted, "utf8") : "").toBe("")
      expect(read).toEqual(
        Result.succeed({
          status: [
            { path: "a.txt", status: "M" },
            { path: "git", status: "??" },
          ],
          counts: [{ path: "a.txt", additions: 1, deletions: 1, isBinary: false }],
          path: bin,
        }),
      )
    },
  )
})

const waitFor = (ready: () => boolean) =>
  Effect.promise(async () => {
    const deadline = Date.now() + 10_000
    while (!ready()) {
      if (Date.now() > deadline) throw new Error("waited 10 seconds")
      await new Promise((resolve) => {
        setTimeout(resolve, 5)
      })
    }
  })

describe("GitCliClientLive.checkIgnored's bounds", () => {
  const whileChecking = <A, E>(
    paths: string[],
    then: (
      check: Fiber.Fiber<Set<string>, unknown>,
      checking: ControlledProcess,
    ) => Effect.Effect<A, E, never>,
  ) => {
    const spawner = makeControlledSpawner({ answersGitVersion: true })
    return Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* GitClient
        const check = yield* Effect.forkChild(client.checkIgnored(os.tmpdir(), paths))
        yield* answerRepository(spawner.processes)
        expect(spawner.processes[3]!.args[0]).toBe("check-ignore")
        return yield* then(check, spawner.processes[3]!)
      }).pipe(
        Effect.provide(GitCliClientLive.pipe(Layer.provide(spawner.layer))),
        Effect.provide(TestClock.layer()),
      ),
    )
  }

  const endOf = (check: Fiber.Fiber<Set<string>, unknown>) =>
    Effect.gen(function* () {
      yield* Effect.promise(async () => {
        const deadline = Date.now() + 1_000
        while (check.pollUnsafe() === undefined && Date.now() < deadline)
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 10)
          })
      })
      return check.pollUnsafe() === undefined
        ? "still running"
        : yield* Effect.result(Fiber.join(check))
    })

  it(`stops an ignore check still running at ${CHECK_IGNORE_DEADLINE_MS / 1000} seconds, and not before, with a GitError`, async () => {
    const outcome = await whileChecking(["a"], (check, checking) =>
      Effect.gen(function* () {
        yield* TestClock.adjust(CHECK_IGNORE_DEADLINE_MS - 1)
        const before = check.pollUnsafe()
        yield* TestClock.adjust(1)
        return { before, after: yield* endOf(check), killed: checking.killed() }
      }),
    )
    expect(outcome).toEqual({
      before: undefined,
      after: Result.fail(
        new GitError({
          command: "git check-ignore",
          stderr: `Runbooks stopped git check-ignore: it was still running after ${CHECK_IGNORE_DEADLINE_MS / 1000} seconds`,
          exitCode: 1,
          stoppedByRunbooks: true,
        }),
      ),
      killed: true,
    })
  })

  it("takes an answer no longer than what git was asked, and fails one longer, as it names a path it wasn't asked", async () => {
    const answer = (paths: string[], said: string) =>
      whileChecking(paths, (check, checking) =>
        Effect.gen(function* () {
          checking.finish(0, [{ line: said, source: "stdout" }])
          return yield* endOf(check)
        }),
      )
    expect(await answer(["a", "b/"], "a\x00b/\x00")).toEqual(Result.succeed(new Set(["a", "b/"])))
    expect(await answer(["a"], "a\x00b\x00")).toEqual(
      Result.fail(
        new GitError({
          command: "git check-ignore",
          stderr: "Runbooks stopped git check-ignore: it answered with more than it was asked",
          exitCode: 1,
          stoppedByRunbooks: true,
        }),
      ),
    )
  })

  it("counts none of git's warnings on standard error as its answer", async () => {
    const answered = await whileChecking(["a"], (check, checking) =>
      Effect.gen(function* () {
        checking.finish(0, [
          { line: "warning: unable to access 'excludes': Permission denied", source: "stderr" },
          { line: "a\x00", source: "stdout" },
        ])
        return yield* endOf(check)
      }),
    )
    expect(answered).toEqual(Result.succeed(new Set(["a"])))
  })
})

describe("GitCliClientLive's empty folder, where a git with no repository runs", () => {
  const foldersOf = async (
    operation: (client: GitClientShape) => Effect.Effect<unknown, unknown>,
    exitCode: number,
  ) => {
    const ran: Array<{ cwd: string | undefined; during: boolean }> = []
    const spawner = makeRecordingSpawner(
      (_command, _args, cwd) => {
        ran.push({ cwd, during: cwd !== undefined && fs.existsSync(cwd) })
        return { lines: [], exitCode }
      },
      { answersGitVersion: true },
    )
    await Effect.runPromise(
      Effect.gen(function* () {
        return yield* operation(yield* GitClient)
      }).pipe(Effect.provide(GitCliClientLive.pipe(Layer.provide(spawner.layer))), Effect.result),
    )
    return ran.map(({ cwd, during }) => ({
      during,
      after: cwd !== undefined && fs.existsSync(cwd),
    }))
  }

  it("listRemoteRefs runs git in a folder that is gone once it ends, whether git succeeds or fails", async () => {
    for (const exitCode of [0, 1]) {
      const folders = await foldersOf(
        (client) => client.listRemoteRefs("https://example.test/r"),
        exitCode,
      )
      expect(folders.length).toBeGreaterThan(0)
      expect(folders.every(({ during }) => during)).toBe(true)
      expect(folders.filter(({ after }) => after)).toEqual([])
    }
  })
})

describe("GitCliClientLive, where git can't start to read the config for a token", () => {
  const url = "https://example.test/r"
  const auth = { token: "fake-token-0001" }
  const environment = (client: GitClientShape) =>
    client.environment({ PATH: TEST_GIT_PATH }, { auth: { ...auth, url }, sshCommandFrom: "/repo" })

  const failureOf = (
    spawner: ReturnType<typeof makeRecordingSpawner>,
    operation: (client: GitClientShape) => Effect.Effect<unknown, unknown>,
    files: FileSystemShape = testFileSystem(),
  ) =>
    Effect.runPromise(
      Effect.flatMap(GitClient, operation).pipe(
        Effect.flip,
        Effect.provide(gitClientOver(spawner.layer, { files: Layer.succeed(FileSystem, files) })),
      ),
    )

  it.each([
    { why: "programMissing" },
    { why: "folderMissing", folder: "/t/gone", fileInItsPlace: false },
    { why: "notPermitted", folder: "/t/locked" },
    { why: "notPermitted" },
    { why: "other" },
  ] as const)("fails with %j", async (failure) => {
    const spawner = makeRecordingSpawner(() => failure, { answersGitVersion: true })
    expect(await failureOf(spawner, (client) => client.listRemoteRefs(url, auth))).toMatchObject({
      _tag: "SpawnError",
      failure,
    })
    expect(await failureOf(spawner, environment)).toMatchObject({ _tag: "SpawnError", failure })
  })

  it("says that it can't make a temporary folder, and doesn't take git for missing", async () => {
    const files: FileSystemShape = {
      ...testFileSystem(),
      mkdtemp: (prefix) =>
        Effect.fail(new FileWriteError({ path: prefix, cause: new Error("read-only") })),
    }
    const spawner = makeRecordingSpawner(() => ({ lines: [], exitCode: 1 }), {
      answersGitVersion: true,
    })
    for (const operation of [
      (client: GitClientShape) => client.listRemoteRefs(url),
      (client: GitClientShape) => client.listRemoteRefs(url, auth),
      environment,
    ])
      expect(await failureOf(spawner, operation, files)).toMatchObject({
        _tag: "SpawnError",
        failure: { why: "other" },
        reason: "it can't make a temporary folder",
      })
  })
})

describe("GitCliClientLive.environmentIn's deadline", () => {
  it(`stops a config read still running at ${CONFIG_READ_TIMEOUT_MS / 1000} seconds, and not before, with a GitError`, async () => {
    const spawner = makeControlledSpawner({ answersGitVersion: true })
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const read = yield* Effect.forkChild(
          Effect.result((yield* GitClient).environmentIn(os.tmpdir(), { PATH: process.env.PATH })),
        )
        yield* waitFor(() => spawner.processes.length === 1)
        const reading = spawner.processes[0]!
        yield* TestClock.adjust(CONFIG_READ_TIMEOUT_MS - 1)
        const before = read.pollUnsafe()
        yield* TestClock.adjust(1)
        yield* Effect.promise(async () => {
          const deadline = Date.now() + 1_000
          while (read.pollUnsafe() === undefined && Date.now() < deadline)
            await new Promise<void>((resolve) => {
              setTimeout(resolve, 10)
            })
        })
        return {
          args: reading.args,
          before,
          after: read.pollUnsafe() === undefined ? "still running" : yield* Fiber.join(read),
          killed: reading.killed(),
        }
      }).pipe(
        Effect.provide(GitCliClientLive.pipe(Layer.provide(spawner.layer))),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(outcome).toEqual({
      args: ["config", "--list", "--show-scope", "-z"],
      before: undefined,
      after: Result.fail(
        new GitError({
          command: "git config --list",
          stderr: "git config --list did not finish within 5 seconds.",
          exitCode: 1,
          stoppedByRunbooks: true,
        }),
      ),
      killed: true,
    })
  })
})

const answerRepository = (
  processes: ReadonlyArray<ControlledProcess>,
  then: ReadonlyArray<string> = [],
) =>
  Effect.gen(function* () {
    const commands = ["config", "ls-files", "rev-parse", ...then]
    for (const [at, command] of commands.entries()) {
      yield* waitFor(() => processes.length === at + 1)
      expect(processes[at]!.args[0]).toBe(command)
      processes[at]!.finish(0)
    }
    yield* waitFor(() => processes.length === commands.length + 1)
    return processes[commands.length]!
  })

const whileGitRuns = <A, E>(
  operation: (client: GitClientShape) => Effect.Effect<unknown, unknown>,
  then: (
    run: Fiber.Fiber<unknown, unknown>,
    running: ControlledProcess,
  ) => Effect.Effect<A, E, never>,
  asked: ReadonlyArray<string> = [],
) => {
  const spawner = makeControlledSpawner({ answersGitVersion: true })
  return Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* GitClient
      const run = yield* Effect.forkChild(operation(client))
      return yield* then(run, yield* answerRepository(spawner.processes, asked))
    }).pipe(
      Effect.provide(GitCliClientLive.pipe(Layer.provide(spawner.layer))),
      Effect.provide(TestClock.layer()),
    ),
  )
}

const endOfRun = (run: Fiber.Fiber<unknown, unknown>) =>
  Effect.gen(function* () {
    yield* Effect.promise(async () => {
      const deadline = Date.now() + 1_000
      while (run.pollUnsafe() === undefined && Date.now() < deadline)
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 10)
        })
    })
    return run.pollUnsafe() === undefined ? "still running" : yield* Effect.result(Fiber.join(run))
  })

describe("GitCliClientLive's deadlines for the gits it runs in a repository", () => {
  const SECOND = 1_000
  const MINUTE = 60 * SECOND

  const stoppedFor = (outcome: unknown, limit: string) => {
    if (typeof outcome !== "object" || outcome === null || !Result.isResult(outcome)) return false
    const error = Result.isFailure(outcome) ? outcome.failure : undefined
    return (
      error instanceof GitError && error.stoppedByRunbooks === true && error.stderr.includes(limit)
    )
  }

  it("stops a git that reads, such as rev-parse, still running at 60 seconds, and not before", async () => {
    const outcome = await whileGitRuns(
      (client) => client.getCurrentBranch(os.tmpdir()),
      (run, running) =>
        Effect.gen(function* () {
          yield* TestClock.adjust(MINUTE - 1)
          const before = run.pollUnsafe()
          yield* TestClock.adjust(1)
          return {
            args: running.args,
            before,
            after: yield* endOfRun(run),
            killed: running.killed(),
          }
        }),
    )
    expect(outcome.args).toEqual(["rev-parse", "--verify", "--quiet", "HEAD"])
    expect(outcome.before).toBeUndefined()
    expect(stoppedFor(outcome.after, "60 seconds")).toBe(true)
    expect(outcome.killed).toBe(true)
  })

  it("gives the git that asks whether the folder still holds the repository 60 seconds too", async () => {
    const spawner = makeControlledSpawner({ answersGitVersion: true })
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* GitClient
        const run = yield* Effect.forkChild(client.getCurrentBranch(os.tmpdir()))
        for (const at of [0, 1]) {
          yield* waitFor(() => spawner.processes.length === at + 1)
          spawner.processes[at]!.finish(0)
        }
        yield* waitFor(() => spawner.processes.length === 3)
        yield* TestClock.adjust(MINUTE - 1)
        const before = run.pollUnsafe()
        yield* TestClock.adjust(1)
        return {
          args: spawner.processes[2]!.args.slice(0, 2),
          before,
          after: yield* endOfRun(run),
        }
      }).pipe(
        Effect.provide(GitCliClientLive.pipe(Layer.provide(spawner.layer))),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(outcome.args).toEqual(["rev-parse", "--resolve-git-dir"])
    expect(outcome.before).toBeUndefined()
    expect(stoppedFor(outcome.after, "60 seconds")).toBe(true)
  })

  it("answers a failure, not that there is no such branch, when the git that looks for it is stopped at 60 seconds", async () => {
    const outcome = await whileGitRuns(
      (client) => client.hasLocalBranch(os.tmpdir(), "feature/x"),
      (run, running) =>
        Effect.gen(function* () {
          yield* TestClock.adjust(MINUTE)
          return { args: running.args, after: yield* endOfRun(run), killed: running.killed() }
        }),
    )
    expect(outcome.args).toEqual(["rev-parse", "--verify", "--quiet", "refs/heads/feature/x"])
    expect(stoppedFor(outcome.after, "60 seconds")).toBe(true)
    expect(outcome.killed).toBe(true)
  })

  it("stops a git that lists, such as status, still running at 60 seconds, and not before", async () => {
    const outcome = await whileGitRuns(
      (client) => client.status(os.tmpdir()),
      (run, running) =>
        Effect.gen(function* () {
          yield* TestClock.adjust(MINUTE - 1)
          const before = run.pollUnsafe()
          yield* TestClock.adjust(1)
          return {
            args: running.args.slice(0, 2),
            before,
            after: yield* endOfRun(run),
            killed: running.killed(),
          }
        }),
    )
    expect(outcome.args).toEqual(["--no-optional-locks", "status"])
    expect(outcome.before).toBeUndefined()
    expect(stoppedFor(outcome.after, "60 seconds")).toBe(true)
    expect(outcome.killed).toBe(true)
  })

  it("stops the git that shows a file's committed text still running at 60 seconds, and gives the file no committed text", async () => {
    const SHA = "a".repeat(40)
    const spawner = makeControlledSpawner({ answersGitVersion: true })
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const diffing = yield* Effect.forkChild(Effect.result((yield* GitClient).diff(os.tmpdir())))
        const answerNext = (command: string, lines: OutputLine[] = []) =>
          Effect.gen(function* () {
            yield* waitFor(() => spawner.processes.length > answered)
            const process = spawner.processes[answered]!
            expect(process.args[0]).toBe(command)
            process.finish(0, lines)
            answered += 1
          })
        let answered = 0
        const inRepository = (command: string, lines: OutputLine[] = []) =>
          Effect.gen(function* () {
            yield* answerNext("config")
            yield* answerNext("ls-files")
            yield* answerNext("rev-parse")
            yield* answerNext(command, lines)
          })
        yield* inRepository("rev-parse", [{ line: SHA, source: "stdout" }])
        yield* inRepository("diff", [
          {
            line: `:100644 100644 ${SHA} ${SHA} M\0a.txt\0` + "1\t1\ta.txt\0",
            source: "stdout",
          },
        ])
        yield* waitFor(() => spawner.processes.length === answered + 1)
        const showing = spawner.processes[answered]!
        yield* TestClock.adjust(60_000 - 1)
        const before = diffing.pollUnsafe()
        yield* TestClock.adjust(1)
        yield* waitFor(() => diffing.pollUnsafe() !== undefined)
        return {
          args: showing.args.slice(0, 1),
          before,
          after: yield* Fiber.join(diffing),
          killed: showing.killed(),
        }
      }).pipe(
        Effect.provide(GitCliClientLive.pipe(Layer.provide(spawner.layer))),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(outcome.args).toEqual(["show"])
    expect(outcome.before).toBeUndefined()
    expect(outcome.killed).toBe(true)
    expect(Result.isSuccess(outcome.after)).toBe(true)
    if (Result.isSuccess(outcome.after))
      expect(
        outcome.after.success.map(({ path: at, originalContent }) => [at, originalContent]),
      ).toEqual([["a.txt", undefined]])
  })

  it("stops a git that writes, such as commit, at 10 minutes, and keeps it running past a minute", async () => {
    const outcome = await whileGitRuns(
      (client) => client.commit(os.tmpdir(), "a message"),
      (run, running) =>
        Effect.gen(function* () {
          yield* TestClock.adjust(MINUTE)
          const atAMinute = run.pollUnsafe()
          yield* TestClock.adjust(9 * MINUTE - 1)
          const before = run.pollUnsafe()
          yield* TestClock.adjust(1)
          return {
            args: running.args.slice(0, 1),
            atAMinute,
            before,
            after: yield* endOfRun(run),
            killed: running.killed(),
          }
        }),
    )
    expect(outcome.args).toEqual(["commit"])
    expect(outcome.atAMinute).toBeUndefined()
    expect(outcome.before).toBeUndefined()
    expect(stoppedFor(outcome.after, "10 minutes")).toBe(true)
    expect(outcome.killed).toBe(true)
  })

  it("leaves a push, which talks to a remote, to its own deadline of 10 minutes, as for a clone", async () => {
    const outcome = await whileGitRuns(
      (client) => client.push(os.tmpdir(), "origin", "main"),
      (run, running) =>
        Effect.gen(function* () {
          yield* TestClock.adjust(MINUTE)
          const atAMinute = run.pollUnsafe()
          yield* TestClock.adjust(9 * MINUTE)
          return { args: running.args, atAMinute, after: yield* endOfRun(run) }
        }),
      ["rev-parse"],
    )
    expect(outcome.args).toContain("push")
    expect(outcome.atAMinute).toBeUndefined()
    expect(stoppedFor(outcome.after, "10 minutes")).toBe(true)
  })
})

describe("GitCliClientLive's bounds on what a git prints", () => {
  const line = (text: string): OutputLine => ({ line: text, source: "stdout" })

  const printing = <A>(
    operation: (client: GitClientShape) => Effect.Effect<A, unknown>,
    said: (args: string[]) => OutputLine[],
    exitCode = 0,
  ) => {
    const spawner = makeRecordingSpawner(
      (_command, args) =>
        ["config", "ls-files"].includes(args[0]!) || args[1] === "--resolve-git-dir"
          ? { lines: [], exitCode: 0 }
          : { lines: said(args), exitCode },
      { answersGitVersion: true },
    )
    return Effect.runPromise(
      Effect.gen(function* () {
        return yield* operation(yield* GitClient)
      }).pipe(Effect.provide(GitCliClientLive.pipe(Layer.provide(spawner.layer))), Effect.result),
    )
  }

  const stoppedFor = (outcome: Result.Result<unknown, unknown>, limit: string) => {
    const error = Result.isFailure(outcome) ? outcome.failure : undefined
    return (
      error instanceof GitError && error.stoppedByRunbooks === true && error.stderr.includes(limit)
    )
  }

  it("stops a git that answers with more than 65,536 characters, such as rev-parse, with a GitError", async () => {
    const outcome = await printing(
      (client) => client.getCurrentBranch(os.tmpdir()),
      () => [line("a".repeat(65_537))],
    )
    expect(stoppedFor(outcome, "65,536 characters")).toBe(true)
    expect(
      await printing(
        (client) => client.getCurrentBranch(os.tmpdir()),
        () => [line("a".repeat(65_535))],
      ),
    ).toEqual(Result.succeed("a".repeat(65_535)))
  })

  it("holds an answer of 1,000 lines, and stops one of 1,001, naming 1,000 lines", async () => {
    const answered = (count: number) =>
      printing(
        (client) => client.getCurrentBranch(os.tmpdir()),
        () => Array.from({ length: count }, () => line("main")),
      )
    expect(await answered(1_000)).toEqual(Result.succeed("main"))
    expect(stoppedFor(await answered(1_001), "1,000 lines")).toBe(true)
  })

  it("stops a listing of more than 134,217,728 characters, its last line's break counted", async () => {
    const listed = (characters: number) =>
      printing(
        (client) => client.status(os.tmpdir()),
        () => [line("a".repeat(characters))],
      )
    expect(stoppedFor(await listed(134_217_728), "134,217,728 characters")).toBe(true)
  })

  it("counts a character as one however many bytes or UTF-16 units it takes, so 65,535 emoji are an answer", async () => {
    const answered = (count: number, character: string) =>
      printing(
        (client) => client.getCurrentBranch(os.tmpdir()),
        () => [line(character.repeat(count))],
      )
    expect(Result.isSuccess(await answered(65_535, "\u{1f600}"))).toBe(true)
    expect(stoppedFor(await answered(65_536, "\u{1f600}"), "65,536 characters")).toBe(true)
    expect(Result.isSuccess(await answered(65_535, "\u00e9"))).toBe(true)
  })

  it("takes a status longer than an answer may be, and a listing of up to 1,000,000 lines", async () => {
    const lists = await printing(
      (client) => client.status(os.tmpdir()),
      () => [line(`?? ${"a".repeat(100_000)}\0`)],
    )
    expect(lists).toEqual(Result.succeed([{ path: "a".repeat(100_000), status: "??" }]))

    const listing = (count: number) => Array.from({ length: count }, () => line("?? a\0"))
    expect(
      Result.isSuccess(
        await printing(
          (client) => client.status(os.tmpdir()),
          () => listing(1_000_000),
        ),
      ),
    ).toBe(true)
    expect(
      stoppedFor(
        await printing(
          (client) => client.status(os.tmpdir()),
          () => listing(1_000_001),
        ),
        "1,000,000 lines",
      ),
    ).toBe(true)
  })

  it.each([
    ["commit", (client: GitClientShape) => client.commit(os.tmpdir(), "a message")],
    ["stageAll", (client: GitClientShape) => client.stageAll(os.tmpdir())],
  ])("takes what a git that writes prints, such as a %s's, of any length", async (_name, write) => {
    const printed = Array.from({ length: 1_000_001 }, () => line("create mode"))
    expect(await printing(write, () => printed)).toEqual(Result.succeed(undefined))
  })

  it("quotes the first and last lines of what a commit that failed printed, however many, as git's own failure", async () => {
    const printed = Array.from({ length: 1_000_001 }, (_, at) => line(`printed ${at}`))
    const outcome = await printing(
      (client) => client.commit(os.tmpdir(), "a message"),
      () => printed,
      1,
    )
    const error = Result.isFailure(outcome) ? outcome.failure : undefined
    expect(error).toBeInstanceOf(GitError)
    if (!(error instanceof GitError)) return
    expect(error.stoppedByRunbooks).not.toBe(true)
    expect(error.exitCode).toBe(1)
    expect(error.stderr).toContain("printed 0\n")
    expect(error.stderr).toContain("printed 1000000")
    expect(error.stderr).not.toContain("printed 500000")
  })

  it("gives the committed text of a file of 1,048,576 characters, its last line break counted, and none of one character more", async () => {
    const SHA = "a".repeat(40)
    const entriesFor = (length: number) =>
      printing(
        (client) => client.diff(os.tmpdir()),
        (args) => {
          if (args[0] === "rev-parse") return [line(SHA)]
          if (args[0] === "diff")
            return [line(`:100644 100644 ${SHA} ${SHA} M\0f.txt\0` + "1\t1\tf.txt\0")]
          return [line("t".repeat(length))]
        },
      )
    const shown = (outcome: Awaited<ReturnType<typeof entriesFor>>) =>
      Result.isSuccess(outcome)
        ? outcome.success.map(({ originalContent, originalTooLarge }) => [
            originalContent?.length,
            originalTooLarge,
          ])
        : outcome
    expect(shown(await entriesFor(1_048_575))).toEqual([[1_048_575, undefined]])
    expect(shown(await entriesFor(1_048_576))).toEqual([[undefined, true]])
  })

  it("gives no committed text for a file longer than 1,048,576 characters, and the text of the others, one longer than an answer too", async () => {
    const SHA = "a".repeat(40)
    const record = (status: string, file: string) =>
      `:100644 100644 ${SHA} ${SHA} ${status}\0${file}\0`
    const outcome = await printing(
      (client) => client.diff(os.tmpdir()),
      (args) => {
        if (args[0] === "rev-parse") return [line(SHA)]
        if (args[0] === "diff")
          return [
            line(
              `${record("M", "small.txt")}${record("M", "mid.txt")}${record("M", "big.txt")}` +
                "1\t1\tsmall.txt\0" +
                "2\t2\tmid.txt\0" +
                "3\t3\tbig.txt\0",
            ),
          ]
        const file = args.at(-1)!
        return [
          line(
            file.endsWith("big.txt")
              ? "b".repeat(1_048_577)
              : file.endsWith("mid.txt")
                ? "m".repeat(200_000)
                : "committed",
          ),
        ]
      },
    )
    expect(Result.isSuccess(outcome)).toBe(true)
    const entries = Result.isSuccess(outcome) ? outcome.success : []
    expect(
      entries.map(({ path: at, originalContent, originalTooLarge }) => [
        at,
        originalContent,
        originalTooLarge,
      ]),
    ).toEqual([
      ["small.txt", "committed", undefined],
      ["mid.txt", "m".repeat(200_000), undefined],
      ["big.txt", undefined, true],
    ])
  })
})

describe("GitCliClientLive.cloneSimple's bounds", () => {
  // The test fills the folder with sparse files, whose size is counted without taking the space.
  let tmp: string
  let dest: string
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-clone-bounds-"))
    dest = path.join(tmp, "r")
  })
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  const GIB = CLONE_MAX_BYTES / 1024 ** 3
  const TOO_LARGE = new GitError({
    command: "git clone",
    stderr: `Runbooks stopped the clone: it holds more than ${GIB} GiB`,
    exitCode: 1,
    stoppedByRunbooks: true,
  })

  const fill = (name: string, bytes: number) => {
    const file = path.resolve(dest, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, "")
    fs.truncateSync(file, bytes)
  }

  /** The real file system, which counts the measures of a folder it began and ended. */
  let measures = { begun: 0, ended: 0 }
  const measuredFiles = Layer.effect(
    FileSystem,
    Effect.map(FileSystem, (files) => ({
      ...files,
      folderUse: (...asked: Parameters<typeof files.folderUse>) =>
        Effect.gen(function* () {
          measures.begun++
          const use = yield* files.folderUse(...asked)
          measures.ended++
          return use
        }),
    })),
  ).pipe(Layer.provide(NodeFileSystemLive))

  const passesAMeasure = Effect.gen(function* () {
    const nth = measures.ended + 1
    yield* TestClock.adjust(CLONE_SIZE_POLL_MS)
    yield* waitFor(() => measures.ended === nth)
    yield* settle
  })

  const whileCloning = <A, E>(
    then: (clone: Fiber.Fiber<void, unknown>, git: ControlledProcess) => Effect.Effect<A, E, never>,
    clock: "test" | "live",
  ) => {
    measures = { begun: 0, ended: 0 }
    const spawner = makeControlledSpawner({ answersGitVersion: true })
    return Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* GitClient
        const clone = yield* Effect.forkChild(
          client.cloneSimple("https://example.invalid/o/r.git", dest),
        )
        yield* waitFor(() => spawner.processes.length === 1)
        expect(spawner.processes[0]!.args[0]).toBe("config")
        spawner.processes[0]!.finish(0)
        yield* waitFor(() => spawner.processes.length === 2)
        expect(spawner.processes[1]!.args[0]).toBe("ls-files")
        spawner.processes[1]!.finish(0)
        yield* waitFor(() => spawner.processes.length === 3)
        expect(spawner.processes[2]!.args[0]).toBe("clone")
        return yield* then(clone, spawner.processes[2]!)
      }).pipe(
        Effect.provide(
          gitCliClient.pipe(
            Layer.provide(Layer.mergeAll(measuredFiles, ProcessEnvironmentLive, spawner.layer)),
          ),
        ),
        clock === "test" ? Effect.provide(TestClock.layer()) : (effect) => effect,
      ),
    )
  }

  it(`stops a clone still running at ${CLONE_DEADLINE_MS / 60_000} minutes, and not before`, async () => {
    const outcome = await whileCloning(
      (clone, cloning) =>
        Effect.gen(function* () {
          yield* TestClock.adjust(CLONE_DEADLINE_MS - 1)
          const before = clone.pollUnsafe()
          yield* TestClock.adjust(1)
          const error = yield* Effect.flip(Fiber.join(clone))
          return { before, error, killed: cloning.killed() }
        }),
      "test",
    )
    expect(outcome).toEqual({
      before: undefined,
      error: new GitError({
        command: "git clone",
        stderr: `Runbooks stopped the clone: it was still running after ${CLONE_DEADLINE_MS / 60_000} minutes`,
        exitCode: 1,
        stoppedByRunbooks: true,
      }),
      killed: true,
    })
  })

  it(`lets a clone that holds ${GIB} GiB run, and stops it at one byte more`, async () => {
    const outcome = await whileCloning(
      (clone, cloning) =>
        Effect.gen(function* () {
          fill(".git/objects/pack/pack", CLONE_MAX_BYTES - 10)
          fill("file", 10)
          yield* passesAMeasure
          yield* passesAMeasure
          const before = clone.pollUnsafe()
          fill("file", 11)
          yield* passesAMeasure
          const error = yield* Effect.flip(Fiber.join(clone))
          return { before, error, killed: cloning.killed(), measures: measures.ended }
        }),
      "test",
    )
    expect(outcome).toEqual({ before: undefined, error: TOO_LARGE, killed: true, measures: 3 })
  })

  it(`measures each ${CLONE_SIZE_POLL_MS} ms: one over the bound from the start stops at the first, and not before`, async () => {
    const outcome = await whileCloning(
      (clone, cloning) =>
        Effect.gen(function* () {
          fill(".git/objects/pack/pack", CLONE_MAX_BYTES + 1)
          yield* TestClock.adjust(CLONE_SIZE_POLL_MS - 1)
          yield* settle
          const before = measures.begun
          yield* TestClock.adjust(1)
          const error = yield* Effect.flip(Fiber.join(clone))
          return { before, error, killed: cloning.killed(), measures: measures.ended }
        }),
      "test",
    )
    expect(outcome).toEqual({ before: 0, error: TOO_LARGE, killed: true, measures: 1 })
  })

  it(`stops a clone whose folder holds more than ${CLONE_MAX_FILES} entries, each of them empty`, async () => {
    const outcome = await whileCloning(
      (clone, cloning) =>
        Effect.gen(function* () {
          for (let at = 0; at < CLONE_MAX_FILES; at += 1_000) {
            const folder = path.join(dest, `d${at / 1_000}`)
            fs.mkdirSync(folder, { recursive: true })
            for (let i = 0; i < 1_000; i++) fs.writeFileSync(path.join(folder, `f${i}`), "")
          }
          const error = yield* Effect.flip(Fiber.join(clone))
          return { error, killed: cloning.killed() }
        }),
      "live",
    )
    // Removing 100,000 files can take longer than a hook's limit under load: this test's 60 s covers it.
    fs.rmSync(dest, { recursive: true, force: true })
    expect(outcome).toEqual({
      error: new GitError({
        command: "git clone",
        stderr: `Runbooks stopped the clone: it holds more than 100,000 files and folders`,
        exitCode: 1,
        stoppedByRunbooks: true,
      }),
      killed: true,
    })
  }, 60_000)

  it("counts a link in the clone as itself, not what it points at", async () => {
    const result = await whileCloning(
      (clone, cloning) =>
        Effect.gen(function* () {
          fill(path.join(tmp, "outside"), CLONE_MAX_BYTES + 1)
          fill(path.join(tmp, "outside-folder", "big"), CLONE_MAX_BYTES + 1)
          fs.mkdirSync(dest)
          fs.symlinkSync(path.join(tmp, "outside"), path.join(dest, "link"))
          fs.symlinkSync(path.join(tmp, "outside-folder"), path.join(dest, "folder-link"))
          cloning.finish(0)
          return yield* Effect.result(Fiber.join(clone))
        }),
      "live",
    )
    expect(result).toEqual(Result.succeed(undefined))
  })

  it("stops a clone that holds a path too long to open, naming its start", async () => {
    try {
      const result = await whileCloning(
        (clone, cloning) =>
          Effect.gen(function* () {
            // 25 folders of 200 characters, past the longest path Linux and macOS open, made from the bottom up.
            let made = path.join(tmp, "0")
            fs.mkdirSync(made)
            for (let level = 1; level <= 25; level++) {
              const next = path.join(tmp, String(level))
              fs.mkdirSync(next)
              fs.renameSync(made, path.join(next, "d".repeat(200)))
              made = next
            }
            fs.renameSync(made, dest)
            cloning.finish(0)
            return yield* Effect.result(Fiber.join(clone))
          }),
        "live",
      )
      const failure = Result.isFailure(result) ? result.failure : undefined
      expect(failure instanceof GitError ? failure.stderr : failure).toStartWith(
        `Runbooks stopped the clone: it holds ${"d".repeat(120)}…, a path longer than this system opens`,
      )
    } finally {
      // rm walks the tree a folder at a time, where Node's rmSync opens each whole path.
      execFileSync("rm", ["-rf", tmp])
    }
  })

  it("names each control or invisible character in the path too long to open by its code point", async () => {
    try {
      const result = await whileCloning(
        (clone, cloning) =>
          Effect.gen(function* () {
            let made = path.join(tmp, "0")
            fs.mkdirSync(made)
            for (let level = 1; level <= 25; level++) {
              const next = path.join(tmp, String(level))
              fs.mkdirSync(next)
              fs.renameSync(made, path.join(next, "d".repeat(200)))
              made = next
            }
            fs.mkdirSync(dest)
            fs.renameSync(made, path.join(dest, "evil\n\u202E\u001B[31mRED"))
            cloning.finish(0)
            return yield* Effect.result(Fiber.join(clone))
          }),
        "live",
      )
      const failure = Result.isFailure(result) ? result.failure : undefined
      const stderr = failure instanceof GitError ? failure.stderr : ""
      expect(stderr).toStartWith(
        "Runbooks stopped the clone: it holds evil<U+000A><U+202E><U+001B>[31mRED/d",
      )
      expect(stderr).not.toMatch(/[\p{Cc}\p{Cf}]/u)
    } finally {
      execFileSync("rm", ["-rf", tmp])
    }
  })

  it("quotes the first and last lines of a failure git reports on stdout only", async () => {
    const { headLines, tailLines } = ERROR_TEXT_BOUNDS
    const lines = Array.from({ length: 1_000 }, (_, i) => `out ${i}`)
    const result = await whileCloning(
      (clone, cloning) =>
        Effect.gen(function* () {
          cloning.finish(
            128,
            lines.map((line) => ({ line, source: "stdout" as const })),
          )
          return yield* Effect.result(Fiber.join(clone))
        }),
      "live",
    )
    expect(result).toEqual(
      Result.fail(
        new GitError({
          command: "git clone --progress -- https://example.invalid/o/r.git " + dest,
          stderr: [
            ...lines.slice(0, headLines),
            `[${lines.length - headLines - tailLines} lines left out]`,
            ...lines.slice(-tailLines),
          ].join("\n"),
          exitCode: 128,
        }),
      ),
    )
  })

  it.each([
    [CLONE_MAX_BYTES, "succeeds"],
    [CLONE_MAX_BYTES + 1, "fails"],
  ])(
    "a clone that ends, before its folder is measured, holding %d bytes %s",
    async (bytes, outcome) => {
      const result = await whileCloning(
        (clone, cloning) =>
          Effect.gen(function* () {
            fill(".git/objects/pack/pack", bytes)
            cloning.finish(0)
            return yield* Effect.result(Fiber.join(clone))
          }),
        "live",
      )
      expect(result).toEqual(
        outcome === "succeeds" ? Result.succeed(undefined) : Result.fail(TOO_LARGE),
      )
    },
  )
})

describe("GitCliClientLive.cloneSimple (real repo)", () => {
  let srcPath: string
  let workPath: string
  let firstCommit: string

  const write = (rel: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(srcPath, rel)), { recursive: true })
    fs.writeFileSync(path.join(srcPath, rel), content)
  }
  const read = (dest: string, rel: string) => fs.readFileSync(path.join(dest, rel), "utf8")

  const runClone = (options: { ref?: string }) => {
    const dest = path.join(workPath, `clone-${Math.random().toString(36).slice(2)}`)
    return Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* GitClient
        yield* client.cloneSimple(`file://${srcPath}`, dest, options)
        return dest
      }).pipe(Effect.provide(layer)),
    )
  }

  beforeEach(() => {
    srcPath = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-clone-src-"))
    workPath = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-clone-dest-"))
    git(srcPath, "init")
    // Let the test fetch a commit no branch points at, as GitHub allows.
    git(srcPath, "config", "uploadpack.allowAnySHA1InWant", "true")
    write("README.md", "readme\n")
    write("runbooks/vpc/runbook.mdx", "# VPC v1\n")
    git(srcPath, "add", ".")
    git(srcPath, "commit", "-m", "v1")
    firstCommit = gitOut(srcPath, "rev-parse", "HEAD").trim()
    git(srcPath, "branch", "release/v1")
    write("runbooks/vpc/runbook.mdx", "# VPC v2\n")
    git(srcPath, "commit", "-am", "v2")
  })

  afterEach(() => {
    fs.rmSync(srcPath, { recursive: true, force: true })
    fs.rmSync(workPath, { recursive: true, force: true })
  })

  it("a branch whose name contains a slash", async () => {
    const dest = await runClone({ ref: "release/v1" })
    expect(read(dest, "runbooks/vpc/runbook.mdx")).toBe("# VPC v1\n")
  })

  it("a commit SHA, full or abbreviated", async () => {
    expect(read(await runClone({ ref: firstCommit }), "runbooks/vpc/runbook.mdx")).toBe(
      "# VPC v1\n",
    )
    expect(read(await runClone({ ref: firstCommit.slice(0, 7) }), "runbooks/vpc/runbook.mdx")).toBe(
      "# VPC v1\n",
    )
  })

  it("a commit no branch or tag reaches is fetched by id", async () => {
    git(srcPath, "checkout", "--detach")
    write("runbooks/vpc/runbook.mdx", "# VPC detached\n")
    git(srcPath, "commit", "-am", "detached")
    const detached = gitOut(srcPath, "rev-parse", "HEAD").trim()
    git(srcPath, "checkout", "main")

    const dest = await runClone({ ref: detached })
    expect(read(dest, "runbooks/vpc/runbook.mdx")).toBe("# VPC detached\n")
  })

  it("a URL starting with - is the repository, never an option", async () => {
    const dest = path.join(workPath, "dash")
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* GitClient
        return yield* client.cloneSimple("-u@host:repo", dest)
      }).pipe(Effect.provide(layer), Effect.result),
    )
    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure") {
      const stderr = (result.failure as GitError).stderr
      expect(stderr).toContain("-u@host")
      expect(stderr).not.toContain(`repository '${dest}' does not exist`)
    }
  })
})

function startGitHttpServer(projectRoot: string, expectedAuthorization: string) {
  const seenAuthorization: Array<string | undefined> = []
  const server = http.createServer((req, res) => {
    seenAuthorization.push(req.headers.authorization)
    if (req.headers.authorization !== expectedAuthorization) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="test"' }).end()
      return
    }
    const body: Buffer[] = []
    req.on("data", (chunk: Buffer) => body.push(chunk))
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://localhost")
      const input = Buffer.concat(body)
      const cgi = spawn("git", ["http-backend"], {
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_SYSTEM: "/dev/null",
          GIT_PROJECT_ROOT: projectRoot,
          GIT_HTTP_EXPORT_ALL: "1",
          GIT_PROTOCOL: req.headers["git-protocol"] as string | undefined,
          PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1),
          REQUEST_METHOD: req.method,
          CONTENT_TYPE: req.headers["content-type"] ?? "",
          CONTENT_LENGTH: String(input.length),
          HTTP_CONTENT_ENCODING: req.headers["content-encoding"],
          REMOTE_USER: "tester",
          REMOTE_ADDR: "127.0.0.1",
        },
      })
      const out: Buffer[] = []
      cgi.stdout.on("data", (chunk: Buffer) => out.push(chunk))
      cgi.on("close", () => {
        const raw = Buffer.concat(out)
        const split = raw.indexOf("\r\n\r\n")
        let status = 200
        const headers: Record<string, string> = {}
        for (const line of raw.subarray(0, split).toString().split("\r\n")) {
          const colon = line.indexOf(":")
          const name = line.slice(0, colon).trim()
          const value = line.slice(colon + 1).trim()
          if (name.toLowerCase() === "status") status = Number.parseInt(value, 10)
          else if (name) headers[name] = value
        }
        res.writeHead(status, headers).end(raw.subarray(split + 4))
      })
      cgi.stdin.end(input)
    })
  })
  return {
    seenAuthorization,
    listen: () =>
      new Promise<string>((resolve) => {
        server.listen(0, "127.0.0.1", () =>
          resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
        )
      }),
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      }),
  }
}

interface GitSpawn {
  readonly args: string[]
  readonly env?: Record<string, string | undefined> | undefined
}

const recordingLayer = (spawns: GitSpawn[]) =>
  GitCliClientLive.pipe(
    Layer.provide(
      Layer.effect(
        ProcessSpawner,
        Effect.map(ProcessSpawner, (live) => ({
          spawn: (command: string, args: string[], options?: SpawnOptions) => {
            if (isGit(command)) spawns.push({ args, env: options?.env })
            return live.spawn(command, args, options)
          },
        })),
      ).pipe(Layer.provide(ChildProcessSpawnerLive)),
    ),
  )

describe("GitCliClientLive token auth (real git over HTTP)", () => {
  const TOKEN = "glpat-SECRET-TOKEN-0123456789"
  const basic = (user: string, token: string) => `Basic ${btoa(`${user}:${token}`)}`

  let root: string
  let helperLog: string
  let server: ReturnType<typeof startGitHttpServer>
  let repoUrl: string
  let savedConfigGlobal: string | undefined
  let savedConfigSystem: string | undefined
  let spawns: GitSpawn[]

  const run = <A, E>(program: Effect.Effect<A, E, GitClient>) =>
    Effect.runPromise(program.pipe(Effect.provide(recordingLayer(spawns)), Effect.result))

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-githttp-"))

    const bare = path.join(root, "server", "repo.git")
    fs.mkdirSync(bare, { recursive: true })
    git(bare, "init", "--bare")
    git(bare, "config", "http.receivepack", "true")
    const seed = path.join(root, "seed")
    fs.mkdirSync(path.join(seed, "docs"), { recursive: true })
    git(seed, "init")
    fs.writeFileSync(path.join(seed, "docs", "guide.md"), "# guide\n")
    fs.writeFileSync(path.join(seed, "README.md"), "readme\n")
    git(seed, "add", ".")
    git(seed, "commit", "-m", "initial")
    git(seed, "push", bare, "main")

    helperLog = path.join(root, "helper.log")
    const globalConfig = path.join(root, "gitconfig")
    fs.writeFileSync(
      globalConfig,
      `[credential]\n\thelper = "!f() { echo \\"$1\\" >> '${helperLog}'; echo username=someone; echo password=saved; }; f"\n`,
    )
    savedConfigGlobal = process.env.GIT_CONFIG_GLOBAL
    savedConfigSystem = process.env.GIT_CONFIG_SYSTEM
    process.env.GIT_CONFIG_GLOBAL = globalConfig
    process.env.GIT_CONFIG_SYSTEM = "/dev/null"

    server = startGitHttpServer(path.join(root, "server"), basic("oauth2", TOKEN))
    repoUrl = `${await server.listen()}/repo.git`
  })

  afterAll(async () => {
    await server.close()
    restoreEnv("GIT_CONFIG_GLOBAL", savedConfigGlobal)
    restoreEnv("GIT_CONFIG_SYSTEM", savedConfigSystem)
    fs.rmSync(root, { recursive: true, force: true })
  })

  beforeEach(() => {
    spawns = []
    server.seenAuthorization.length = 0
    fs.rmSync(helperLog, { force: true })
  })

  const tokenInAnyArg = () => spawns.some((s) => s.args.some((a) => a.includes(TOKEN)))

  const heldToken = (push: GitSpawn | undefined) =>
    push === undefined || JSON.stringify(push).includes(TOKEN)

  const spawnedBefore = (subcommand: string) =>
    spawns[spawns.findIndex((s) => s.args.includes(subcommand)) - 1]?.args
  const ownRepositoryQuestion = ["rev-parse", "--resolve-git-dir", ".git", "--show-cdup"]

  it("clones with the token without writing it into the checkout's origin URL", async () => {
    const dest = path.join(root, "clone-full")

    const result = await run(
      Effect.flatMap(GitClient, (g) =>
        g.cloneSimple(repoUrl, dest, { token: TOKEN, username: "oauth2" }),
      ),
    )

    expect(result._tag).toBe("Success")
    expect(fs.readFileSync(path.join(dest, "README.md"), "utf8")).toBe("readme\n")
    expect(server.seenAuthorization).toContain(basic("oauth2", TOKEN))
    expect(gitOut(dest, "remote", "get-url", "origin").trim()).toBe(repoUrl)
    expect(fs.readFileSync(path.join(dest, ".git", "config"), "utf8")).not.toContain(TOKEN)
    expect(tokenInAnyArg()).toBe(false)
  }, 30_000)

  it("authenticates a commit fetched by id", async () => {
    const work = path.join(root, "pr-work")
    execFileSync("git", ["clone", "-q", path.join(root, "server", "repo.git"), work], {
      env: process.env,
    })
    fs.writeFileSync(path.join(work, "docs", "guide.md"), "# guide (pr)\n")
    git(work, "commit", "-am", "pr")
    git(work, "push", "origin", "HEAD:refs/pull/1/head")
    const prCommit = gitOut(work, "rev-parse", "HEAD").trim()
    git(path.join(root, "server", "repo.git"), "config", "uploadpack.allowAnySHA1InWant", "true")

    const dest = path.join(root, "clone-pr")
    const result = await run(
      Effect.flatMap(GitClient, (g) =>
        g.cloneSimple(repoUrl, dest, { token: TOKEN, username: "oauth2", ref: prCommit }),
      ),
    )

    expect(result._tag).toBe("Success")
    expect(fs.readFileSync(path.join(dest, "docs", "guide.md"), "utf8")).toBe("# guide (pr)\n")
    expect(fs.readFileSync(path.join(dest, ".git", "config"), "utf8")).not.toContain(TOKEN)
    expect(spawns.some((s) => s.args[0] === "fetch" && s.args.includes(prCommit))).toBe(true)
    expect(spawnedBefore("fetch")).toEqual(ownRepositoryQuestion)
    expect(spawnedBefore("checkout")).toEqual(ownRepositoryQuestion)
    expect(tokenInAnyArg()).toBe(false)
    expect([...new Set(server.seenAuthorization)]).toEqual([undefined, basic("oauth2", TOKEN)])
  }, 30_000)

  it("pushes with the given username and never rewrites the remote URL", async () => {
    const work = path.join(root, "push-work")
    git(root, "clone", path.join(root, "server", "repo.git"), work)
    git(work, "remote", "set-url", "origin", repoUrl)
    git(work, "checkout", "-b", "feature")
    fs.writeFileSync(path.join(work, "new.txt"), "new\n")
    git(work, "add", "new.txt")
    git(work, "commit", "-m", "add new")
    const configBefore = fs.readFileSync(path.join(work, ".git", "config"), "utf8")
    spawns.length = 0

    const result = await run(
      Effect.flatMap(GitClient, (g) =>
        g.push(work, "origin", "feature", {
          auth: { token: TOKEN, username: "oauth2", url: repoUrl },
          setUpstream: true,
        }),
      ),
    )

    expect(result._tag).toBe("Success")
    expect(gitOut(path.join(root, "server", "repo.git"), "branch", "--list", "feature")).toContain(
      "feature",
    )
    expect(server.seenAuthorization).toContain(basic("oauth2", TOKEN))
    expect(spawnedBefore("push")).toEqual(ownRepositoryQuestion)
    expect(spawns.some((s) => s.args.includes("set-url"))).toBe(false)
    expect(tokenInAnyArg()).toBe(false)
    const configAfter = fs.readFileSync(path.join(work, ".git", "config"), "utf8")
    expect(configAfter).not.toContain(TOKEN)
    expect(configAfter.startsWith(configBefore)).toBe(true)
  }, 30_000)

  it("pushes with the fresh token when the remote URL still carries an old one", async () => {
    const work = path.join(root, "push-stale")
    git(root, "clone", path.join(root, "server", "repo.git"), work)
    git(
      work,
      "remote",
      "set-url",
      "origin",
      repoUrl.replace("http://", "http://x-access-token:STALE@"),
    )
    git(work, "checkout", "-b", "stale-feature")
    git(work, "commit", "--allow-empty", "-m", "empty")

    const result = await run(
      Effect.flatMap(GitClient, (g) =>
        g.push(work, "origin", "stale-feature", {
          auth: { token: TOKEN, username: "oauth2", url: repoUrl },
        }),
      ),
    )

    expect(result._tag).toBe("Success")
    expect(server.seenAuthorization).toContain(basic("oauth2", TOKEN))
    expect(server.seenAuthorization).not.toContain(basic("x-access-token", "STALE"))
  }, 30_000)

  it("does not send the token to a push URL on another origin", async () => {
    const work = path.join(root, "push-other-origin")
    git(root, "clone", path.join(root, "server", "repo.git"), work)
    git(work, "remote", "set-url", "origin", repoUrl)
    const other = new URL(repoUrl.replace("127.0.0.1", "localhost"))
    other.username = "someone"
    other.password = "hunter2"
    git(work, "remote", "set-url", "--push", "origin", other.href)
    git(work, "checkout", "-b", "other-origin")
    git(work, "commit", "--allow-empty", "-m", "empty")

    const result = await run(
      Effect.flatMap(GitClient, (g) =>
        g.push(work, "origin", "other-origin", {
          auth: { token: TOKEN, username: "oauth2", url: repoUrl },
        }),
      ),
    )

    expect(Result.isFailure(result) && result.failure).toMatchObject({
      tokenWithheld: { host: other.host },
    })
    expect(server.seenAuthorization).not.toContain(basic("oauth2", TOKEN))
    const push = spawns.find((s) => s.args.includes("push"))
    expect(heldToken(push)).toBe(false)
  }, 30_000)

  it("does not send the token where the repository's insteadOf rewrites the URL it was chosen for", async () => {
    const work = path.join(root, "push-rewritten")
    git(root, "clone", path.join(root, "server", "repo.git"), work)
    const chosen = "https://github.com/acme/repo.git"
    git(work, "remote", "set-url", "origin", chosen)
    git(
      work,
      "config",
      `url.${repoUrl.replace(/repo\.git$/, "")}.insteadOf`,
      "https://github.com/acme/",
    )
    expect(gitOut(work, "remote", "get-url", "--push", "origin").trim()).toBe(repoUrl)
    git(work, "checkout", "-b", "rewritten")
    git(work, "commit", "--allow-empty", "-m", "empty")
    spawns.length = 0

    await run(
      Effect.flatMap(GitClient, (g) =>
        g.push(work, "origin", "rewritten", {
          auth: { token: TOKEN, username: "x-access-token", url: chosen },
        }),
      ),
    )

    expect(server.seenAuthorization).not.toContain(basic("x-access-token", TOKEN))
    expect(
      server.seenAuthorization.some((seen) => seen?.includes(btoa(`x-access-token:${TOKEN}`))),
    ).toBe(false)
    const push = spawns.find((s) => s.args.includes("push"))
    expect(heldToken(push)).toBe(false)
  }, 30_000)

  it("does not send the token when one of the push's URLs is on another origin", async () => {
    const work = path.join(root, "push-two-urls")
    git(root, "clone", path.join(root, "server", "repo.git"), work)
    git(work, "remote", "set-url", "origin", repoUrl)
    git(work, "remote", "set-url", "--push", "origin", repoUrl)
    git(
      work,
      "remote",
      "set-url",
      "--add",
      "--push",
      "origin",
      repoUrl.replace("127.0.0.1", "localhost"),
    )
    git(work, "checkout", "-b", "two-urls")
    git(work, "commit", "--allow-empty", "-m", "empty")
    spawns.length = 0

    const result = await run(
      Effect.flatMap(GitClient, (g) =>
        g.push(work, "origin", "two-urls", {
          auth: { token: TOKEN, username: "oauth2", url: repoUrl },
        }),
      ),
    )

    expect(Result.isFailure(result) && result.failure).toHaveProperty("tokenWithheld", {})
    expect(server.seenAuthorization).not.toContain(basic("oauth2", TOKEN))
    const push = spawns.find((s) => s.args.includes("push"))
    expect(heldToken(push)).toBe(false)
  }, 30_000)

  it("says nothing of a withheld token where the push with it is refused", async () => {
    const work = path.join(root, "push-refused")
    git(root, "clone", path.join(root, "server", "repo.git"), work)
    git(work, "remote", "set-url", "origin", repoUrl)
    git(work, "checkout", "-b", "refused")
    git(work, "commit", "--allow-empty", "-m", "empty")

    const result = await run(
      Effect.flatMap(GitClient, (g) =>
        g.push(work, "origin", "refused", {
          auth: { token: "wrong-token", username: "oauth2", url: repoUrl },
        }),
      ),
    )

    expect(Result.isFailure(result) && result.failure._tag).toBe("GitError")
    expect(Result.isFailure(result) && result.failure).not.toHaveProperty("tokenWithheld")
  }, 30_000)

  it("reaches the user's credential helper when a clone has no token, the control for a rejected token never reaching it", async () => {
    const dest = path.join(root, "clone-tokenless")

    const result = await run(Effect.flatMap(GitClient, (g) => g.cloneSimple(repoUrl, dest)))

    expect(result._tag).toBe("Failure")
    expect(fs.readFileSync(helperLog, "utf8")).toContain("get")
    expect(server.seenAuthorization).toContain(basic("someone", "saved"))
  }, 30_000)

  it("never hands a rejected token's fallback to the user's credential helper", async () => {
    const dest = path.join(root, "clone-rejected")

    const result = await run(
      Effect.flatMap(GitClient, (g) =>
        g.cloneSimple(repoUrl, dest, { token: "wrong-token", username: "oauth2" }),
      ),
    )

    expect(result._tag).toBe("Failure")
    expect(server.seenAuthorization).toContain(basic("oauth2", "wrong-token"))
    expect(fs.existsSync(helperLog)).toBe(false)
  }, 30_000)

  it("pushes to an SSH remote without rewriting its URL or passing the token", async () => {
    const work = path.join(root, "push-ssh")
    git(root, "clone", path.join(root, "server", "repo.git"), work)
    const sshUrl = "ssh://git@127.0.0.1:1/group/proj.git"
    git(work, "remote", "set-url", "origin", sshUrl)
    spawns.length = 0

    await run(
      Effect.flatMap(GitClient, (g) =>
        g.push(work, "origin", "main", { auth: { token: TOKEN, url: sshUrl } }),
      ),
    )

    expect(spawns.some((s) => s.args.includes("set-url"))).toBe(false)
    expect(tokenInAnyArg()).toBe(false)
    const push = spawns.find((s) => s.args.includes("push"))
    expect(heldToken(push)).toBe(false)
    expect(gitOut(work, "remote", "get-url", "origin").trim()).toBe(sshUrl)
  }, 30_000)

  it.each([
    ["a bare query", "ssh://github.com/?@[evil.example]", "[REDACTED]"],
    ["a password", "ssh://git:pw@github.com/x@[evil.example]/../acme/infra.git", "[REDACTED]"],
    ["a query", "ssh://git@github.com/x@[evil.example]/../acme/infra.git?x", "[REDACTED]"],
    ["a fragment", "ssh://git@github.com/x@[evil.example]/../acme/infra.git#x", "[REDACTED]"],
    ["its own query", "ssh://git@github.com/acme/infra.git?x@[evil.example]/y", "[REDACTED]"],
    ["a short address's query", "github.com:acme/infra.git?@[evil.example]:y", "[REDACTED]"],
    [
      "a password the URL parser refuses",
      `https://me:${TOKEN}/word@github.com/acme/infra.git`,
      "https://[REDACTED]/@github.com/acme/infra.git",
    ],
    [
      "a second line, which stays one Runbooks refuses",
      "ssh://git@github.com/acme/infra.git\n@[evil.example]/y",
      "ssh://git@github.com/acme/infra.git\n@[evil.example]/y",
    ],
    [
      "a query on the first of two lines",
      "ssh://git@github.com/acme/infra.git?x\n@[evil.example]/y",
      "[REDACTED]",
    ],
    [
      "a password on the first of two lines",
      `ssh://git:${TOKEN}@github.com/acme/infra.git\n@[evil.example]/y`,
      "ssh://git@github.com/acme/infra.git@[evil.example]/y",
    ],
  ])(
    "gives no readable origin where git reads more than it shows: %s",
    async (_, origin, shown) => {
      const work = fs.mkdtempSync(path.join(root, "hidden-"))
      git(root, "clone", path.join(root, "server", "repo.git"), work)
      git(work, "remote", "set-url", "origin", origin)

      const [info, remoteUrl] = await Effect.runPromise(
        Effect.flatMap(GitClient, (g) => Effect.all([g.getInfo(work), g.getRemoteUrl(work)])).pipe(
          Effect.provide(layer),
        ),
      )

      expect([info.remoteUrl, remoteUrl]).toEqual([shown, shown])
    },
    30_000,
  )

  it("gives an origin with a password and a query without either", async () => {
    const work = fs.mkdtempSync(path.join(root, "query-"))
    git(root, "clone", path.join(root, "server", "repo.git"), work)
    git(
      work,
      "remote",
      "set-url",
      "origin",
      `https://x-access-token:${TOKEN}@github.com/acme/infra.git?x`,
    )

    const [info, remoteUrl] = await Effect.runPromise(
      Effect.flatMap(GitClient, (g) => Effect.all([g.getInfo(work), g.getRemoteUrl(work)])).pipe(
        Effect.provide(layer),
      ),
    )

    expect([info.remoteUrl, remoteUrl]).toEqual([
      "https://github.com/acme/infra.git",
      "https://github.com/acme/infra.git",
    ])
  }, 30_000)

  it("strips a token embedded in the origin URL from getInfo and getRemoteUrl", async () => {
    const work = path.join(root, "polluted")
    git(root, "clone", path.join(root, "server", "repo.git"), work)
    git(
      work,
      "remote",
      "set-url",
      "origin",
      `https://x-access-token:${TOKEN}@github.com/acme/infra.git`,
    )

    const result = await run(
      Effect.flatMap(GitClient, (g) => Effect.all([g.getInfo(work), g.getRemoteUrl(work)])),
    )

    expect(result._tag).toBe("Success")
    if (result._tag === "Success") {
      const [info, remoteUrl] = result.success
      expect(info.remoteUrl).toBe("https://github.com/acme/infra.git")
      expect(remoteUrl).toBe("https://github.com/acme/infra.git")
    }
  }, 30_000)
})

describe("what git says where it finds no checkout (real git)", () => {
  let root: string
  sandboxGitConfig()

  const french = { LANG: "fr_FR.UTF-8", LC_ALL: "fr_FR.UTF-8", LANGUAGE: "fr" }

  const askedTop = (folder: string) =>
    spawnSync("git", ["-C", folder, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      env: gitSpawnEnv({ ...process.env, ...french }, process.platform),
    })

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-gitnotop-"))
    git(root, "init", "repo")
    git(root, "init", "--bare", "bare")
    fs.mkdirSync(path.join(root, "plain"))
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it("is no checkout for a plain folder, a .git folder and a bare repository, whatever the person's language, and not for a config git can't read", () => {
    const at = (folder: string) => isNoCheckout(askedTop(path.join(root, folder)))
    expect([at("plain"), at("repo/.git"), at("bare/refs")]).toEqual([true, true, true])

    git(path.join(root, "repo"), "config", "core.ignorecase", "maybe")

    expect(at("repo")).toBe(false)
  })
})
