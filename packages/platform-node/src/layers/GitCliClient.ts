/**
 * Live implementation of the GitClient service using ProcessSpawner.
 *
 * This layer depends on ProcessSpawner, so it uses Layer.effect to pull
 * the spawner from context.
 */
import * as fs from "node:fs"
import * as path from "node:path"
import { Effect, Layer, Stream } from "effect"
import {
  CLONE_DEADLINE_MS,
  CLONE_MAX_BYTES,
  CLONE_MAX_FILES,
  GitClient,
  PUSH_DEADLINE_MS,
} from "@runbooks/core/services/GitClient"
import type {
  GitClientShape,
  CloneOptions,
  PushOptions,
  DiffEntry,
  StatusEntry,
  GitInfo,
  CommitOptions,
} from "@runbooks/core/services/GitClient"
import {
  drainOutput,
  ProcessSpawner,
  type ProcessSpawnerShape,
  quoteLines,
} from "@runbooks/core/services/ProcessSpawner"
import { GitError } from "@runbooks/core/errors"
import { sameHttpOrigin, stripUrlCredentials, withGitHttpAuth } from "@runbooks/core/domain/git/url"
import { gitSpawnEnvIn } from "@runbooks/core/domain/git/env"
import { NodeFileSystemLive } from "./NodeFileSystem.ts"

/**
 * The environment for a git run in `cwd`: gitSpawnEnvIn of this process's
 * environment, so it runs no command the repository's own config names.
 */
function repoEnv(spawner: ProcessSpawnerShape, cwd: string) {
  return gitSpawnEnvIn(cwd, process.env).pipe(
    Effect.provideService(ProcessSpawner, spawner),
    Effect.provide(NodeFileSystemLive),
  )
}

/**
 * Run a git command, collect all output, and return stdout lines.
 * Fails with GitError if the exit code is non-zero.
 *
 * `env` overrides the spawn environment; defaults to `repoEnv(spawner, cwd)`.
 * Callers that need extra variables (e.g. a fallback committer identity, a
 * token) build on top of repoEnv, so PATH/HOME/SSH_AUTH_SOCK, the no-prompt
 * guards and the repository-config guards survive.
 */
function runGit(
  spawner: ProcessSpawnerShape,
  args: string[],
  cwd: string,
  stdin?: string,
  env?: Record<string, string | undefined>,
) {
  return Effect.gen(function* () {
    const proc = yield* spawner.spawn("git", args, {
      cwd,
      stdin,
      env: env ?? (yield* repoEnv(spawner, cwd)),
    })
    // stderr as a failure quotes it: a remote's `remote:` lines reach it,
    // as many as the remote sends.
    const { stdout, stderr } = yield* drainOutput(proc.output)
    const code = yield* proc.exitCode

    if (code !== 0) {
      // Some git failures report only on stdout — notably `git commit` printing
      // "nothing to commit, working tree clean" and exiting 1. Fall back to
      // stdout so the real reason surfaces instead of a bare "exit 1".
      return yield* new GitError({
        command: `git ${args.join(" ")}`,
        stderr: stderr.join("\n") || quoteLines(stdout).join("\n"),
        exitCode: code,
      })
    }

    return stdout
  }).pipe(Effect.scoped)
}

/**
 * Whether the repo can resolve a committer identity from git config in *any*
 * scope (local, global, or system). `git config <key>` exits non-zero when the
 * key is unset, which `runGit` surfaces as a GitError — caught here as "not
 * configured". Used to decide whether a fallback author identity is needed.
 */
function hasConfiguredIdentity(spawner: ProcessSpawnerShape, repoPath: string) {
  return Effect.gen(function* () {
    const isSet = (key: string) =>
      runGit(spawner, ["config", key], repoPath).pipe(
        Effect.map((lines) => lines.join("").trim().length > 0),
        Effect.catch(() => Effect.succeed(false)),
      )
    return (yield* isSet("user.name")) && (yield* isSet("user.email"))
  })
}

/**
 * Split the output of a `-z` git command into its NUL-terminated fields. With
 * -z git prints paths verbatim instead of C-quoting spaces and non-ASCII. runGit
 * hands back readline lines, so a field that contains a newline arrives split;
 * joining on "\n" restores it before splitting on NUL. readline also ends a
 * line at a lone "\r" or at "\r\n", so a CR inside a path comes back as "\n"
 * (a limit of the line-based runGit; such paths won't match on disk).
 */
