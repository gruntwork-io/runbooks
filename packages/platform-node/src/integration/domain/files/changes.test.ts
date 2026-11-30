import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test"
import { execFileSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"
import { Effect, Layer, Schema } from "effect"
import { readRepositoryChanges } from "@runbooks/core/domain/files/changes"
import { RepositoryChanges } from "@runbooks/core/protocol"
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

/** The repository's changes, read with real git and the real filesystem. */
const reading = Effect.suspend(() => readRepositoryChanges(at("repo"))).pipe(
  Effect.provide(
    Layer.merge(NodeFileSystemLive, GitCliClientLive.pipe(Layer.provide(ChildProcessSpawnerLive))),
  ),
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
