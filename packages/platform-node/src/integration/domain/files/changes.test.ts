import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test"
import { execFileSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"
import { Effect, Layer, Schema } from "effect"
import { readRepositoryChanges, repositoryChangeSummary } from "@runbooks/core/domain/files/changes"
import { LIMITS, RepositoryChanges } from "@runbooks/core/protocol"
import { GitClient } from "@runbooks/core/services/GitClient"
import { ProcessSpawner, type SpawnOptions } from "@runbooks/core/services/ProcessSpawner"
import { ChildProcessSpawnerLive } from "../../../layers/ChildProcessSpawner.ts"
import { GitCliClientLive } from "../../../layers/GitCliClient.ts"
import { NodeFileSystemLive } from "../../../layers/NodeFileSystem.ts"

// Real git processes, several per test: more than bun's 5 s default under load.
setDefaultTimeout(30_000)

// A repository's changes read with real git and the real filesystem, for
// what only they show: porcelain status, a staged rename, an untracked
// file, a symbolic link to a file outside the repository, a binary file.
// git runs with a sandboxed HOME, the test's own global config and no
// system config.
const ENV_KEYS = ["HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"]
const saved = new Map<string, string | undefined>()
let root = ""
const at = (...parts: string[]) => nodePath.join(root, ...parts)
const git = (...args: string[]) => execFileSync("git", args, { cwd: at("repo"), stdio: "pipe" })

const MAIN_TF = 'provider "aws" {\n  region = "us-east-1"\n}\n'

beforeEach(() => {
  for (const key of ENV_KEYS) saved.set(key, process.env[key])
  root = nodeFs.realpathSync(nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "runbooks-changes-")))
  nodeFs.mkdirSync(at("home"))
  nodeFs.writeFileSync(
    at("gitconfig"),
    "[user]\n\tname = Test\n\temail = test@example.com\n[commit]\n\tgpgSign = false\n[init]\n\tdefaultBranch = main\n",
  )
  process.env.HOME = at("home")
  process.env.GIT_CONFIG_GLOBAL = at("gitconfig")
  process.env.GIT_CONFIG_NOSYSTEM = "1"
  delete process.env.GIT_CONFIG_SYSTEM
  nodeFs.mkdirSync(at("outside"))
  nodeFs.writeFileSync(at("outside", "secret.txt"), "secret\n")
  nodeFs.mkdirSync(at("repo", "modules"), { recursive: true })
  nodeFs.writeFileSync(at("repo", "main.tf"), MAIN_TF)
  nodeFs.writeFileSync(at("repo", "old.txt"), "remove me\n")
  nodeFs.writeFileSync(at("repo", "was.txt"), "moved\n")
  nodeFs.writeFileSync(at("repo", "logo.png"), Buffer.from([0x89, 0x50, 0x00, 0x01]))
  nodeFs.writeFileSync(at("repo", "modules", "vpc.tf"), "# vpc\n")
  git("init", "-q")
  git("add", ".")
  git("commit", "-q", "-m", "init")
})

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  nodeFs.rmSync(root, { recursive: true, force: true })
})

/** The arguments of each git the read runs. */
const spawned: Array<ReadonlyArray<string>> = []

/** Real git, each git noted in `spawned`, and the real filesystem. */
const realGit = Layer.merge(
  NodeFileSystemLive,
  GitCliClientLive.pipe(
    Layer.provide(
      Layer.effect(
        ProcessSpawner,
        Effect.gen(function* () {
          const inner = yield* ProcessSpawner
          return {
            spawn: (command: string, args: string[], options?: SpawnOptions) => {
              if (command === "git") spawned.push(args)
              return inner.spawn(command, args, options)
            },
          }
        }),
      ).pipe(Layer.provide(ChildProcessSpawnerLive)),
    ),
  ),
)

/** The repository's changes, read with real git and the real filesystem. */
const reading = Effect.suspend(() => readRepositoryChanges(at("repo"))).pipe(
  Effect.provide(realGit),
)
const read = () => Effect.runPromise(reading)

