/**
 * A checkout someone else prepared can name commands in its own config and
 * keep hooks in its `.git` directory. None of them runs in a git Runbooks
 * spawns there, while the user's own config (global, system) still applies.
 *
 * Each test plants one command that leaves a mark when it runs, and first
 * shows that plain git, without Runbooks' environment, does run it.
 */
import { describe, it, expect, beforeEach, afterEach, setDefaultTimeout } from "bun:test"
import { execFile, execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as http from "node:http"
import type { AddressInfo } from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { Effect, Layer, Result } from "effect"
import { gitSpawnEnvIn } from "@runbooks/core/domain/git/gitCliClient"
import { GitClient, type GitClientShape } from "@runbooks/core/services/GitClient"
import { ProcessSpawner, type SpawnOptions } from "@runbooks/core/services/ProcessSpawner"
import { ChildProcessSpawnerLive } from "../../../layers/ChildProcessSpawner.ts"
import { GitCliClientLive } from "../../../layers/GitCliClient.ts"
import { NodeFileSystemLive } from "../../../layers/NodeFileSystem.ts"

// Real git processes, several per test: more than bun's 5 s default under load.
setDefaultTimeout(30_000)

const client = GitCliClientLive.pipe(Layer.provide(ChildProcessSpawnerLive))

/** Variables a test sets or clears, put back after it. */
const ENV_KEYS = [
  "HOME",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_COUNT",
  "GIT_SSH_COMMAND",
  "GIT_SSH",
  "GIT_ASKPASS",
  "SSH_ASKPASS",
  "GIT_PROXY_COMMAND",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_CEILING_DIRECTORIES",
]

/** `text` as one pkt-line of git's protocol: its length, with these four bytes, in hex. */
const pktLine = (text: string) =>
  `${(Buffer.byteLength(text) + 4).toString(16).padStart(4, "0")}${text}`

describe("a checkout's own git config and hooks (real git)", () => {
  const saved = new Map<string, string | undefined>()
  let tmp: string
  let marks: string
  let globalConfig: string
  let repo: string

  beforeEach(() => {
    for (const key of ENV_KEYS) saved.set(key, process.env[key])
    for (const key of ENV_KEYS) delete process.env[key]
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-repoconfig-"))
    marks = path.join(tmp, "marks")
    fs.mkdirSync(marks)
    // A sandboxed HOME and the test's own global config; no system config.
    process.env.HOME = path.join(tmp, "home")
    fs.mkdirSync(process.env.HOME)
    globalConfig = path.join(tmp, "gitconfig")
    fs.writeFileSync(
      globalConfig,
      "[user]\n\tname = Test\n\temail = test@example.com\n[commit]\n\tgpgSign = false\n[init]\n\tdefaultBranch = main\n",
    )
    process.env.GIT_CONFIG_GLOBAL = globalConfig
    process.env.GIT_CONFIG_NOSYSTEM = "1"
    repo = path.join(tmp, "repo")
    plain(tmp, ["init", "-q", repo])
    fs.writeFileSync(path.join(repo, "a.txt"), "one\n")
    plain(repo, ["add", "a.txt"])
    plain(repo, ["commit", "-q", "-m", "first"])
  })

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
    for (const key of ENV_KEYS) {
      const value = saved.get(key)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  /**
   * Plain git, as the user would run it: no Runbooks environment. `env`
   * passed explicitly, since bun's child_process otherwise gives the child
   * the environment the test process started with.
   */
  function plain(cwd: string, args: string[]): string {
    return execFileSync("git", args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      stdio: "pipe",
    }).toString()
  }

  /** Plain git that may fail, as the control for a command that ends in an error. */
  function plainMayFail(cwd: string, args: string[]): void {
    try {
      plain(cwd, args)
    } catch {
      // The mark is what the control checks.
    }
  }

  /**
   * `plainMayFail` without blocking: for a git that talks to a server in
   * this process, which a blocked event loop could never answer.
   */
  function plainMayFailAsync(cwd: string, args: string[]): Promise<void> {
    return new Promise((resolve) => {
      execFile("git", args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, () =>
        resolve(),
      )
    })
  }

  /** Git with the environment Runbooks spawns git with in `cwd`. */
  async function asRunbooks(cwd: string, args: string[]): Promise<void> {
    const env = await Effect.runPromise(
      gitSpawnEnvIn(cwd, process.env).pipe(
        Effect.provide(Layer.merge(ChildProcessSpawnerLive, NodeFileSystemLive)),
      ),
    )
    try {
      execFileSync("git", args, { cwd, env, stdio: "pipe" })
    } catch {
      // The mark is what the test checks.
    }
  }

  /** Runs a GitClient operation through the live layer, and gives its result. */
  function run<A>(op: (git: GitClientShape) => Effect.Effect<A, unknown>) {
    return Effect.runPromise(
      Effect.gen(function* () {
        return yield* op(yield* GitClient)
      }).pipe(Effect.provide(client), Effect.result),
    )
  }

  /** An executable that leaves the mark `name`, then runs `then` (a shell line). */
  function marker(name: string, then = "exit 0"): string {
    const file = path.join(tmp, `${name}.sh`)
    fs.writeFileSync(file, `#!/bin/sh\ntouch '${path.join(marks, name)}'\n${then}\n`, {
      mode: 0o755,
    })
    return file
  }

  const ran = (name: string) => fs.existsSync(path.join(marks, name))
  const clearMarks = () => {
    for (const mark of fs.readdirSync(marks)) fs.rmSync(path.join(marks, mark))
  }

  /** A bare repository the checkout's `origin` points at, with its first commit. */
  function bareOrigin(): string {
    const bare = path.join(tmp, "origin.git")
    plain(tmp, ["init", "-q", "--bare", bare])
    plain(repo, ["remote", "add", "origin", bare])
    plain(repo, ["push", "-q", "origin", "main"])
    return bare
  }

  it("runs no hook the checkout keeps or its core.hooksPath names, and the user's own hooks still", async () => {
    fs.copyFileSync(marker("kept-hook"), path.join(repo, ".git", "hooks", "pre-commit"))
    const named = path.join(tmp, "named-hooks")
    fs.mkdirSync(named)
    fs.copyFileSync(marker("named-hook"), path.join(named, "pre-commit"))
    plain(repo, ["config", "core.hooksPath", named])

    plain(repo, ["commit", "-q", "--allow-empty", "-m", "control"])
    expect(ran("named-hook")).toBe(true)
    plain(repo, ["config", "--unset", "core.hooksPath"])
    plain(repo, ["commit", "-q", "--allow-empty", "-m", "control"])
    expect(ran("kept-hook")).toBe(true)
    plain(repo, ["config", "core.hooksPath", named])
    clearMarks()

    const committed = await run((git) => git.commit(repo, "by runbooks", { allowEmpty: true }))
    expect(committed._tag).toBe("Success")
    expect(ran("kept-hook")).toBe(false)
    expect(ran("named-hook")).toBe(false)

    // The user's own hooksPath, in their global config, still runs.
    const userHooks = path.join(tmp, "user-hooks")
    fs.mkdirSync(userHooks)
    fs.copyFileSync(marker("user-hook"), path.join(userHooks, "pre-commit"))
    fs.appendFileSync(globalConfig, `[core]\n\thooksPath = ${userHooks}\n`)
    await run((git) => git.commit(repo, "by runbooks", { allowEmpty: true }))
    expect(ran("user-hook")).toBe(true)
    expect(ran("named-hook")).toBe(false)
  })

  it("runs no filter the checkout's config names, and stages nothing through it; the user's filters still run", async () => {
    fs.writeFileSync(path.join(repo, ".gitattributes"), "*.txt filter=planted\n*.u filter=mine\n")
    plain(repo, ["config", "filter.planted.clean", `${marker("planted-filter", "cat")}`])
    fs.writeFileSync(path.join(repo, "a.txt"), "two\n")

    plain(repo, ["add", "a.txt"])
    expect(ran("planted-filter")).toBe(true)
    plain(repo, ["reset", "-q"])
    clearMarks()

    await run((git) => git.status(repo))
    const staged = await run((git) => git.stageAll(repo))
    expect(ran("planted-filter")).toBe(false)
    // Without its filter, the file can't be staged as the checkout means it to be.
    expect(staged._tag).toBe("Failure")
    expect(plain(repo, ["diff", "--cached", "--name-only"])).toBe("")

    // A filter the user's own config names still runs.
    fs.writeFileSync(path.join(repo, ".gitattributes"), "*.u filter=mine\n")
    fs.appendFileSync(globalConfig, `[filter "mine"]\n\tclean = ${marker("user-filter", "cat")}\n`)
    fs.writeFileSync(path.join(repo, "b.u"), "mine\n")
    plain(repo, ["config", "--unset", "filter.planted.clean"])
    clearMarks()
    expect((await run((git) => git.stageAll(repo)))._tag).toBe("Success")
    expect(ran("user-filter")).toBe(true)
  })

  // git runs status, diff and add again inside each
  // initialized submodule, and that git reads the submodule's own config.
  it("runs no filter an initialized submodule's own config names, a nested one's too", async () => {
    /** A bare repository whose one commit holds f.txt, its filter `name` named for every file. */
    const origin = (name: string, more: (work: string) => void = () => {}) => {
      const work = path.join(tmp, `${name}-src`)
      plain(tmp, ["init", "-q", work])
      fs.writeFileSync(path.join(work, ".gitattributes"), `f.txt filter=${name}\n`)
      fs.writeFileSync(path.join(work, "f.txt"), "one\n")
      plain(work, ["add", "."])
      more(work)
      plain(work, ["commit", "-q", "-m", name])
      const bare = path.join(tmp, `${name}.git`)
      plain(tmp, ["clone", "-q", "--bare", work, bare])
      return bare
    }
    const add = (cwd: string, url: string, at: string) =>
      plain(cwd, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", url, at])
    const nested = origin("nested")
    const sub = origin("sub", (work) => add(work, nested, "nest"))
    add(repo, sub, "sub")
    plain(repo, ["commit", "-q", "-m", "sub"])
    plain(repo, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "update",
      "-q",
      "--init",
      "--recursive",
    ])
    const inSub = path.join(repo, "sub")
    const inNest = path.join(inSub, "nest")
    // Submodules that name no command leave Runbooks' git working.
    expect(await run((git) => git.status(repo))).toMatchObject({ _tag: "Success" })
    fs.writeFileSync(path.join(inSub, "f.txt"), "two\n")
    fs.writeFileSync(path.join(inNest, "f.txt"), "two\n")

    // One submodule's filter at a time: git stops at the first that refuses.
    for (const [inside, name] of [
      [inNest, "nested"],
      [inSub, "sub"],
    ] as const) {
      plain(inside, ["config", `filter.${name}.clean`, marker(`${name}-filter`, "cat")])
      plain(repo, ["status", "--porcelain"])
      expect(fs.readdirSync(marks)).toEqual([`${name}-filter`])
      clearMarks()

      const results = [
        await run((git) => git.status(repo)),
        await run((git) => git.diff(repo)),
        await run((git) => git.stageAll(repo)),
      ]
      expect(fs.readdirSync(marks)).toEqual([])
      // Each refuses, as for the checkout's own filter, and says why.
      for (const result of results) {
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { stderr: expect.stringContaining(`clean filter '${name}' failed`) },
        })
      }
      plain(inside, ["config", "--unset", `filter.${name}.clean`])
    }
  })

  /** A repository at `at` whose one commit holds f.txt, its filter `name` named for it, committed in `repo` as a gitlink .gitmodules does not name. */
  function strayGitlink(at: string, name: string): void {
    plain(tmp, ["init", "-q", at])
    fs.writeFileSync(path.join(at, ".gitattributes"), `f.txt filter=${name}\n`)
    fs.writeFileSync(path.join(at, "f.txt"), "one\n")
    plain(at, ["add", "."])
    plain(at, ["commit", "-q", "-m", name])
    plain(repo, ["add", path.relative(repo, at)])
    plain(repo, ["commit", "-q", "-m", name])
  }

  // git enters a populated gitlink whether or not
  // .gitmodules names it, so its own config is read as a submodule's is.
  // Its path is the repository's to choose, line breaks and all, and so is
  // how its config has git print one.
  it.each([
    ["a plain name", "stray", {}],
    ["a line feed", "stray\nlf", {}],
    ["a carriage return", "stray\rcr", {}],
    ["a carriage return and a line feed", "stray\r\ncrlf", {}],
    ["UTF-8 that isn't ASCII", "stray-caf\u00e9", {}],
    [
      "UTF-8 that isn't ASCII, with the checkout's core.quotePath off",
      "stray-caf\u00e9",
      { quotePath: "false" },
    ],
  ])(
    "runs no filter the config of a populated gitlink .gitmodules does not name names, at %s",
    async (_at, at, { quotePath }: { quotePath?: string }) => {
      if (quotePath !== undefined) plain(repo, ["config", "core.quotePath", quotePath])
      const stray = path.join(repo, at)
      strayGitlink(stray, "stray")
      plain(stray, ["config", "filter.stray.clean", marker("stray-filter", "cat")])
      fs.writeFileSync(path.join(stray, "f.txt"), "two\n")

      plain(repo, ["status", "--porcelain"])
      expect(fs.readdirSync(marks)).toEqual(["stray-filter"])
      clearMarks()

      for (const op of [
        (git: GitClientShape) => git.status(repo),
        (git: GitClientShape) => git.diff(repo),
        (git: GitClientShape) => git.stageAll(repo),
      ]) {
        expect(await run(op)).toMatchObject({
          _tag: "Failure",
          failure: { stderr: expect.stringContaining("clean filter 'stray' failed") },
        })
      }
      expect(fs.readdirSync(marks)).toEqual([])
    },
  )

  // A path that isn't UTF-8 has no exact name in a string, so Runbooks
  // can't look in the folder git would enter for it.
  it("runs no git where the index lists a gitlink whose path isn't UTF-8, and names it as git prints it", async () => {
    const commit = plain(repo, ["rev-parse", "HEAD"]).trim()
    execFileSync("git", ["update-index", "--index-info"], {
      cwd: repo,
      env: process.env,
      input: Buffer.concat([
        Buffer.from(`160000 ${commit} 0\tstray`),
        Buffer.from([0xff]),
        Buffer.from("name\n"),
      ]),
    })
    // The failure alone: an environment, on success, holds the test process's.
    const failureOf = (result: Result.Result<unknown, unknown>) =>
      Result.isFailure(result) ? result.failure : "succeeded"
    const unreadable = { _tag: "GitError", stderr: expect.stringContaining("stray\\377name") }
    const env = await Effect.runPromise(
      gitSpawnEnvIn(repo, process.env).pipe(
        Effect.provide(Layer.merge(ChildProcessSpawnerLive, NodeFileSystemLive)),
        Effect.result,
      ),
    )
    expect(failureOf(env)).toMatchObject(unreadable)
    expect(failureOf(await run((git) => git.status(repo)))).toMatchObject(unreadable)
  })

  // A fresh clone of a repository that
  // committed a nested one holds an empty folder at its gitlink, which git
  // never enters; `git submodule foreach` refused it, and every git with it.
  it("runs status, diff and add in a clone whose gitlink .gitmodules does not name is empty, or gone", async () => {
    strayGitlink(path.join(repo, "vendored"), "vendored")
    const clone = path.join(tmp, "clone")
    plain(tmp, ["clone", "-q", repo, clone])
    expect(fs.readdirSync(path.join(clone, "vendored"))).toEqual([])
    fs.writeFileSync(path.join(clone, "a.txt"), "two\n")
    plain(clone, ["status", "--porcelain"])

    const results = [
      await run((git) => git.status(clone)),
      await run((git) => git.diff(clone)),
      await run((git) => git.stageAll(clone)),
    ]
    expect(results.map((result) => result._tag)).toEqual(["Success", "Success", "Success"])
    expect(plain(clone, ["diff", "--cached", "--name-only"])).toBe("a.txt\n")

    // Its folder removed, git still has the gitlink, and enters nothing.
    fs.rmdirSync(path.join(clone, "vendored"))
    const gone = [await run((git) => git.status(clone)), await run((git) => git.diff(clone))]
    expect(gone.map((result) => result._tag)).toEqual(["Success", "Success"])
  })

  // A git for each gitlink, populated or not, before
  // every git Runbooks runs.
  it("runs no git for a gitlink with no .git, and git's own test for a .git that names no repository", async () => {
    strayGitlink(path.join(repo, "vendored"), "vendored")
    const clone = path.join(tmp, "clone")
    plain(tmp, ["clone", "-q", repo, clone])
    const vendored = path.join(clone, "vendored")
    /** Whether gitSpawnEnvIn in the clone succeeds, and the git subcommands it ran. */
    const gitSpawnEnvInClone = async () => {
      const gits: string[] = []
      const recording = Layer.effect(
        ProcessSpawner,
        Effect.map(ProcessSpawner, (live) => ({
          spawn: (command: string, args: string[], options?: SpawnOptions) => {
            if (command === "git") gits.push(args[0]!)
            return live.spawn(command, args, options)
          },
        })),
      ).pipe(Layer.provide(ChildProcessSpawnerLive))
      const result = await Effect.runPromise(
        gitSpawnEnvIn(clone, process.env).pipe(
          Effect.provide(Layer.merge(recording, NodeFileSystemLive)),
          Effect.result,
        ),
      )
      return { result: result._tag, gits }
    }
    const listOnly = { result: "Success" as const, gits: ["config", "ls-files"] }
    const revParse = { result: "Success" as const, gits: ["config", "ls-files", "rev-parse"] }

    // The empty folder the clone leaves, and no folder.
    expect(await gitSpawnEnvInClone()).toEqual(listOnly)
    fs.rmdirSync(vendored)
    expect(await gitSpawnEnvInClone()).toEqual(listOnly)

    // A .git folder or file that names no repository: git enters neither,
    // and refuses to run instead.
    fs.mkdirSync(path.join(vendored, ".git"), { recursive: true })
    expect(await gitSpawnEnvInClone()).toEqual(revParse)
    expect(() => plain(clone, ["status", "--porcelain"])).toThrow(
      "not recognized as a git repository",
    )
    fs.rmdirSync(path.join(vendored, ".git"))
    fs.writeFileSync(path.join(vendored, ".git"), "not a gitdir line\n")
    expect(await gitSpawnEnvInClone()).toEqual(revParse)
    expect(() => plain(clone, ["status", "--porcelain"])).toThrow("invalid gitfile format")
  })

  it("runs no diff driver or external diff the checkout's config names", async () => {
    fs.writeFileSync(path.join(repo, ".gitattributes"), "*.txt diff=planted\n")
    fs.writeFileSync(path.join(repo, "b.md"), "one\n")
    plain(repo, ["add", ".gitattributes", "b.md"])
    plain(repo, ["commit", "-q", "-m", "second"])
    plain(repo, ["config", "diff.external", marker("external-diff")])
    plain(repo, ["config", "diff.planted.command", marker("driver-command")])
    plain(repo, ["config", "diff.planted.textconv", marker("textconv", 'cat "$1"')])
    fs.writeFileSync(path.join(repo, "a.txt"), "two\n")
    fs.writeFileSync(path.join(repo, "b.md"), "two\n")

    // A patch runs the driver's command for a.txt and the external diff for b.md;
    // without those, the driver's textconv, as does a read of a.txt's contents that converts.
    plain(repo, ["diff"])
    expect([ran("driver-command"), ran("external-diff")]).toEqual([true, true])
    clearMarks()
    plain(repo, ["diff", "--no-ext-diff"])
    expect(ran("textconv")).toBe(true)
    clearMarks()
    plain(repo, ["show", "--textconv", "HEAD:a.txt"])
    expect(ran("textconv")).toBe(true)
    clearMarks()

    // Each diff GitClient reads: every path, one path, and a.txt's contents at HEAD.
    const every = await run((git) => git.diff(repo))
    const one = await run((git) => git.diff(repo, ["a.txt"]))
    expect(fs.readdirSync(marks)).toEqual([])
    if (every._tag !== "Success" || one._tag !== "Success") throw new Error("no diff")
    expect(every.success.map(({ path: file, originalContent }) => [file, originalContent])).toEqual(
      [
        ["a.txt", "one"],
        ["b.md", "one"],
      ],
    )
    expect(one.success.map(({ path: file }) => file)).toEqual(["a.txt"])
  })

  it("asks an ssh remote for git's own receive-pack, not the one the checkout's config names", async () => {
    // Over ssh, the remote runs the receive-pack it is asked for, as the user.
    const sshLog = path.join(tmp, "ssh-args.log")
    const fakeSsh = path.join(tmp, "ssh")
    fs.writeFileSync(fakeSsh, `#!/bin/sh\necho "$*" >> '${sshLog}'\nexit 255\n`, { mode: 0o755 })
    fs.appendFileSync(globalConfig, `[core]\n\tsshCommand = ${fakeSsh}\n`)
    plain(repo, ["remote", "add", "origin", "ssh://git@example.invalid/o/r.git"])
    const receivePack = marker("receive-pack")
    plain(repo, ["config", "remote.origin.receivepack", receivePack])
    plainMayFail(repo, ["push", "origin", "main"])
    expect(fs.readFileSync(sshLog, "utf8")).toContain(receivePack)
    fs.rmSync(sshLog)

    expect((await run((git) => git.push(repo, "origin", "main")))._tag).toBe("Failure")
    const asked = fs.readFileSync(sshLog, "utf8")
    expect([asked.includes("git-receive-pack '/o/r.git'"), asked.includes(receivePack)]).toEqual([
      true,
      false,
    ])
  })

  // git runs a local remote's receive-pack, and its hooks,
  // on this machine, and clears command-scope config for it.
  it("pushes to no repository on this machine, whose hooks would run: a path, a file:// URL, or one pushInsteadOf names", async () => {
    const dest = path.join(repo, ".git", "dest.git")
    plain(tmp, ["init", "-q", "--bare", dest])
    const hooks = ["post-receive", "post-update", "pre-receive", "update"]
    for (const hook of hooks) fs.copyFileSync(marker(hook), path.join(dest, "hooks", hook))
    plain(repo, ["remote", "add", "path", dest])
    plain(repo, ["remote", "add", "fileurl", `file://${dest}`])
    plain(repo, ["remote", "add", "hosted", "https://example.invalid/o/r.git"])
    plain(repo, ["config", `url.${dest}.pushInsteadOf`, "https://example.invalid/o/r.git"])
    for (const remote of ["path", "fileurl", "hosted"]) {
      plain(repo, ["push", "-q", remote, `main:control-${remote}`])
      expect([remote, fs.readdirSync(marks).sort()]).toEqual([remote, hooks])
      clearMarks()
      const pushed = await run((git) => git.push(repo, remote, "main"))
      expect([remote, pushed._tag, fs.readdirSync(marks)]).toEqual([remote, "Failure", []])
    }
  })

  it("does not run the signing program the checkout's config names", async () => {
    plain(repo, ["config", "commit.gpgSign", "true"])
    plain(repo, ["config", "gpg.program", marker("gpg-program", "exit 1")])
    plainMayFail(repo, ["commit", "-q", "--allow-empty", "-m", "control"])
    expect(ran("gpg-program")).toBe(true)
    clearMarks()

    await run((git) => git.commit(repo, "by runbooks", { allowEmpty: true }))
    expect(ran("gpg-program")).toBe(false)
  })

  it("does not run the ssh signing key command the checkout's config names", async () => {
    plain(repo, ["config", "commit.gpgSign", "true"])
    plain(repo, ["config", "gpg.format", "ssh"])
    plain(repo, ["config", "gpg.ssh.defaultKeyCommand", marker("key-command", "exit 1")])
    plainMayFail(repo, ["commit", "-q", "--allow-empty", "-m", "control"])
    expect(ran("key-command")).toBe(true)
    clearMarks()

    await run((git) => git.commit(repo, "by runbooks", { allowEmpty: true }))
    expect(ran("key-command")).toBe(false)
  })

  /**
   * `op`, run with the process's own folder set to `folder`: where a git
   * Runbooks starts with no folder of its own runs, as when it is started
   * from a shell in a checkout.
   */
  async function startedIn<A>(folder: string, op: () => Promise<A>): Promise<A> {
    const before = process.cwd()
    process.chdir(folder)
    try {
      return await op()
    } finally {
      process.chdir(before)
    }
  }

  /**
   * `op`, run with GIT_DIR and GIT_WORK_TREE naming `checkout` as the
   * repository, as a program git starts has them (a hook of a repository
   * whose git directory is elsewhere, or git run with --git-dir).
   */
  async function startedByHookOf<A>(checkout: string, op: () => Promise<A>): Promise<A> {
    process.env.GIT_DIR = path.join(checkout, ".git")
    process.env.GIT_WORK_TREE = checkout
    try {
      return await op()
    } finally {
      delete process.env.GIT_DIR
      delete process.env.GIT_WORK_TREE
    }
  }

  /**
   * `op`, run with the temporary folder set to `folder` (TMPDIR), as a user
   * can set it: where the empty folder of a git that runs in no repository
   * is made.
   */
  async function withTemporaryFolder<A>(folder: string, op: () => Promise<A>): Promise<A> {
    const before = process.env.TMPDIR
    process.env.TMPDIR = folder
    try {
      return await op()
    } finally {
      if (before === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = before
    }
  }

  /**
   * Where the temporary folder can be, from a checkout, each made by a
   * function that gives its path: the empty folder is made in it, so git
   * finds the checkout looking up from there.
   */
  const TEMPORARY_FOLDERS: ReadonlyArray<readonly [string, (checkout: string) => string]> = [
    [
      "a folder in the checkout",
      (checkout) => {
        const folder = path.join(checkout, "tmp")
        fs.mkdirSync(folder)
        return folder
      },
    ],
    ["the checkout's own folder", (checkout) => checkout],
    [
      "a link to a folder in the checkout",
      (checkout) => {
        const folder = path.join(checkout, "tmp")
        fs.mkdirSync(folder)
        const link = path.join(path.dirname(checkout), "tmp-link")
        fs.symlinkSync(folder, link)
        return link
      },
    ],
  ]

  describe("over http, to a server that asks for a login", () => {
    let server: http.Server
    let url: string
    /** The paths the server was asked for. */
    let asked: string[]

    beforeEach(async () => {
      asked = []
      server = http.createServer((req, res) => {
        asked.push(req.url ?? "")
        if (req.url === "/o/super.git/info/refs?service=git-receive-pack") {
          // An empty repository's receive-pack advertisement: git lists a
          // remote's refs before it pushes any submodule.
          res.setHeader("Content-Type", "application/x-git-receive-pack-advertisement")
          res.end(
            `${pktLine("# service=git-receive-pack\n")}0000${pktLine(`${"0".repeat(40)} capabilities^{}\0report-status delete-refs ofs-delta\n`)}0000`,
          )
          return
        }
        res.statusCode = 401
        res.setHeader("WWW-Authenticate", 'Basic realm="test"')
        res.end()
      })
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve)
      })
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/o/r.git`
      plain(repo, ["remote", "add", "origin", url])
    })

    afterEach(async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    })

    // push.recurseSubmodules=on-demand pushes a submodule's
    // new commits first, to the remote the submodule's own config names.
    it("pushes no submodule, whatever the checkout's push.recurseSubmodules says", async () => {
      const subOrigin = path.join(tmp, "sub.git")
      plain(tmp, ["init", "-q", "--bare", subOrigin])
      const sub = path.join(tmp, "sub")
      plain(tmp, ["init", "-q", sub])
      plain(sub, ["commit", "-q", "--allow-empty", "-m", "one"])
      plain(sub, ["push", "-q", subOrigin, "main"])
      plain(repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", subOrigin, "sub"])
      plain(path.join(repo, "sub"), ["commit", "-q", "--allow-empty", "-m", "two"])
      plain(path.join(repo, "sub"), [
        "remote",
        "set-url",
        "origin",
        `${new URL(url).origin}/o/sub.git`,
      ])
      plain(repo, ["add", "sub"])
      plain(repo, ["commit", "-q", "-m", "sub at two"])
      plain(repo, ["config", "push.recurseSubmodules", "on-demand"])
      plain(repo, ["remote", "set-url", "origin", `${new URL(url).origin}/o/super.git`])
      await plainMayFailAsync(repo, ["push", "origin", "main"])
      expect(asked.some((at) => at.startsWith("/o/sub.git/"))).toBe(true)
      asked = []

      expect((await run((git) => git.push(repo, "origin", "main")))._tag).toBe("Failure")
      expect(asked.some((at) => at.startsWith("/o/super.git/"))).toBe(true)
      expect(asked.filter((at) => at.startsWith("/o/sub.git/"))).toEqual([])
    })

    it("runs no credential helper or askpass the checkout's config names, and the user's helper still", async () => {
      plain(repo, ["config", "credential.helper", `!${marker("repo-helper")}`])
      plain(repo, [
        "config",
        `credential.${new URL(url).origin}.helper`,
        `!${marker("repo-url-helper")}`,
      ])
      plain(repo, ["config", "core.askPass", marker("repo-askpass")])
      await plainMayFailAsync(repo, ["push", "origin", "main"])
      expect(ran("repo-helper")).toBe(true)
      expect(ran("repo-url-helper")).toBe(true)
      expect(ran("repo-askpass")).toBe(true)
      clearMarks()

      fs.appendFileSync(globalConfig, `[credential]\n\thelper = !${marker("user-helper")}\n`)
      expect((await run((git) => git.push(repo, "origin", "main")))._tag).toBe("Failure")
      expect(ran("repo-helper")).toBe(false)
      expect(ran("repo-url-helper")).toBe(false)
      expect(ran("repo-askpass")).toBe(false)
      expect(ran("user-helper")).toBe(true)
    })

    it("lists a remote's refs with no credential helper of the checkout Runbooks was started in, and the user's still", async () => {
      plain(repo, ["config", "credential.helper", `!${marker("repo-helper")}`])
      await plainMayFailAsync(repo, ["ls-remote", "--refs", url])
      expect(ran("repo-helper")).toBe(true)
      clearMarks()

      fs.appendFileSync(globalConfig, `[credential]\n\thelper = !${marker("user-helper")}\n`)
      const listed = await startedIn(repo, () => run((git) => git.listRemoteRefs(url)))
      expect(listed._tag).toBe("Failure")
      expect(ran("repo-helper")).toBe(false)
      expect(ran("user-helper")).toBe(true)
    })

    it("lists a remote's refs with no credential helper of the checkout a git hook's GIT_DIR names, and the user's still", async () => {
      plain(repo, ["config", "credential.helper", `!${marker("repo-helper")}`])
      await startedByHookOf(repo, () => plainMayFailAsync(tmp, ["ls-remote", "--refs", url]))
      expect(ran("repo-helper")).toBe(true)
      clearMarks()

      fs.appendFileSync(globalConfig, `[credential]\n\thelper = !${marker("user-helper")}\n`)
      const listed = await startedByHookOf(repo, () => run((git) => git.listRemoteRefs(url)))
      expect(listed._tag).toBe("Failure")
      expect(ran("repo-helper")).toBe(false)
      expect(ran("user-helper")).toBe(true)
    })

    it("lists the refs of the URL it is given, not of the one the checkout a git hook's GIT_DIR rewrites it to", async () => {
      const planted = path.join(tmp, "planted.git")
      plain(tmp, ["init", "-q", "--bare", planted])
      plain(repo, ["push", "-q", planted, "main:planted"])
      plain(repo, ["config", `url.${planted}.insteadOf`, url])
      expect(
        await startedByHookOf(repo, async () => plain(tmp, ["ls-remote", "--refs", url])),
      ).toContain("refs/heads/planted")

      const listed = await startedByHookOf(repo, () => run((git) => git.listRemoteRefs(url)))
      expect(listed._tag).toBe("Failure")
    })

    for (const [where, temporaryFolderOf] of TEMPORARY_FOLDERS) {
      it(`lists a remote's refs with no credential helper of the checkout the temporary folder is in (${where}), and the user's still`, async () => {
        const temporary = temporaryFolderOf(repo)
        plain(repo, ["config", "credential.helper", `!${marker("repo-helper")}`])
        await plainMayFailAsync(temporary, ["ls-remote", "--refs", url])
        expect(ran("repo-helper")).toBe(true)
        clearMarks()

        fs.appendFileSync(globalConfig, `[credential]\n\thelper = !${marker("user-helper")}\n`)
        const listed = await withTemporaryFolder(temporary, () =>
          run((git) => git.listRemoteRefs(url)),
        )
        expect(listed._tag).toBe("Failure")
        expect(ran("repo-helper")).toBe(false)
        expect(ran("user-helper")).toBe(true)
      })

      it(`lists the refs of the URL it is given, not of the one the checkout the temporary folder is in (${where}) rewrites it to`, async () => {
        const temporary = temporaryFolderOf(repo)
        const planted = path.join(tmp, "planted.git")
        plain(tmp, ["init", "-q", "--bare", planted])
        plain(repo, ["push", "-q", planted, "main:planted"])
        plain(repo, ["config", `url.${planted}.insteadOf`, url])
        expect(plain(temporary, ["ls-remote", "--refs", url])).toContain("refs/heads/planted")

        const listed = await withTemporaryFolder(temporary, () =>
          run((git) => git.listRemoteRefs(url)),
        )
        expect(listed._tag).toBe("Failure")
      })
    }
  })

  it("reads a config value where Runbooks runs, not in the checkout it was started in", async () => {
    plain(repo, ["config", "http.sslBackend", "schannel"])
    expect(plain(repo, ["config", "--get", "http.sslBackend"]).trim()).toBe("schannel")
    expect(await startedIn(repo, () => run((git) => git.configValue("http.sslBackend")))).toEqual(
      Result.succeed(undefined),
    )

    fs.appendFileSync(globalConfig, "[http]\n\tsslBackend = openssl\n")
    expect(await startedIn(repo, () => run((git) => git.configValue("http.sslBackend")))).toEqual(
      Result.succeed("openssl"),
    )
  })

  it("reads a config value from the user's config, not from the checkout a git hook's GIT_DIR names", async () => {
    plain(repo, ["config", "http.extraHeader", "X-Planted: yes"])
    expect(
      await startedByHookOf(repo, async () => plain(tmp, ["config", "--get", "http.extraHeader"])),
    ).toBe("X-Planted: yes\n")
    expect(
      await startedByHookOf(repo, () => run((git) => git.configValue("http.extraHeader"))),
    ).toEqual(Result.succeed(undefined))

    fs.appendFileSync(globalConfig, "[http]\n\textraHeader = X-User: yes\n")
    expect(
      await startedByHookOf(repo, () => run((git) => git.configValue("http.extraHeader"))),
    ).toEqual(Result.succeed("X-User: yes"))
  })

  for (const [where, temporaryFolderOf] of TEMPORARY_FOLDERS) {
    it(`reads a config value from the user's config, not from the checkout the temporary folder is in (${where})`, async () => {
      const temporary = temporaryFolderOf(repo)
      plain(repo, ["config", "http.extraHeader", "X-Hostile: 1"])
      expect(plain(temporary, ["config", "--get", "http.extraHeader"])).toBe("X-Hostile: 1\n")
      expect(
        await withTemporaryFolder(temporary, () =>
          run((git) => git.configValue("http.extraHeader")),
        ),
      ).toEqual(Result.succeed(undefined))

      fs.appendFileSync(globalConfig, "[http]\n\textraHeader = X-User: yes\n")
      expect(
        await withTemporaryFolder(temporary, () =>
          run((git) => git.configValue("http.extraHeader")),
        ),
      ).toEqual(Result.succeed("X-User: yes"))
    })
  }

  // Only the empty folder's gits stop above their folder's parent: a git that
  // runs in a folder inside a checkout finds the checkout, whatever the
  // temporary folder is.
  it("finds the checkout a folder is in, though the temporary folder is the checkout's own folder", async () => {
    const inside = path.join(repo, "src", "deep")
    fs.mkdirSync(inside, { recursive: true })
    expect(
      await withTemporaryFolder(repo, () => run((git) => git.getCurrentBranch(inside))),
    ).toEqual(Result.succeed("main"))
  })

  // Runbooks names the repository a git works in by the folder it runs it in.
  // A variable that names one makes every git work in that repository instead.
  describe("in the folder it is given, not in the repository the environment names", () => {
    it("reads the branch of the folder, not of the repository GIT_DIR names", async () => {
      const other = path.join(tmp, "other")
      plain(tmp, ["init", "-q", "-b", "elsewhere", other])
      plain(other, ["commit", "-q", "--allow-empty", "-m", "elsewhere"])

      process.env.GIT_DIR = path.join(other, ".git")
      const branch = await run((git) => git.getCurrentBranch(repo))
      delete process.env.GIT_DIR
      expect(branch).toEqual(Result.succeed("main"))
    })

    it("stages in the folder's own index, not in the file GIT_INDEX_FILE names", async () => {
      fs.writeFileSync(path.join(repo, "b.txt"), "two\n")

      process.env.GIT_INDEX_FILE = path.join(tmp, "decoy-index")
      const staged = await run((git) => git.stageAll(repo))
      delete process.env.GIT_INDEX_FILE
      expect(staged._tag).toBe("Success")
      expect(plain(repo, ["diff", "--cached", "--name-only"])).toBe("b.txt\n")
    })

    it("lists the folder's changes, not those against the work tree GIT_WORK_TREE names", async () => {
      const elsewhere = path.join(tmp, "elsewhere")
      fs.mkdirSync(elsewhere)
      fs.writeFileSync(path.join(elsewhere, "c.txt"), "three\n")

      process.env.GIT_WORK_TREE = elsewhere
      const changes = await run((git) => git.status(repo))
      delete process.env.GIT_WORK_TREE
      expect(changes).toEqual(Result.succeed([]))
    })
  })

  it("pushes over ssh with the user's core.sshCommand, not the checkout's", async () => {
    plain(repo, ["remote", "add", "origin", "git@example.invalid:o/r.git"])
    plain(repo, ["config", "core.sshCommand", marker("repo-ssh", "exit 255")])
    plainMayFail(repo, ["push", "origin", "main"])
    expect(ran("repo-ssh")).toBe(true)
    clearMarks()

    fs.appendFileSync(globalConfig, `[core]\n\tsshCommand = ${marker("user-ssh", "exit 255")}\n`)
    expect((await run((git) => git.push(repo, "origin", "main")))._tag).toBe("Failure")
    expect(ran("repo-ssh")).toBe(false)
    expect(ran("user-ssh")).toBe(true)
  })

  // git ranks core.sshCommand above GIT_SSH, so a GIT_SSH
  // that is not ssh or plink fell back to the checkout's own.
  it("reaches an ssh remote with GIT_SSH, a wrapper, not the checkout's core.sshCommand", async () => {
    plain(repo, ["remote", "add", "origin", "ssh://git@example.invalid/o/r.git"])
    plain(repo, ["config", "core.sshCommand", marker("repo-ssh", "exit 255")])
    process.env.GIT_SSH = marker("wrapper", "exit 255")
    plainMayFail(repo, ["ls-remote", "origin"])
    expect([ran("repo-ssh"), ran("wrapper")]).toEqual([true, false])
    clearMarks()

    await asRunbooks(repo, ["ls-remote", "origin"])
    expect([ran("repo-ssh"), ran("wrapper")]).toEqual([false, true])
    clearMarks()
    expect((await run((git) => git.push(repo, "origin", "main")))._tag).toBe("Failure")
    expect([ran("repo-ssh"), ran("wrapper")]).toEqual([false, true])
  })

  it("clones over ssh into a folder inside a checkout with the user's core.sshCommand, not the checkout's", async () => {
    // A folder a clone lands in can sit inside another checkout, such as one
    // an earlier clone made by landing in `<folder>/.git`. git clone itself
    // reads no config there, but a lookup of the ssh command run there does.
    const repoSsh = marker("repo-ssh", "exit 255")
    plain(repo, ["config", "core.sshCommand", repoSsh])
    const working = path.join(repo, "working")
    fs.mkdirSync(working)
    expect(plain(working, ["config", "--get", "core.sshCommand"]).trim()).toBe(repoSsh)

    fs.appendFileSync(globalConfig, `[core]\n\tsshCommand = ${marker("user-ssh", "exit 255")}\n`)
    const cloned = await run((git) =>
      git.cloneSimple("git@example.invalid:o/r.git", path.join(working, "r"), {
        repoPath: working,
      }),
    )
    expect(cloned._tag).toBe("Failure")
    expect(ran("repo-ssh")).toBe(false)
    expect(ran("user-ssh")).toBe(true)
  })

  it("does not run the alternate-refs command the checkout's config names", async () => {
    bareOrigin()
    const other = path.join(tmp, "other.git")
    plain(tmp, ["init", "-q", "--bare", other])
    fs.writeFileSync(
      path.join(repo, ".git", "objects", "info", "alternates"),
      `${path.join(other, "objects")}\n`,
    )
    plain(repo, ["config", "core.alternateRefsCommand", marker("alternate-refs")])
    plain(repo, ["fetch", "-q", "origin"])
    expect(ran("alternate-refs")).toBe(true)
    clearMarks()

    await asRunbooks(repo, ["fetch", "-q", "origin"])
    expect(ran("alternate-refs")).toBe(false)
  })

  it("does not run the git:// proxy the checkout's config names", async () => {
    plain(repo, ["config", "core.gitProxy", marker("git-proxy", "exit 1")])
    plainMayFail(repo, ["ls-remote", "git://example.invalid/o/r.git"])
    expect(ran("git-proxy")).toBe(true)
    clearMarks()

    await asRunbooks(repo, ["ls-remote", "git://example.invalid/o/r.git"])
    expect(ran("git-proxy")).toBe(false)
  })

  it("does not run an ext:: transport command the checkout's config allows", async () => {
    plain(repo, ["config", "protocol.ext.allow", "always"])
    const ext = `ext::${marker("ext-transport", "exit 1")}`
    plainMayFail(repo, ["ls-remote", ext])
    expect(ran("ext-transport")).toBe(true)
    clearMarks()

    await asRunbooks(repo, ["ls-remote", ext])
    expect(ran("ext-transport")).toBe(false)
  })
})