function nulFields(lines: string[]): string[] {
  return lines
    .join("\n")
    .split("\0")
    .filter((f) => f.length > 0)
}

/**
 * Resolve HEAD to a commit SHA, or undefined on an unborn branch (a repo with
 * no commits yet). `--verify --quiet` exits 1 only when HEAD resolves to
 * nothing; any other failure (not a repo, dubious ownership, spawn error)
 * propagates.
 */
function resolveHead(spawner: ProcessSpawnerShape, repoPath: string) {
  return runGit(spawner, ["rev-parse", "--verify", "--quiet", "HEAD"], repoPath).pipe(
    // Exit 1: HEAD resolves to nothing, so no line names a commit.
    Effect.catchTag("GitError", (e) =>
      e.exitCode === 1 ? Effect.succeed<string[]>([]) : Effect.fail(e),
    ),
    Effect.map((lines): string | undefined => lines[0]?.trim() || undefined),
  )
}

/** Max concurrent `git show` reads per diff, so a big change set can't fork hundreds of gits. */
const SHOW_CONCURRENCY = 8

/**
 * The most characters of paths one `git diff` names, separators counted:
 * Windows caps a command line at 32,767 characters, and the rest of it is
 * git's own options. More paths than that go in more than one diff.
 */
export const DIFF_PATHS_CHARS = 16_384

/** `paths` in runs that each name at most DIFF_PATHS_CHARS, a path longer than that in a run alone. */
export function pathRuns(paths: ReadonlyArray<string>): string[][] {
  const runs: string[][] = []
  let chars = DIFF_PATHS_CHARS
  for (const at of paths) {
    if (chars + at.length + 1 > DIFF_PATHS_CHARS) {
      runs.push([])
      chars = 0
    }
    runs.at(-1)!.push(at)
    chars += at.length + 1
  }
  return runs
}

/**
 * git reads each pathspec as the path it names, whatever the user's own
 * environment sets: no glob, no magic such as `:(glob)`, no case folding.
 * git refuses the literal setting alongside any other, so each is set off.
 */
const LITERAL_PATHSPECS = {
  GIT_LITERAL_PATHSPECS: "1",
  GIT_GLOB_PATHSPECS: "0",
  GIT_NOGLOB_PATHSPECS: "0",
  GIT_ICASE_PATHSPECS: "0",
} as const

/**
 * Whether the checkout is a sparse checkout (`git sparse-checkout init` sets
 * core.sparseCheckout). An unset key, or a failure to read it, counts as not.
 */
function isSparseCheckout(spawner: ProcessSpawnerShape, repoPath: string) {
  return runGit(spawner, ["config", "--bool", "--get", "core.sparseCheckout"], repoPath).pipe(
    Effect.map((lines) => lines.join("").trim() === "true"),
    Effect.catch(() => Effect.succeed(false)),
  )
}

/**
 * The repo-relative paths, of those given, that are on disk under `repoRoot`.
 * A directory found missing is remembered, so the many entries outside a
 * sparse checkout cost one lstat per missing directory, not one per file. A
 * path through a symlinked directory counts as missing, as it does for git.
 */
function pathsOnDisk(repoRoot: string, paths: readonly string[]): string[] {
  const dirs = new Map<string, boolean>([[".", true]])
  const isDir = (dir: string): boolean => {
    let found = dirs.get(dir)
    if (found === undefined) {
      found =
        isDir(path.posix.dirname(dir)) &&
        fs.lstatSync(path.join(repoRoot, dir), { throwIfNoEntry: false })?.isDirectory() === true
      dirs.set(dir, found)
    }
    return found
  }
  return paths.filter(
    (p) =>
      isDir(path.posix.dirname(p)) &&
      fs.lstatSync(path.join(repoRoot, p), { throwIfNoEntry: false }) !== undefined,
  )
}

/**
 * In a sparse checkout, clear the skip-worktree bit of every index entry whose
 * file is on disk, as git 2.36 and later do each time they read the index.
 * git 2.34 and 2.35 keep the bit on a file a block wrote outside the cone, and
 * `add` passes over such entries, `--sparse` or not, so the edit would be left
 * out of the commit without a word. A file that is not on disk keeps its bit,
 * so it is never staged as a deletion.
 */
