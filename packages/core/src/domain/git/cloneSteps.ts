/**
 * The git commands a `<GitClone>` block runs, shared by the Electron git:clone
 * handler and the test CLI so `runbooks test` clones exactly what the app does.
 *
 * A repo path (`prefilledRepoPath`, or the block's "Repo Path" field) makes it
 * a sparse clone: a blobless clone with no checkout, a cone-mode
 * `sparse-checkout` of that directory, then the checkout. Cone mode also
 * checks out the files directly inside each parent directory of the path,
 * including the repository root, so the result is not the subdirectory alone.
 *
 * A checkout on this machine (`local`) is cloned with no checkout, and
 * checked out after, so the one step that reads the checkout, the clone,
 * is the first: its git runs with the checkout's config read, and the
 * rest in the clone.
 */
import { Result } from "effect"
import { GitError } from "../../errors/index.ts"
import { gitCloneArgs } from "./clone-args.ts"

export interface CloneStepOptions {
  /** Branch or tag to clone, passed to `git clone --branch`. */
  readonly ref?: string
  /** Directory to sparse-checkout, relative to the repository root. */
  readonly repoPath?: string
  /** `url` is a checkout on this machine, cloned locally (`GitCloneArgsOptions.local`). */
  readonly local?: boolean
}

/** One git command of a clone. */
export interface CloneStep {
  /** The arguments to `git`. */
  readonly args: string[]
  /**
   * Skip this step when the clone has no commits (HEAD names a branch that
   * does not exist yet). There is nothing to check out, and `git checkout`
   * would fail with "You are on a branch yet to be born" instead of letting
   * the caller report the repository as empty.
   */
  readonly skipIfNoCommits?: boolean
}

/**
 * Normalize a repo path for sparse checkout: trim it, turn `\` into `/` (git
 * paths are always `/`-separated, so a Windows-style `modules\vpc` would
 * otherwise match nothing), and drop a leading `./` and trailing `/`.
 * Succeeds with undefined when the path names the whole repository (`""` or
 * `"."`). Fails for an absolute path or one with a `..` segment, since neither
 * names a directory inside the repository.
 */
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

/**
 * The git commands that clone `url` into `dest`, to run in order, stopping at
 * the first failure and skipping a `skipIfNoCommits` step when the clone turned
 * out empty. Every command addresses `dest` itself (`-C`), so none needs a
 * working directory.
 *
 * In a sparse clone the final `checkout` downloads file contents from the
 * remote (the clone is blobless), so every step, not only `clone`, needs
 * access to the repository's credentials.
 */
export function buildCloneSteps(
  url: string,
  dest: string,
  options: CloneStepOptions = {},
): Result.Result<CloneStep[], GitError> {
  return Result.map(normalizeRepoPath(options.repoPath), (repoPath) => {
    // gitCloneArgs ends option parsing with `--`, so an option-like URL or
    // destination is never read as an option.
    const { ref, local } = options
    if (!repoPath && !local) return [{ args: gitCloneArgs(url, dest, { ref }) }]
    const sparse = repoPath
      ? [
          // `init --cone` first: before git 2.37, `set` on its own uses
          // non-cone patterns.
          { args: ["-C", dest, "sparse-checkout", "init", "--cone"] },
          { args: ["-C", dest, "sparse-checkout", "set", "--", repoPath] },
        ]
      : []
    return [
      { args: gitCloneArgs(url, dest, { ref, sparse: repoPath !== undefined, local }) },
      ...sparse,
      // A repository with no commits yet has nothing to check out. Its
      // sparse-checkout rules still apply once it has some.
      { args: ["-C", dest, "checkout"], skipIfNoCommits: true },
    ]
  })
}
