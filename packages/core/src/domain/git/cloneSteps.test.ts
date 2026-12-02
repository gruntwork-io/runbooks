import { describe, it, expect } from "bun:test"
import { Result } from "effect"
import { buildCloneSteps, normalizeRepoPath } from "./cloneSteps.ts"

const URL = "https://github.com/acme/mono.git"
const DEST = "/work/mono"

const steps = (options?: { ref?: string; repoPath?: string; local?: boolean }) =>
  Result.getOrThrow(buildCloneSteps(URL, DEST, options))

describe("buildCloneSteps", () => {
  it("clones the whole repository in one step without a repo path", () => {
    expect(steps()).toEqual([{ args: ["clone", "--progress", "--", URL, DEST] }])
  })

  it("passes the ref to --branch", () => {
    expect(steps({ ref: "v1.2.0" })).toEqual([
      { args: ["clone", "--progress", "--branch", "v1.2.0", "--", URL, DEST] },
    ])
  })

  it("makes a blobless, cone-mode sparse clone of a repo path", () => {
    expect(steps({ repoPath: "modules/vpc" })).toEqual([
      { args: ["clone", "--progress", "--filter=blob:none", "--no-checkout", "--", URL, DEST] },
      { args: ["-C", DEST, "sparse-checkout", "init", "--cone"] },
      { args: ["-C", DEST, "sparse-checkout", "set", "--", "modules/vpc"] },
      // An empty repository has nothing to check out.
      { args: ["-C", DEST, "checkout"], skipIfNoCommits: true },
    ])
  })

  it("keeps the ref on a sparse clone", () => {
    expect(steps({ ref: "release", repoPath: "modules/vpc" })[0]?.args).toEqual([
      "clone",
      "--progress",
      "--filter=blob:none",
      "--no-checkout",
      "--branch",
      "release",
      "--",
      URL,
      DEST,
    ])
  })

  it("clones a checkout on disk with no checkout, then checks out in the clone, so only the clone reads the checkout", () => {
    const SOURCE = "/home/me/mono"
    const local = (options: { ref?: string; repoPath?: string }) =>
      Result.getOrThrow(buildCloneSteps(SOURCE, DEST, { ...options, local: true }))
    expect(local({ ref: "v1" })).toEqual([
      {
        args: [
          "clone",
          "--progress",
          "--local",
          "--no-hardlinks",
          "--origin",
          "origin",
          "--no-checkout",
          "--branch",
          "v1",
          "--",
          SOURCE,
          DEST,
        ],
      },
      { args: ["-C", DEST, "checkout"], skipIfNoCommits: true },
    ])
    // Sparse, but not blobless: a local clone takes every object, and git ignores --filter there.
    expect(local({ repoPath: "modules/vpc" })).toEqual([
      {
        args: [
          "clone",
          "--progress",
          "--local",
          "--no-hardlinks",
          "--origin",
          "origin",
          "--no-checkout",
          "--",
          SOURCE,
          DEST,
        ],
      },
      { args: ["-C", DEST, "sparse-checkout", "init", "--cone"] },
      { args: ["-C", DEST, "sparse-checkout", "set", "--", "modules/vpc"] },
      { args: ["-C", DEST, "checkout"], skipIfNoCommits: true },
    ])
  })

  it('treats "." and an empty path as the whole repository', () => {
    for (const repoPath of [".", "./", "", "  "]) {
      expect(steps({ repoPath })).toEqual([{ args: ["clone", "--progress", "--", URL, DEST] }])
    }
  })

  it("fails for a repo path outside the repository, before any step runs", () => {
    const result = buildCloneSteps(URL, DEST, { repoPath: "../elsewhere" })
    expect(Result.isFailure(result)).toBe(true)
  })
})

describe("normalizeRepoPath", () => {
  const normalize = (p: string | undefined) => Result.getOrThrow(normalizeRepoPath(p))

  it("trims and strips a leading ./ and trailing slashes", () => {
    expect(normalize("  modules/vpc  ")).toBe("modules/vpc")
    expect(normalize("./modules/vpc/")).toBe("modules/vpc")
    expect(normalize(".//docs//")).toBe("docs")
  })

  it("turns backslashes into the / git paths use", () => {
    expect(normalize("modules\\vpc")).toBe("modules/vpc")
    expect(normalize(".\\modules\\vpc\\")).toBe("modules/vpc")
    expect(normalize(".\\")).toBeUndefined()
  })

  it("returns undefined for the repository root", () => {
    expect(normalize(undefined)).toBeUndefined()
    expect(normalize("")).toBeUndefined()
    expect(normalize(".")).toBeUndefined()
    expect(normalize("./")).toBeUndefined()
  })

  it("keeps a path whose name merely starts with dots", () => {
    expect(normalize("..hidden/dir")).toBe("..hidden/dir")
    expect(normalize(".github")).toBe(".github")
  })

  it("rejects absolute paths and .. segments", () => {
    for (const bad of ["/etc", "\\share", "C:\\repo", "..", "../x", "a/../../x", "a\\..\\x"]) {
      const result = normalizeRepoPath(bad)
      expect(Result.isFailure(result)).toBe(true)
      if (Result.isFailure(result)) {
        expect(result.failure._tag).toBe("GitError")
        expect(result.failure.stderr).toContain("invalid repo path")
      }
    }
  })
})