function clearSkipWorktreeOfPresentFiles(spawner: ProcessSpawnerShape, repoPath: string) {
  return Effect.gen(function* () {
    // `-t` tags skip-worktree entries "S "; `-z` ends each entry with NUL and
    // leaves paths unquoted. The spawner splits output at line breaks, so the
    // lines are joined back with "\n". (A path with a carriage return comes
    // back altered, is not found on disk, and keeps its bit.)
    const listed = (yield* runGit(spawner, ["ls-files", "-t", "-z"], repoPath)).join("\n")
    const skipped = listed
      .split("\0")
      .filter((entry) => entry.startsWith("S "))
      .map((entry) => entry.slice(2))
    if (skipped.length === 0) return
    const present = yield* Effect.sync(() => pathsOnDisk(repoPath, skipped))
    if (present.length === 0) return
    yield* runGit(
      spawner,
      ["update-index", "--no-skip-worktree", "-z", "--stdin"],
      repoPath,
      present.map((p) => `${p}\0`).join(""),
    )
  })
}

/**
 * How long checkIgnored waits on `git check-ignore` before it stops it and
 * fails: 5 seconds. The repository panel waits on it to show a folder of at
 * most LIMITS.maxRepositoryEntries (1,000) entries, which git checks in
 * about 30 ms in this checkout. A git that reads a FIFO a checkout's
 * `core.excludesFile` names never ends; past this the panel shows the
 * folder with no entry marked ignored.
 */
export const CHECK_IGNORE_DEADLINE_MS = 5_000

/**
 * How often cloneSimple measures its folder against CLONE_MAX_BYTES and
 * CLONE_MAX_FILES while git runs: each second. A clone that writes 100 MB/s
 * overshoots the bound by about 100 MB before it is stopped; each measure
 * walks the folder, so a shorter interval costs more in a large checkout.
 */
export const CLONE_SIZE_POLL_MS = 1_000

/** The failure of a cloneSimple that Runbooks stopped, saying why. */
const stoppedClone = (why: string) =>
  new GitError({ command: "git clone", stderr: `Runbooks stopped the clone: ${why}`, exitCode: 1 })

/**
 * How many folders a measure of a clone reads at once, and how many of each
 * one's files it stats at once: 8, so no more than 64 stats are in flight.
 * It measures 100,000 empty files in about 0.2 seconds spread over 100
 * folders, and 0.4 in one; one folder and one file at a time took about
 * 1.2, and 32 folders at once were no faster than 8.
 */
export const MEASURE_POOL = 8

/** How folderUse reads a folder: node:fs's promises, or a test's stand-in. */
export interface FolderReader {
  readonly opendir: (
    dir: string,
  ) => Promise<AsyncIterable<{ readonly name: string; isDirectory(): boolean }>>
  readonly lstat: (at: string) => Promise<{ readonly size: number }>
}

/**
 * What `dir` holds, all the way down: `bytes`, the sum of its files'
 * sizes, links counted as themselves, and `entries`, its files, folders and
 * links. It streams each folder (opendir), MEASURE_POOL folders at once,
 * each statting MEASURE_POOL files at once, so a wide folder or a deep one
 * holds no more than a path for each folder still to read. It stops once
 * either count is over its bound, or
 * `signal` aborts, giving what it counted by then. A folder not there yet
 * holds nothing; an entry that goes while it is walked (git renames its
 * temporary files) counts as an entry of 0 bytes.
 */
export async function folderUse(
  dir: string,
  bounds: { readonly bytes: number; readonly entries: number },
  reader: FolderReader = fs.promises,
  signal?: AbortSignal,
): Promise<{ bytes: number; entries: number }> {
  const folders = [dir]
  let bytes = 0
  let entries = 0
  let reading = 0
  const waiting: Array<() => void> = []
  const wake = () => {
    for (const resume of waiting.splice(0)) resume()
  }
  const done = () => bytes > bounds.bytes || entries > bounds.entries || signal?.aborted === true

  /** Adds the sizes of `files`, statted at once. */
  const weigh = async (files: ReadonlyArray<string>) => {
    const sizes = await Promise.all(
      files.map((at) =>
        reader.lstat(at).then(
          (stat) => stat.size,
          () => 0,
        ),
      ),
    )
    // Added after the wait: `bytes += await` would add to the count from
    // before it, losing what other folders added meanwhile.
    for (const size of sizes) bytes += size
  }
  const read = async (folder: string) => {
    const listing = await reader.opendir(folder).catch(() => undefined)
    if (listing === undefined) return
    let files: string[] = []
    try {
      // Leaving the loop closes the folder.
      for await (const entry of listing) {
        entries++
        if (done()) return
        const at = path.join(folder, entry.name)
        if (entry.isDirectory()) {
          folders.push(at)
          wake()
        } else {
          files.push(at)
          if (files.length === MEASURE_POOL) {
            await weigh(files)
            files = []
          }
        }
      }
    } catch {
      // A folder that went while it was read: what was read of it counts.
    }
    await weigh(files)
  }
  const worker = async () => {
    while (!done()) {
      const next = folders.pop()
      if (next !== undefined) {
        reading++
        try {
          await read(next)
        } finally {
          reading--
          wake()
        }
      } else if (reading === 0) {
        break
      } else {
        await new Promise<void>((resume) => {
          waiting.push(resume)
        })
      }
    }
    wake()
  }
  await Promise.all(Array.from({ length: MEASURE_POOL }, worker))
  return { bytes, entries }
}

