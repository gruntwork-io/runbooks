import { Result } from "effect"
import { GitError } from "../../errors/index.ts"
import { gitCloneArgs } from "./clone-args.ts"

export interface CloneStepOptions {
  readonly ref?: string
  readonly repoPath?: string
  readonly local?: boolean
}

export interface CloneStep {
  readonly args: string[]
  readonly skipIfNoCommits?: boolean
}

export function normalizeRepoPath(
  repoPath: string | undefined,
): Result.Result<string | undefined, GitError> {
  const trimmed = (repoPath ?? "").trim()
  const slashed = trimmed.replace(/\\/g, "/")
  if (/^(?:\/|[A-Za-z]:)/.test(slashed) || slashed.split("/").includes("..")) {
    return Result.fail(
      new GitError({
        command: "git sparse-checkout",
        stderr: `invalid repo path "${trimmed}": use a directory inside the repository, relative to its root`,
        exitCode: 1,
      }),
    )
  }
  const normalized = slashed.replace(/^(?:\.\/+)+/, "").replace(/\/+$/, "")
  return Result.succeed(normalized === "" || normalized === "." ? undefined : normalized)
}

export function buildCloneSteps(
  url: string,
  dest: string,
  options: CloneStepOptions = {},
): Result.Result<CloneStep[], GitError> {
  return Result.map(normalizeRepoPath(options.repoPath), (repoPath) => {
    const { ref, local } = options
    if (!repoPath && !local) return [{ args: gitCloneArgs(url, dest, { ref }) }]
    const sparse = repoPath
      ? [
          // Before git 2.37, sparse-checkout set without init --cone uses non-cone patterns.
          { args: ["-C", dest, "sparse-checkout", "init", "--cone"] },
          { args: ["-C", dest, "sparse-checkout", "set", "--", repoPath] },
        ]
      : []
    return [
      { args: gitCloneArgs(url, dest, { ref, sparse: repoPath !== undefined, local }) },
      ...sparse,
      { args: ["-C", dest, "checkout"], skipIfNoCommits: true },
    ]
  })
}
