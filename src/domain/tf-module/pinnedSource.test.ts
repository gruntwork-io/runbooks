import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Cause, Effect, Exit, Layer } from "effect"
import { ChildProcessSpawnerLive } from "../../layers/ChildProcessSpawner.ts"
import { NodeFileSystemLive } from "../../layers/NodeFileSystem.ts"

import {
  gitSourceAddress,
  isPlainTag,
  localModuleSource,
  remoteModuleSource,
} from "./pinnedSource.ts"

const GitLive = Layer.merge(ChildProcessSpawnerLive, NodeFileSystemLive)

const run = async <A, E>(effect: Effect.Effect<A, E, never>) => {
  const exit = await Effect.runPromiseExit(effect)
  if (Exit.isSuccess(exit)) return { value: exit.value }
  return { error: (Cause.squash(exit.cause) as Error).message }
}
const local = (dir: string) => run(localModuleSource(dir).pipe(Effect.provide(GitLive)))
const remote = (source: string, dir: string) =>
  run(remoteModuleSource(source, dir).pipe(Effect.provide(GitLive)))

describe("isPlainTag", () => {
  it("takes release names and refuses ones git could read as options", () => {
    expect(isPlainTag("v1.2.0")).toBe(true)
    expect(isPlainTag("release/2026-12+build")).toBe(true)
    expect(isPlainTag("--output=x")).toBe(false)
    expect(isPlainTag("a b")).toBe(false)
    expect(isPlainTag("v1&evil")).toBe(false)
  })
})

describe("gitSourceAddress", () => {
  it("writes https and scp-like remotes as Git sources, without credentials", () => {
    expect(gitSourceAddress("https://x-access-token:abc@github.com/acme/catalog.git")).toBe(
      "git::https://github.com/acme/catalog.git",
    )
    expect(gitSourceAddress("git@github.com:acme/catalog.git")).toBe(
      "git::ssh://git@github.com/acme/catalog.git",
    )
    expect(gitSourceAddress("/srv/catalog.git")).toBeUndefined()
  })
})

describe("the source code in a repository points at", () => {
  let repo: string
  const moduleDir = () => path.join(repo, "modules", "group")
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd: repo,
    })

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "tf-pinned-"))
    git("init", "-q", "-b", "main")
    fs.mkdirSync(moduleDir(), { recursive: true })
    fs.writeFileSync(path.join(moduleDir(), "variables.tf"), 'variable "name" {}\n')
    git("add", "-A")
    git("commit", "-q", "-m", "module")
    git("remote", "add", "origin", "https://github.com/acme/catalog.git")
  })
  afterEach(() => fs.rmSync(repo, { recursive: true, force: true }))

  it("is the runbook's repository at the tag its checkout is at", async () => {
    git("tag", "v1.2.0")
    expect(await local(moduleDir())).toEqual({
      value: "git::https://github.com/acme/catalog.git//modules/group?ref=v1.2.0",
    })
  })

  it("is the module's last release when the checkout is on a branch past it that leaves the module alone", async () => {
    git("tag", "v1.1.0")
    fs.writeFileSync(path.join(moduleDir(), "main.tf"), "# new\n")
    git("add", "-A")
    git("commit", "-q", "-m", "change the module")
    git("tag", "v1.2.0")
    fs.writeFileSync(path.join(repo, "README.md"), "# catalog\n")
    git("add", "-A")
    git("commit", "-q", "-m", "docs")
    expect(await local(moduleDir())).toEqual({
      value: "git::https://github.com/acme/catalog.git//modules/group?ref=v1.2.0",
    })
  })

  it("skips a tag git could read as an option, and never runs it", async () => {
    // A tracked file in the module's folder, where git runs.
    const victim = path.join(moduleDir(), "victim.tf")
    fs.writeFileSync(victim, "# keep me\n")
    git("add", "-A")
    git("commit", "-q", "-m", "victim")
    git("tag", "v1.0.0")
    // git refuses to make a tag whose name starts with a dash, so plant one.
    fs.writeFileSync(
      path.join(repo, ".git", "refs", "tags", "--output=victim.tf"),
      execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo }),
    )
    // No release holds the module now, so every tag gets compared.
    fs.writeFileSync(path.join(moduleDir(), "variables.tf"), 'variable "other" {}\n')
    expect((await local(moduleDir())).error).toContain("changed since its latest release, v1.0.0")
    expect(fs.readFileSync(victim, "utf-8")).toBe("# keep me\n")
  })

  it("names the files Git doesn't track when they keep a release from holding the module", async () => {
    git("tag", "v1.2.0")
    fs.writeFileSync(path.join(moduleDir(), "extra.tf"), "# untracked\n")
    const { error } = await local(moduleDir())
    expect(error).toContain("files Git doesn't track (extra.tf)")
  })

  it("is refused, naming the latest release, when the module changed since it", async () => {
    git("tag", "v1.2.0")
    fs.writeFileSync(path.join(moduleDir(), "main.tf"), "# new\n")
    git("add", "-A")
    git("commit", "-q", "-m", "change the module")
    const { error } = await local(moduleDir())
    expect(error).toContain("changed since its latest release, v1.2.0")
    expect(error).toContain("at the branch main")
  })

  it("is refused when the module has uncommitted changes, or files git doesn't track", async () => {
    git("tag", "v1.2.0")
    fs.writeFileSync(path.join(moduleDir(), "variables.tf"), 'variable "other" {}\n')
    expect((await local(moduleDir())).error).toContain("changed since its latest release, v1.2.0")
    git("checkout", "--", ".")
    fs.writeFileSync(path.join(moduleDir(), "main.tf"), "# new\n")
    expect((await local(moduleDir())).error).toContain("files Git doesn't track (main.tf)")
  })

  it("is refused when no tag holds the module", async () => {
    const { error } = await local(moduleDir())
    expect(error).toContain("has no release of the module")
  })

  it("keeps a remote source whose ref is a tag, and refuses one whose ref isn't", async () => {
    git("tag", "v1.2.0")
    const tagged = "git::https://github.com/acme/catalog.git//modules/group?ref=v1.2.0"
    expect(await remote(tagged, moduleDir())).toEqual({ value: tagged })
    const branch = "git::https://github.com/acme/catalog.git//modules/group?ref=main"
    expect((await remote(branch, moduleDir())).error).toContain("main, isn't a tag")
    const unpinned = "git::https://github.com/acme/catalog.git//modules/group"
    expect((await remote(unpinned, moduleDir())).error).toContain("has no ?ref=")
  })
})