describe("reading a repository's changed files with real git", () => {
  it("lists what changed against the commit, staged or not, with its lines, and reads nothing outside the repository", async () => {
    nodeFs.writeFileSync(at("repo", "main.tf"), MAIN_TF.replace("us-east-1", "eu-west-1"))
    nodeFs.writeFileSync(at("repo", "added.txt"), "new file\n")
    nodeFs.rmSync(at("repo", "old.txt"))
    git("mv", "was.txt", "moved.txt")
    nodeFs.writeFileSync(at("repo", "logo.png"), Buffer.from([0x89, 0x50, 0x00, 0x02]))
    nodeFs.symlinkSync(at("outside", "secret.txt"), at("repo", "leak.txt"))

    const changes = await read()
    expect(changes.folder).toBe(at("repo"))
    expect(changes.total).toBe(7)
    expect(changes.files.map(({ path, change, diff }) => [path, change, diff._tag])).toEqual([
      ["added.txt", "created", "Lines"],
      ["leak.txt", "created", "Unreadable"],
      ["logo.png", "modified", "Binary"],
      ["main.tf", "modified", "Lines"],
      ["moved.txt", "created", "Lines"],
      ["old.txt", "deleted", "Lines"],
      ["was.txt", "deleted", "Lines"],
    ])
    const byPath = new Map(changes.files.map((file) => [file.path, file]))
    expect(byPath.get("main.tf")).toEqual({
      path: "main.tf",
      change: "modified",
      additions: 1,
      deletions: 1,
      diff: {
        _tag: "Lines",
        lines: [
          { kind: "context", text: 'provider "aws" {' },
          { kind: "deletion", text: '  region = "us-east-1"' },
          { kind: "addition", text: '  region = "eu-west-1"' },
          { kind: "context", text: "}" },
        ],
      },
    })
    expect(byPath.get("old.txt")?.diff).toEqual({
      _tag: "Lines",
      lines: [{ kind: "deletion", text: "remove me" }],
    })
    expect(byPath.get("was.txt")?.diff).toEqual({
      _tag: "Lines",
      lines: [{ kind: "deletion", text: "moved" }],
    })
    expect(byPath.get("leak.txt")?.diff).toEqual({
      _tag: "Unreadable",
      reason: "It leads outside the repository.",
    })
    expect(JSON.stringify(changes)).not.toContain("secret")
    expect(Schema.decodeUnknownSync(RepositoryChanges)(changes)).toEqual(changes)
  })

  it("reads the committed version of the files it lists only, past its bound, in one diff", async () => {
    const count = LIMITS.maxRepositoryChanges + 20
    const paths = Array.from({ length: count }, (_, i) => `f${String(i).padStart(3, "0")}.txt`)
    for (const path of paths) nodeFs.writeFileSync(at("repo", path), "before\n")
    git("add", ".")
    git("commit", "-q", "-m", "many")
    for (const path of paths) nodeFs.writeFileSync(at("repo", path), "after\n")
    spawned.length = 0
    const changes = await read()
    expect(changes.total).toBe(count)
    expect(changes.files.map(({ path, diff }) => [path, diff._tag])).toEqual(
      paths.slice(0, LIMITS.maxRepositoryChanges).map((path) => [path, "Lines"]),
    )
    const shows = spawned.filter((args) => args.includes("show"))
    expect(shows).toHaveLength(LIMITS.maxRepositoryChanges)
    expect(shows.some((args) => args.some((arg) => arg.endsWith(`:${paths.at(-1)}`)))).toBe(false)
    expect(spawned.filter((args) => args.includes("diff"))).toHaveLength(1)
    // Each show is one git: the repository's config is read once for them all.
    expect(spawned.length).toBeLessThan(LIMITS.maxRepositoryChanges + 20)
  }, 120_000)

  it("reads a modified file whose committed text is more than a mebibyte as too large, with git's counts, not as a git failure", async () => {
    // Past the 1,048,576 characters of a file's committed text that GitClient's diff holds.
    const big = `${"x".repeat(1_200_000)}\n`
    nodeFs.writeFileSync(at("repo", "big.log"), big)
    git("add", ".")
    git("commit", "-q", "-m", "big")
    nodeFs.writeFileSync(at("repo", "big.log"), `${big}one more line\n`)
    nodeFs.writeFileSync(at("repo", "main.tf"), MAIN_TF.replace("us-east-1", "eu-west-1"))

    const changes = await read()
    expect(
      changes.files.map(({ path, diff, additions, deletions }) => [
        path,
        diff._tag,
        additions,
        deletions,
      ]),
    ).toEqual([
      ["big.log", "TooLarge", 1, 0],
      ["main.tf", "Lines", 1, 1],
    ])
  })

  it("is empty for a repository with nothing changed", async () => {
    expect(await read()).toEqual({ folder: at("repo"), files: [], total: 0 })
  })

  it("fails with the folder when it is not a repository", async () => {
    nodeFs.rmSync(at("repo", ".git"), { recursive: true, force: true })
    const failed = await Effect.runPromise(Effect.flip(reading))
    expect(failed._tag).toBe("RepositoryUnreadable")
    expect(failed.message).toStartWith(`git could not list the changes in ${at("repo")}`)
  })
})