const CLONE_BOUNDS = { bytes: CLONE_MAX_BYTES, entries: CLONE_MAX_FILES }

/** Fails, as stoppedClone, when `dest` holds more than CLONE_MAX_BYTES or CLONE_MAX_FILES. */
const refuseOverSize = (dest: string) =>
  Effect.flatMap(
    Effect.promise((signal) => folderUse(dest, CLONE_BOUNDS, fs.promises, signal)),
    ({ bytes, entries }) =>
      bytes > CLONE_MAX_BYTES
        ? Effect.fail(stoppedClone(`it holds more than ${CLONE_MAX_BYTES / 1024 ** 3} GiB`))
        : entries > CLONE_MAX_FILES
          ? Effect.fail(
              stoppedClone(
                `it holds more than ${CLONE_MAX_FILES.toLocaleString("en-US")} files and folders`,
              ),
            )
          : Effect.void,
  )

/** Measures `dest` each CLONE_SIZE_POLL_MS, and fails at the first measure over a bound. */
const watchSize = (dest: string): Effect.Effect<never, GitError> =>
  Effect.forever(Effect.andThen(Effect.sleep(CLONE_SIZE_POLL_MS), refuseOverSize(dest)))

/** A full or abbreviated commit id (SHA-1 or SHA-256). */
const COMMIT_SHA = /^[0-9a-f]{7,64}$/i

