import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { patchedTestdata } from "./fixtures.ts"

const ROOT = path.join(import.meta.dirname, "..")
const RUNBOOK = "kitchen-sink"
const PATCH = "kitchen-sink.patch"
const patchText = fs.readFileSync(path.join(ROOT, "baseline", "behaviour-changes", PATCH), "utf8")
/** Each file the patch changes, from the repository's root. */
const NAMED = [...patchText.matchAll(/^diff --git a\/(\S+) /gmu)].map(([, name = ""]) => name)

let tmp = ""
/** A repository that tracks the runbook where this one does, as the one a test's output folder is in. */
let repo = ""
const gitEnv = () => ({
  PATH: process.env.PATH ?? "",
  HOME: path.join(tmp, "home"),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
})
const git = (args: ReadonlyArray<string>) =>
  execFileSync("git", args, { cwd: repo, env: gitEnv(), encoding: "utf8" })
const read = (file: string) => fs.readFileSync(file, "utf8")

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-patched-testdata-")))
  repo = path.join(tmp, "repo")
  fs.mkdirSync(path.join(tmp, "home"))
  fs.cpSync(path.join(ROOT, "testdata", RUNBOOK), path.join(repo, "testdata", RUNBOOK), {
    recursive: true,
  })
  git(["init", "-q"])
  git(["add", "."])
  git([
    "-c",
    "user.name=Runbooks",
    "-c",
    "user.email=runbooks@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "testdata",
  ])
})
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

describe("patchedTestdata", () => {
  it("applies the patch to a copy in a folder inside a repository, and changes nothing the repository tracks", () => {
    const originals = NAMED.map((name) => read(path.join(ROOT, name)))

    const copy = patchedTestdata(path.join(repo, "test-results", "copy"), RUNBOOK, [PATCH])

    expect(copy).toBe(path.join(repo, "test-results", "copy", "testdata", RUNBOOK))
    // Each file the patch names changed, and holds every line it adds.
    for (const [index, name] of NAMED.entries()) {
      const section = patchText
        .split(/^diff --git /mu)
        .find((part) => part.startsWith(`a/${name} `))
      const added = (section ?? "")
        .split("\n")
        .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
        .map((line) => line.slice(1))
      const patched = read(path.join(repo, "test-results", "copy", name))
      expect(patched, name).not.toBe(originals[index])
      expect(patched.split("\n"), name).toEqual(expect.arrayContaining(added))
    }
    // The runbook it copied, and the repository's own copy of it, are as they were.
    expect(NAMED.map((name) => read(path.join(ROOT, name)))).toEqual(originals)
    expect(git(["status", "--porcelain"])).toBe("?? test-results/\n")
  })

  it("throws when git skips the patch's files and exits 0", () => {
    // git looks for no repository above the copy's folder (GIT_CEILING_DIRECTORIES). To make it
    // skip anyway, the folder holds a .git file naming a repository whose work tree is above it:
    // git then applies only paths under the folder, as inside a repository without the ceiling.
    git(["config", "core.worktree", repo])
    const folder = path.join(repo, "test-results", "copy")
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(path.join(folder, ".git"), `gitdir: ${path.join(repo, ".git")}\n`)

    expect(() => patchedTestdata(folder, RUNBOOK, [PATCH])).toThrow(
      `${PATCH} left ${NAMED.join(", ")} unchanged: git skipped it.`,
    )
    expect(git(["status", "--porcelain"])).toBe("?? test-results/\n")
  })
})
