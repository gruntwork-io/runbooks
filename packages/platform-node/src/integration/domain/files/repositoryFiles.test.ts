import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test"
import { execFileSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"
import { Effect, Layer } from "effect"
import {
  readRepositoryFile,
  readRepositoryFolder,
  readRepositoryInfo,
} from "@runbooks/core/domain/files/repositoryFiles"
import { ChildProcessSpawnerLive } from "../../../layers/ChildProcessSpawner.ts"
import { GitCliClientLive } from "../../../layers/GitCliClient.ts"
import { NodeFileSystemLive } from "../../../layers/NodeFileSystem.ts"

// Real git processes, several per test: more than bun's 5 s default under load.
setDefaultTimeout(30_000)

// A repository's checkout, folders and files read with real git and the
// real filesystem, for what only they show: check-ignore's patterns, a
// tag, a detached HEAD, an origin with a token, links out of the
// repository. git runs with a sandboxed HOME, the test's own global
// config and no system config.
const ENV_KEYS = ["HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"]
const saved = new Map<string, string | undefined>()
let root = ""
const at = (...parts: string[]) => nodePath.join(root, ...parts)
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: at("repo"), stdio: "pipe" })
    .toString()
    .trim()

beforeEach(() => {
  for (const key of ENV_KEYS) saved.set(key, process.env[key])
  root = nodeFs.realpathSync(nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "runbooks-repo-files-")))
  nodeFs.mkdirSync(at("home"))
  nodeFs.writeFileSync(
    at("gitconfig"),
    "[user]\n\tname = Test\n\temail = test@example.com\n[commit]\n\tgpgSign = false\n[tag]\n\tgpgSign = false\n[init]\n\tdefaultBranch = main\n",
  )
  process.env.HOME = at("home")
  process.env.GIT_CONFIG_GLOBAL = at("gitconfig")
  process.env.GIT_CONFIG_NOSYSTEM = "1"
  delete process.env.GIT_CONFIG_SYSTEM
  nodeFs.mkdirSync(at("outside"))
  nodeFs.writeFileSync(at("outside", "secret.txt"), "secret\n")
  nodeFs.mkdirSync(at("repo", "modules", "vpc"), { recursive: true })
  nodeFs.writeFileSync(at("repo", "main.tf"), 'region = "us-east-1"\n')
  nodeFs.writeFileSync(at("repo", "README.md"), "# Infra\n")
  nodeFs.writeFileSync(at("repo", "modules", "vpc", "vpc.tf"), "# vpc\n")
  nodeFs.writeFileSync(at("repo", ".gitignore"), ".terraform/\n*.log\n")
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

const run = <A, E>(effect: Effect.Effect<A, E, never>) => Effect.runPromise(effect)
const real = Layer.merge(
  NodeFileSystemLive,
  GitCliClientLive.pipe(Layer.provide(ChildProcessSpawnerLive)),
)