function makeGitClient(spawner: ProcessSpawnerShape): GitClientShape {
  return {
    cloneSimple: (url: string, dest: string, options?: CloneOptions) =>
      Effect.gen(function* () {
        // The token rides in the environment, never in the URL, so the clone's
        // origin (and its .git/config) stays credential-free. Every command
        // below gets the same auth, since a commit may be fetched by id.
        // No repo exists yet, so its environment is read from dest's parent;
        // the follow-up commands reuse it for the same reason they reuse the
        // auth.
        const sshEnv = yield* repoEnv(
          spawner,
          path.dirname(path.resolve(options?.repoPath ?? "", dest)),
        )
        const env = withGitHttpAuth(sshEnv, url, options?.token, options?.username)
        const ref = options?.ref
        // `git clone --branch` takes only a branch or tag name, so a commit
        // is checked out once the clone is down.
        const commit = ref !== undefined && COMMIT_SHA.test(ref) ? ref : undefined

        const cloneArgs = ["clone", "--progress"]
        if (commit) cloneArgs.push("--no-checkout")
        if (ref && !commit) cloneArgs.push("--branch", ref)
        // `--` so a URL starting with `-` can never read as an option.
        cloneArgs.push("--", url, dest)
        yield* runGit(spawner, cloneArgs, options?.repoPath ?? ".", undefined, env)

        let rev = "HEAD"
        if (commit) {
          const fetched = yield* runGit(
            spawner,
            ["rev-parse", "--verify", "--quiet", `${commit}^{commit}`],
            dest,
            undefined,
            env,
          ).pipe(
            Effect.as(true),
            Effect.catchTag("GitError", () => Effect.succeed(false)),
          )
          if (fetched) {
            rev = commit
          } else {
            // Not reachable from anything the clone fetched (e.g. a pull
            // request head): ask for it by id.
            yield* runGit(spawner, ["fetch", "origin", commit], dest, undefined, env)
            rev = "FETCH_HEAD"
          }
        }

        if (commit) {
          yield* runGit(spawner, ["checkout", "--detach", rev], dest, undefined, env)
        }
        // A clone that ends between two measures is measured once more.
        yield* refuseOverSize(dest)
      }).pipe(
        // Whichever ends first: the clone, or a measure over the bound.
        Effect.raceFirst(watchSize(dest)),
        Effect.timeoutOrElse({
          duration: CLONE_DEADLINE_MS,
          orElse: () =>
            Effect.fail(
              stoppedClone(`it was still running after ${CLONE_DEADLINE_MS / 60_000} minutes`),
            ),
        }),
      ),

    push: (repoPath: string, remote: string, branch: string, options?: PushOptions) =>
      Effect.gen(function* () {
        // A push that reaches only a remote off this machine, and that
        // repository alone:
        //  - protocol.file.allow=never refuses a remote on this machine: a
        //    path or a `file://` URL, which the repository's config can name
        //    (url, pushurl, pushInsteadOf). git runs that repository's
        //    receive-pack and receive hooks here, and clears command-scope
        //    config for them, so no override reaches them.
        //  - --recurse-submodules=no: the repository's push.recurseSubmodules
        //    (or submodule.recurse) would push its submodules first, each to
        //    the remote its own config names.
        //  - git's own receive-pack: a remote's `receivepack` in the
        //    repository's config is the command an ssh remote runs, and
        //    command-scope config can't replace it (git keeps the first value
        //    it reads).
        const args = [
          "-c",
          "protocol.file.allow=never",
          "push",
          "--recurse-submodules=no",
          "--receive-pack=git-receive-pack",
        ]
        if (options?.setUpstream) {
          args.push("-u")
        }
        // `--` keeps a branch that looks like an option (e.g.
        // `--receive-pack=<command>`, which git would run) a refspec.
        args.push("--", remote, branch)
        const env = yield* repoEnv(spawner, repoPath)

        // Authenticate this one push through the environment rather than by
        // rewriting the remote URL, so the token never lands in .git/config and
        // an SSH remote keeps its own user and port. `--push` reads the URL the
        // push will actually use (pushurl / pushInsteadOf applied). Callers
        // bind the token to the fetch URL's host (e.g. resolveGitHubTokenForRepo
        // reads getRemoteUrl), so a push URL on another origin gets no token:
        // that push authenticates the way git would on its own.
        if (options?.token) {
          const [pushUrl = ""] = yield* runGit(
            spawner,
            ["remote", "get-url", "--push", remote],
            repoPath,
          )
          const [fetchUrl = ""] = yield* runGit(spawner, ["remote", "get-url", remote], repoPath)
          if (sameHttpOrigin(pushUrl, fetchUrl)) {
            const authEnv = withGitHttpAuth(env, pushUrl, options.token, options.username)
            yield* runGit(spawner, args, repoPath, undefined, authEnv)
            return
          }
        }

        yield* runGit(spawner, args, repoPath, undefined, env)
      }).pipe(
        // Ending the push stops git and its process group, its ssh with it.
        Effect.timeoutOrElse({
          duration: PUSH_DEADLINE_MS,
          orElse: () =>
            Effect.fail(
              new GitError({
                command: "git push",
                stderr: `Runbooks stopped the push: it was still running after ${PUSH_DEADLINE_MS / 60_000} minutes`,
                exitCode: 1,
              }),
            ),
        }),
      ),

    deleteBranch: (repoPath: string, branch: string) =>
      Effect.asVoid(runGit(spawner, ["branch", "-d", "--", branch], repoPath)),

    getCurrentBranch: (repoPath: string) =>
      Effect.gen(function* () {
        const lines = yield* runGit(spawner, ["rev-parse", "--abbrev-ref", "HEAD"], repoPath)
        return lines[0] ?? ""
      }),

    hasLocalBranch: (repoPath: string, branch: string) =>
      runGit(spawner, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], repoPath).pipe(
        Effect.as(true),
        // Exit 1: no such branch. Anything else is a repository git couldn't read.
        Effect.catchTag("GitError", (e) =>
          e.exitCode === 1 ? Effect.succeed(false) : Effect.fail(e),
        ),
      ),

    getRepoRoot: (repoPath: string) =>
      Effect.gen(function* () {
        // `--show-toplevel` resolves the repo root from anywhere inside the
        // work tree, so a user who picks a subdirectory of their checkout
        // still ends up registering the repo itself.
        const lines = yield* runGit(spawner, ["rev-parse", "--show-toplevel"], repoPath)
        return lines[0]?.trim() ?? ""
      }),

    getRemoteUrl: (repoPath: string) =>
      Effect.gen(function* () {
        const lines = yield* runGit(spawner, ["remote", "get-url", "origin"], repoPath)
        return stripUrlCredentials(lines[0] ?? "")
      }),

    getInfo: (repoPath: string) =>
      Effect.gen(function* () {
        const branchLines = yield* runGit(spawner, ["rev-parse", "--abbrev-ref", "HEAD"], repoPath)
        let branch = branchLines[0] ?? ""

        // Determine ref type. A named branch is a branch even when its tip is
        // tagged. Checking out a tag always detaches HEAD (abbrev-ref prints
        // "HEAD"), so only then ask whether HEAD sits exactly on a tag, and
        // report the tag name as the ref.
        let refType: GitInfo["refType"] = "branch"
        if (branch === "HEAD") {
          const tagResult = yield* runGit(
            spawner,
            ["describe", "--tags", "--exact-match", "HEAD"],
            repoPath,
          ).pipe(Effect.catch(() => Effect.succeed([] as string[])))
          const tag = tagResult[0]?.trim()
          if (tag) {
            branch = tag
            refType = "tag"
          } else {
            refType = "detached"
          }
        }

        // Get remote URL, minus any token a checkout carries in it: this is
        // returned to the renderer (git:local-repo, workspace:tree).
        const remoteUrl = yield* runGit(spawner, ["remote", "get-url", "origin"], repoPath).pipe(
          Effect.map((lines) => lines[0] && stripUrlCredentials(lines[0])),
          Effect.orElseSucceed(() => undefined),
        )

        // Get commit SHA
        const shaLines = yield* runGit(spawner, ["rev-parse", "HEAD"], repoPath).pipe(
          Effect.catch(() => Effect.succeed([] as string[])),
        )
        const commitSha = shaLines[0]

        return { branch, refType, remoteUrl, commitSha } satisfies GitInfo
      }),

    diff: (repoPath: string, paths?: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        // Diff the worktree against HEAD, the same base originalContent comes
        // from, so staged changes get real counts too (plain `git diff` is
        // worktree vs index and reports nothing for them). HEAD is resolved
        // once so the counts and every `git show` below read the same commit
        // even if a commit lands mid-poll. An unborn branch has no HEAD to
        // compare against, so fall back to worktree vs index.
        const head = yield* resolveHead(spawner, repoPath)

        // One diff for every path, or for the paths asked for, a diff for each
        // run of them (`pathRuns`), each path literal. -z keeps paths
        // verbatim; --no-renames keeps one path per record, matching `status`. --raw adds each path's
        // status letter, so paths added relative to HEAD skip the `git show`
        // below instead of spawning one that is certain to fail.
        // --no-ext-diff and --no-textconv: no external diff, diff driver or
        // textconv the checkout's config names runs. --raw --numstat runs
        // none of them today; the flags keep it so if the format changes.
        const diffArgs = [
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--raw",
          "--numstat",
          "-z",
          "--no-renames",
        ]
        if (head) diffArgs.push(head)
        diffArgs.push("--")
        // The repository's environment, read once (`repoEnv` runs git to read
        // its config) for the diff and every `git show` below.
        const env = yield* repoEnv(spawner, repoPath)
        const diffEnv = paths === undefined ? env : { ...env, ...LITERAL_PATHSPECS }
        const outputs = yield* Effect.forEach(paths === undefined ? [[]] : pathRuns(paths), (run) =>
          runGit(spawner, [...diffArgs, ...run], repoPath, undefined, diffEnv),
        )
        const fields = outputs.flatMap(nulFields)
        const asked = paths === undefined ? undefined : new Set(paths)

        const addedPaths = new Set<string>()
        const stats: { addStr: string; delStr: string; diffPath: string }[] = []
        for (let i = 0; i < fields.length; i++) {
          const field = fields[i]!
          // Raw records come first, as two fields:
          // `:<omode> <nmode> <osha> <nsha> <X>` then `<path>`. A numstat
          // record never starts with ':', so the two can't be confused.
          const raw = /^:[0-7]+ [0-7]+ \S+ \S+ ([A-Z])\d*$/.exec(field)
          if (raw) {
            const rawPath = fields[++i]
            if (raw[1] === "A" && rawPath !== undefined) addedPaths.add(rawPath)
            continue
          }
          // Then numstat records: `<added>\t<deleted>\t<path>`; the path may
          // itself contain tabs.
          const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(field)
          if (!match) continue
          // All three capture groups are required.
          const [, addStr, delStr, diffPath] = match
          // A literal path names a folder's files too: only those asked for.
          if (asked !== undefined && !asked.has(diffPath!)) continue
          stats.push({ addStr: addStr!, delStr: delStr!, diffPath: diffPath! })
        }

        return yield* Effect.forEach(
          stats,
          ({ addStr, delStr, diffPath }) =>
            Effect.gen(function* () {
              const isBinary = addStr === "-" && delStr === "-"

              // Original (HEAD) content. The Changed Files view needs this to
              // render deleted files at all and to compute the before/after diff
              // for modified files. A path added relative to HEAD (a staged new
              // file, the new side of a staged rename) has none, so it isn't
              // read. Should `git show` still fail, treat that as "no original"
              // rather than an error so the rest of the diff still renders.
              // --no-textconv: the blob as committed, never through a textconv
              // the checkout's config names.
              const originalContent =
                isBinary || !head || addedPaths.has(diffPath)
                  ? undefined
                  : yield* runGit(
                      spawner,
                      ["show", "--no-textconv", `${head}:${diffPath}`],
                      repoPath,
                      undefined,
                      env,
                    ).pipe(
                      Effect.map((lines): string | undefined => lines.join("\n")),
                      Effect.orElseSucceed(() => undefined),
                    )

              return {
                path: diffPath,
                changeType: "modified",
                additions: isBinary ? 0 : parseInt(addStr, 10),
                deletions: isBinary ? 0 : parseInt(delStr, 10),
                originalContent,
                isBinary,
              } satisfies DiffEntry
            }),
          { concurrency: SHOW_CONCURRENCY },
        )
      }),

    status: (repoPath: string) =>
      Effect.gen(function* () {
        // -z prints paths verbatim; without it git C-quotes any path with a
        // space or non-ASCII character (`"my file.txt"`).
        const lines = yield* runGit(
          spawner,
          ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
          repoPath,
        )
        const fields = nulFields(lines)
        const entries: StatusEntry[] = []
        for (let i = 0; i < fields.length; i++) {
          const field = fields[i]!
          const xy = field.slice(0, 2)
          const entry: StatusEntry = { path: field.slice(3), status: xy.trim() }
          // A rename/copy record is followed by a second field holding the
          // path it came from: new path first, then the old one.
          if (xy.includes("R") || xy.includes("C")) {
            entries.push({ ...entry, origPath: fields[++i] })
          } else {
            entries.push(entry)
          }
        }
        return entries
      }),

    hasCommits: (repoPath: string) =>
      // Errors propagate (see resolveHead), so callers' best-effort fallbacks apply.
      resolveHead(spawner, repoPath).pipe(Effect.map((sha) => sha !== undefined)),

    hasCommitsNotIn: (repoPath: string, ref: string) =>
      runGit(spawner, ["rev-list", "--count", `${ref}..HEAD`, "--"], repoPath).pipe(
        Effect.map((lines) => Number(lines[0]) > 0),
      ),

    countCommitsNotIn: (repoPath: string, ref: string) =>
      runGit(spawner, ["rev-list", "--count", `${ref}..HEAD`, "--"], repoPath).pipe(
        Effect.map((lines) => Number(lines[0])),
      ),

    hasCommitsNotOnRemote: (repoPath: string, remote: string) =>
      runGit(
        spawner,
        ["rev-list", "--count", "HEAD", "--not", `--remotes=${remote}`, "--"],
        repoPath,
      ).pipe(Effect.map((lines) => Number(lines[0]) > 0)),

    checkIgnored: (repoPath: string, paths: string[]) =>
      Effect.gen(function* () {
        if (paths.length === 0) return new Set<string>()
        // -z: NUL-separated paths in and out. Without it git C-quotes
        // non-ASCII paths in its output, so they never match the input.
        const stdin = paths.map((p) => `${p}\0`).join("")
        const env = yield* repoEnv(spawner, repoPath)
        const stopped = (why: string) =>
          new GitError({
            command: "git check-ignore",
            stderr: `Runbooks stopped git check-ignore: ${why}`,
            exitCode: 1,
          })
        // git prints only paths it was asked, each as asked, so an answer
        // longer than the question names one it wasn't asked: none of it is
        // taken. Each line counts one for its break, the last one too.
        const most = stdin.length + 1
        return yield* Effect.gen(function* () {
          const proc = yield* spawner.spawn("git", ["check-ignore", "-z", "--stdin"], {
            cwd: repoPath,
            stdin,
            env,
          })
          let answered = 0
          const bounded = Stream.mapEffect(proc.output, (piece) => {
            if (piece.source === "stdout") answered += piece.line.length + (piece.continues ? 0 : 1)
            return answered > most
              ? Effect.fail(stopped("it answered with more than it was asked"))
              : Effect.succeed(piece)
          })
          // Its exit code goes unread: 1 just means no path is ignored.
          const { stdout } = yield* drainOutput(bounded)
          return new Set(nulFields(stdout))
        }).pipe(
          // Ending the scope stops git.
          Effect.scoped,
          Effect.timeoutOrElse({
            duration: CHECK_IGNORE_DEADLINE_MS,
            orElse: () =>
              Effect.fail(
                stopped(`it was still running after ${CHECK_IGNORE_DEADLINE_MS / 1000} seconds`),
              ),
          }),
        )
      }),

    createBranch: (repoPath: string, branch: string) =>
      Effect.asVoid(runGit(spawner, ["checkout", "-b", branch], repoPath)),

    stageAll: (repoPath: string, excludePaths: string[] = []) =>
      Effect.gen(function* () {
        // In a sparse checkout (a GitClone with a repo path), plain `add -A`
        // leaves out what a block wrote outside the sparse-checkout cone: it
        // skips edits to tracked files there without a word and fails on new
        // files. `--sparse` stages them like any other change, once no file
        // on disk is still flagged skip-worktree (which git 2.34 and 2.35
        // leave to us).
        const sparse = yield* isSparseCheckout(spawner, repoPath)
        if (sparse) yield* clearSkipWorktreeOfPresentFiles(spawner, repoPath)
        const add = sparse ? ["add", "-A", "--sparse"] : ["add", "-A"]
        // The `:(exclude)` magic pathspec needs a positive pathspec ('.')
        // alongside it. Used to keep embedded git repos out of the commit so
        // they aren't staged as broken submodule gitlinks.
        const excludes = excludePaths.map((p) => `:(exclude)${p.replace(/\/+$/, "")}`)
        const args = excludes.length === 0 ? add : [...add, "--", ".", ...excludes]
        yield* runGit(spawner, args, repoPath).pipe(
          // git before 2.34 has no `--sparse`. How a git that old stages a
          // sparse checkout without it is not tested here, so say what is
          // needed rather than risk committing only part of what the blocks
          // wrote.
          Effect.mapError((e) =>
            sparse && e._tag === "GitError" && /unknown option [`']sparse'/.test(e.stderr)
              ? new GitError({
                  command: e.command,
                  stderr:
                    "This checkout is a sparse checkout (cloned with a repo path), and staging the files " +
                    "written outside it needs `git add --sparse`, from git 2.34 or later. Upgrade git, " +
                    "or clone the repository without a repo path.",
                  exitCode: e.exitCode,
                })
              : e,
          ),
        )
      }),

    commit: (repoPath: string, message: string, options?: CommitOptions) =>
      Effect.gen(function* () {
        const args = ["commit", "-m", message]
        if (options?.allowEmpty) {
          args.push("--allow-empty")
        }

        // Respect the user's own git identity when one is configured. Only when
        // the repo can resolve no identity at all (fresh machine / clean CI) do
        // we fall back to the authenticated user's identity so the commit — and
        // therefore MR/PR creation — doesn't die with "author identity unknown".
        // Inject it via env (not `-c`) so the GitError command string stays
        // "git commit …" and the values never leak into error output.
        let env: Record<string, string | undefined> | undefined
        if (options?.author && !(yield* hasConfiguredIdentity(spawner, repoPath))) {
          const { name, email } = options.author
          env = {
            ...(yield* repoEnv(spawner, repoPath)),
            GIT_AUTHOR_NAME: name,
            GIT_AUTHOR_EMAIL: email,
            GIT_COMMITTER_NAME: name,
            GIT_COMMITTER_EMAIL: email,
          }
        }

        yield* runGit(spawner, args, repoPath, undefined, env)
      }),
  }
}

export const GitCliClientLive = Layer.effect(
  GitClient,
  Effect.gen(function* () {
    const spawner = yield* ProcessSpawner
    return makeGitClient(spawner)
  }),
)