describe("summarizing a repository's changes with real git", () => {
  const summarize = (base: string | undefined) =>
    Effect.runPromise(
      Effect.suspend(() => repositoryChangeSummary(at("repo"), base)).pipe(Effect.provide(realGit)),
    )
  /** A commit of `file` on the branch `work`, which main doesn't have. */
  const commit = (file: string) => {
    nodeFs.writeFileSync(at("repo", file), `${file}\n`)
    git("add", file)
    git("commit", "-q", "-m", file)
  }

  it("counts the files and lines the commit would carry, names a repository of its own it leaves out, and counts the commits the branch has that main hasn't", async () => {
    git("switch", "-q", "-c", "work")
    commit("a.txt")
    commit("b.txt")
    nodeFs.writeFileSync(at("repo", "main.tf"), MAIN_TF.replace("us-east-1", "eu-west-1"))
    nodeFs.writeFileSync(at("repo", "new.txt"), "one\ntwo\n")
    nodeFs.rmSync(at("repo", "old.txt"))
    // A repository of its own, which git lists as one folder, and the run does not commit.
    nodeFs.mkdirSync(at("repo", "vendor", "lib"), { recursive: true })
    nodeFs.writeFileSync(at("repo", "vendor", "lib", "x.txt"), "x\n")
    execFileSync("git", ["init", "-q"], { cwd: at("repo", "vendor", "lib"), stdio: "pipe" })
    expect(await summarize("main")).toEqual({
      files: 3,
      counted: 3,
      // main.tf +1 -1, new.txt +2, old.txt -1.
      additions: 3,
      deletions: 2,
      nested: ["vendor/lib"],
      nestedCount: 1,
      // What git add -A takes: the change, the new file and the deletion, in path order.
      listed: [
        { path: "main.tf", change: "modified" },
        { path: "new.txt", change: "created" },
        { path: "old.txt", change: "deleted" },
      ],
      ahead: 2,
    })
  })

  // The summary is asked for every 3 seconds. Diffing 500 modified files of
  // 400 KB in JavaScript took 43 seconds and over a gigabyte for each answer,
  // where git counts them itself in a fraction of a second.
  it("counts the lines of the tracked files from git's counts, reading no committed text and no file, and as the tab does", async () => {
    const count = 60
    const paths = Array.from({ length: count }, (_, i) => `big${String(i).padStart(2, "0")}.txt`)
    const text = (edit: string) =>
      Array.from({ length: 20_000 }, (_, i) => (i === 10_000 ? edit : `line ${i}`)).join("\n") +
      "\n"
    for (const path of paths) nodeFs.writeFileSync(at("repo", path), text("before"))
    git("add", ".")
    git("commit", "-q", "-m", "big files")
    for (const path of paths)
      nodeFs.writeFileSync(at("repo", path), text("after, and one more\nline"))
    nodeFs.rmSync(at("repo", "old.txt"))
    spawned.length = 0
    const summary = await summarize(undefined)
    expect(summary).toMatchObject({
      files: count + 1,
      counted: count + 1,
      // Each big file changes one line into two: +2 -1. old.txt -1.
      additions: 2 * count,
      deletions: count + 1,
    })
    expect(spawned.filter((args) => args.includes("show"))).toEqual([])
    const tab = await read()
    expect(tab.files.reduce((total, file) => total + file.additions, 0)).toBe(summary.additions)
    expect(tab.files.reduce((total, file) => total + file.deletions, 0)).toBe(summary.deletions)
  }, 120_000)

  // A file git has no counts for yet is counted by its lines, as git counts
  // a file it adds: 720 KB of 40,000 lines and 18 KB of 1,000 counted 1,000.
  it("counts the lines of untracked files, large ones too, as git counts them once they are added, a binary one with none", async () => {
    nodeFs.writeFileSync(at("repo", "large.log"), "a line of a long log\n".repeat(40_000))
    nodeFs.writeFileSync(at("repo", "small.log"), "a line of a short log\n".repeat(1_000))
    nodeFs.writeFileSync(at("repo", "blob.bin"), Buffer.from([0x89, 0x50, 0x00, 0x01]))
    nodeFs.writeFileSync(at("repo", "main.tf"), MAIN_TF.replace("us-east-1", "eu-west-1"))
    const summary = await summarize(undefined)
    expect(summary).toMatchObject({
      files: 4,
      counted: 4,
      additions: 40_000 + 1_000 + 1,
      deletions: 1,
    })
    // What git itself says of the same files, once they are added in intent.
    git("add", "-N", ".")
    const numstat = git("diff", "--numstat", "HEAD").toString()
    expect(numstat).toContain("40000\t0\tlarge.log")
    expect(numstat).toContain("-\t-\tblob.bin")
  })

  // git stores a link as one line, its target, wherever it leads.
  it("counts an untracked link as the one line git adds for it, to a file outside the repository or to none", async () => {
    nodeFs.symlinkSync(at("outside", "secret.txt"), at("repo", "far.link"))
    nodeFs.symlinkSync("missing.txt", at("repo", "dangling.link"))
    const summary = await summarize(undefined)
    expect(summary).toMatchObject({ files: 2, counted: 2, additions: 2, deletions: 0 })
    git("add", "-N", ".")
    const numstat = git("diff", "--numstat", "HEAD").toString()
    expect(numstat).toContain("1\t0\tfar.link")
    expect(numstat).toContain("1\t0\tdangling.link")
  })

  // git refreshes the index entry of a file whose time changed, and writes
  // the index back under index.lock: a person's own git, started while
  // that is held, fails with "Unable to create index.lock". The summary is
  // asked for every 3 seconds, so a read leaves the index as it found it.
  it("leaves .git/index as it was when a file's time has changed, for the summary and the changes", async () => {
    const index = () => nodeFs.readFileSync(at("repo", ".git", "index"))
    const touched = new Date("2020-01-01T00:00:00Z")
    nodeFs.utimesSync(at("repo", "main.tf"), touched, touched)
    nodeFs.writeFileSync(at("repo", "was.txt"), "moved, and edited\n")
    nodeFs.utimesSync(at("repo", "was.txt"), touched, touched)
    const before = index()
    // main.tf holds what it held, so it is no change; was.txt is one.
    expect(await summarize(undefined)).toMatchObject({ files: 1, additions: 1, deletions: 1 })
    expect(index().equals(before)).toBe(true)
    expect((await read()).files.map(({ path }) => path)).toEqual(["was.txt"])
    expect(index().equals(before)).toBe(true)
    // git diff of every path refreshes every entry that is stale, unlike one of the paths the read names.
    const everyPath = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* GitClient
        return yield* client.diff(at("repo"))
      }).pipe(Effect.provide(realGit)),
    )
    expect(everyPath.map(({ path }) => path)).toEqual(["was.txt"])
    expect(index().equals(before)).toBe(true)
    expect(nodeFs.existsSync(at("repo", ".git", "index.lock"))).toBe(false)
  })

  it("counts no commits for a base git has no branch for, or none", async () => {
    git("switch", "-q", "-c", "work")
    commit("a.txt")
    expect(await summarize("nope")).toMatchObject({ files: 0, ahead: 0 })
    expect(await summarize(undefined)).toMatchObject({ files: 0, ahead: 0 })
    expect(await summarize("main")).toMatchObject({ files: 0, ahead: 1 })
  })
})