describe("reading a repository with real git", () => {
  it("says what it has checked out: a branch, a tag, a detached commit, and origin without its token", async () => {
    const commit = git("rev-parse", "HEAD")
    git("remote", "add", "origin", "https://x-access-token:ghp_secret@github.com/acme/infra.git")
    const info = () => run(readRepositoryInfo(at("repo")).pipe(Effect.provide(real)))
    expect(await info()).toEqual({
      folder: at("repo"),
      ref: "main",
      refType: "branch",
      commit,
      remoteUrl: "https://github.com/acme/infra.git",
    })
    git("tag", "v1.0.0")
    git("checkout", "-q", "v1.0.0")
    expect(await info()).toMatchObject({ ref: "v1.0.0", refType: "tag", commit })
    nodeFs.writeFileSync(at("repo", "main.tf"), "# next\n")
    git("commit", "-q", "-am", "next")
    expect(await info()).toMatchObject({ ref: "HEAD", refType: "detached" })
    expect(JSON.stringify(await info())).not.toContain("ghp_secret")
  })

  it("lists a folder with its ignored entries marked, no .git, and lists none past a link out of it", async () => {
    nodeFs.mkdirSync(at("repo", ".terraform"))
    nodeFs.writeFileSync(at("repo", ".terraform", "lock"), "x")
    nodeFs.writeFileSync(at("repo", "debug.log"), "x")
    nodeFs.symlinkSync(at("outside"), at("repo", "elsewhere"))
    const folder = (path?: string) =>
      run(readRepositoryFolder(at("repo"), path).pipe(Effect.provide(real)))
    expect(await folder()).toEqual({
      folder: at("repo"),
      entries: [
        { name: ".gitignore", kind: "file" },
        { name: ".terraform", kind: "folder", ignored: true },
        { name: "README.md", kind: "file" },
        { name: "debug.log", kind: "file", ignored: true },
        // A link is listed as a file: the engine doesn't follow one to list it.
        { name: "elsewhere", kind: "file" },
        { name: "main.tf", kind: "file" },
        { name: "modules", kind: "folder" },
      ],
    })
    expect((await folder("modules")).entries).toEqual([{ name: "vpc", kind: "folder" }])
    const outside = await run(
      Effect.flip(readRepositoryFolder(at("repo"), "elsewhere")).pipe(Effect.provide(real)),
    )
    expect(outside.message).toBe("elsewhere leads outside the repository.")
  })

  it("reads nothing of git's own however it is named: another case, a committed link to .git, or a link into it", async () => {
    git("remote", "add", "origin", "https://x-access-token:ghp_secret@github.com/acme/infra.git")
    nodeFs.symlinkSync(".git", at("repo", "gitlink"))
    nodeFs.symlinkSync(".git/config", at("repo", "configlink"))
    git("add", "gitlink", "configlink")
    git("commit", "-q", "-m", "links")
    const file = (path: string) =>
      run(readRepositoryFile(at("repo"), path).pipe(Effect.provide(real)))
    const folder = (path: string) =>
      run(Effect.flip(readRepositoryFolder(at("repo"), path)).pipe(Effect.provide(real)))
    // `.GIT` is git's own folder where names ignore case (macOS, Windows),
    // and a name git itself refuses where they don't.
    for (const path of [".GIT/config", ".Git/config", "gitlink/config", "configlink", "gitlink"]) {
      const read = await file(path)
      expect(read.content, path).toEqual({
        _tag: "Unreadable",
        reason: "It is git's own, which the panel doesn't show.",
      })
      expect(JSON.stringify(read), path).not.toContain("ghp_secret")
    }
    for (const path of [".GIT", "gitlink"])
      expect((await folder(path)).message, path).toBe(
        `${path} is git's own, which the panel doesn't list.`,
      )
    // The repository's own files still read.
    expect((await file("README.md")).content).toEqual({ _tag: "Text", text: "# Infra\n" })
    expect(
      (await run(readRepositoryFolder(at("repo"), "modules").pipe(Effect.provide(real)))).entries,
    ).toEqual([{ name: "vpc", kind: "folder" }])
  })

  it("reads nothing of git's own through a link whose name holds a backslash, whatever the runtime's realpath makes of it", async () => {
    git("remote", "add", "origin", "https://x-access-token:ghp_secret@github.com/acme/infra.git")
    // Bun's realpath on macOS reads `\` as a separator: it fails on these,
    // or finds another file. The read must refuse them, not reopen the link.
    nodeFs.symlinkSync(".git/config", at("repo", "a\\b"))
    nodeFs.symlinkSync(".git", at("repo", "e\\f"))
    nodeFs.mkdirSync(at("repo", "k\\l"))
    nodeFs.symlinkSync("../.git/config", at("repo", "k\\l", "m"))
    git("add", "-A")
    git("commit", "-q", "-m", "backslash links")
    // Each refuses it: as git's own where realpath resolves the name; as
    // outside where the containment check can't (it fails closed); as gone
    // where only the read's own realpath can't.
    const refusals = [
      "It is git's own, which the panel doesn't show.",
      "It leads outside the repository.",
      "It is no longer there.",
    ]
    for (const path of ["a\\b", "e\\f/config", "k\\l/m"]) {
      const read = await run(readRepositoryFile(at("repo"), path).pipe(Effect.provide(real)))
      expect(read.content._tag, path).toBe("Unreadable")
      expect(refusals, path).toContain(
        read.content._tag === "Unreadable" ? read.content.reason : "",
      )
      expect(JSON.stringify(read), path).not.toContain("ghp_secret")
    }
    const listed = await run(
      Effect.flip(readRepositoryFolder(at("repo"), "e\\f")).pipe(Effect.provide(real)),
    )
    expect([
      "e\\f is git's own, which the panel doesn't list.",
      "e\\f leads outside the repository.",
      "e\\f is no longer there.",
    ]).toContain(listed.message)
  })

  it("reads a file's text, and none through a link out of the repository or in .git", async () => {
    nodeFs.symlinkSync(at("outside", "secret.txt"), at("repo", "leak.txt"))
    const file = (path: string) =>
      run(readRepositoryFile(at("repo"), path).pipe(Effect.provide(real)))
    expect(await file("modules/vpc/vpc.tf")).toEqual({
      path: "modules/vpc/vpc.tf",
      size: 6,
      content: { _tag: "Text", text: "# vpc\n" },
    })
    expect((await file("leak.txt")).content).toEqual({
      _tag: "Unreadable",
      reason: "It leads outside the repository.",
    })
    expect((await file(".git/config")).content).toEqual({
      _tag: "Unreadable",
      reason: "It is git's own, which the panel doesn't show.",
    })
  })
})
