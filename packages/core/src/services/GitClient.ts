import { Context, Effect, type Scope } from "effect"
import type { GitError, SpawnError } from "../errors/index.ts"
import type { OutputBounds, SpawnedProcess } from "./ProcessSpawner.ts"

export interface CloneOptions {
  /** Branch, tag or commit SHA to check out. Defaults to the remote's default branch. */
  readonly ref?: string
  readonly repoPath?: string
  readonly token?: string
  /** Basic-auth username sent with `token` (see gitCredentialUsername); defaults to `x-access-token`. */
  readonly username?: string
  readonly force?: boolean
}

/**
 * How long a cloneSimple may run, checkout included, before Runbooks stops
 * it: 10 minutes. A remote chooses what it sends, and the stall bound
 * (gitSpawnEnv) ends only a remote that stops sending, not one that sends
 * slowly, or without end. A runbook repository clones in seconds; this lets
 * a large repository through on a slow link (CLONE_MAX_BYTES in 10 minutes
 * is about 3.6 MB/s).
 */
export const CLONE_DEADLINE_MS = 10 * 60_000

/**
 * How long a push may run before Runbooks stops it: 10 minutes, as for a
 * clone. The http stall bound (gitSpawnEnv) ends only an http remote that
 * stops reading, and ssh's keepalives end only a connection that drops: an
 * ssh remote that connects and then sends nothing held a push until the
 * person cancelled it. A pull request's branch carries what a run changed in
 * a repository, so a push is no larger than a clone, and this lets one as
 * large as CLONE_MAX_BYTES through at the link CLONE_DEADLINE_MS allows.
 */
export const PUSH_DEADLINE_MS = 10 * 60_000

/**
 * How much a cloneSimple's folder may hold, counted as the sum of its files'
 * sizes, before Runbooks stops it: 2 GiB. The clone is a copy in the app's
 * user data, kept while the runbook is open. GitHub asks that a repository
 * stay under 1 GB, and a checkout on disk is its packed history plus its
 * files, about twice that.
 */
export const CLONE_MAX_BYTES = 2 * 1024 ** 3

/**
 * How many entries (files, folders and links) a cloneSimple's folder may
 * hold before Runbooks stops it: 100,000. An empty file costs its bytes
 * nothing, but each entry takes space on disk and a read in each measure
 * of the folder, so a clone of many empty files needs a bound of its own.
 * The largest real checkout testdata opens as a remote runbook, a fresh
 * clone of gruntwork-io/runbooks main, holds 1,881 (1,500 files and 381
 * folders); this is about 50 times that. A measure of 100,000 entries in
 * one folder, .git included, takes about 0.73 s.
 */
export const CLONE_MAX_FILES = 100_000

/**
 * The most of a remote's branch and tag listing listRemoteRefs reads: 10,000,000
 * characters of `git ls-remote` stdout. A remote chooses what it lists, so
 * a bound keeps one from filling memory. A listed ref costs about 70
 * characters (an id, a tab, `refs/heads/` and the name), so this is about
 * 140,000 branches and tags, far past any repository a runbook lives in.
 */
export const REF_LIST_MAX_CHARS = 10_000_000

/**
 * How long listRemoteRefs waits on `git ls-remote` before giving up: 60
 * seconds. The stall bound (gitSpawnEnv) ends only an http remote that
 * stops sending; an ssh remote that connects and sends nothing, or a
 * remote that sends slowly, would hold the listing for good. A remote lists
 * its refs in seconds: REF_LIST_MAX_CHARS at the slow link
 * CLONE_DEADLINE_MS allows (about 3.6 MB/s) takes about 3, and a minute
 * leaves room for an ssh handshake and a slow host.
 */
export const REF_LIST_DEADLINE_MS = 60_000

/**
 * How long a git that reads a repository (rev-parse, status, diff, ls-files,
 * rev-list, branch, remote, config, show) may run before Runbooks stops it:
 * 60 seconds. The method that ran it then fails with a GitError Runbooks
 * stopped (`stoppedByRunbooks`), git killed. A git that reads a FIFO a
 * checkout's config names never ends. These answer in under a second on a
 * repository of 220,000 files: on an Apple M4 Max with Git 2.54, `status`
 * took 0.46 to 0.47 seconds over 5 runs (1.0 for 200,000 untracked files,
 * one run), `diff HEAD --numstat` 0.23 to 0.26, `ls-files` 0.03 to 0.04 and
 * `rev-parse` 0.01, so a minute is over 50 times the longest.
 */
export const GIT_READ_DEADLINE_MS = 60_000

/**
 * How long a git that writes a repository (add, commit, update-index) may
 * run before Runbooks stops it: 10 minutes, as for a clone or a push. On the
 * same machine `add -A` of 200,000 new small files took 132 seconds (one
 * run) and a commit of them 8.8, so this is over 4 times the longest.
 */
export const GIT_WRITE_DEADLINE_MS = 10 * 60_000

/**
 * How much of its stdout a git that answers a question holds before Runbooks
 * stops it (rev-parse, branch, remote, config, describe, rev-list, and a
 * clone, fetch, checkout or push, which print none): 65,536 characters and
 * 1,000 lines, counted as `stdoutWithin` counts them. The method that ran
 * it then fails with a GitError Runbooks stopped (`stoppedByRunbooks`), git
 * killed. The longest answer in GitCliClient.test.ts is 79 characters, and
 * the longest a git can give is a path or a URL.
 */
export const GIT_ANSWER_BOUNDS: OutputBounds = { chars: 65_536, lines: 1_000 }

/**
 * How much of its stdout a git that lists holds (status, diff, ls-files):
 * 134,217,728 characters (128 MiB) and 1,000,000 lines. On an Apple M4 Max
 * with Git 2.54, `status` of 200,000 untracked files printed 7.2 MB (36
 * characters a path) and `ls-files -t -z` of 200,000 files 7.0 MB, one run
 * each. So 128 MiB holds the listing of a million files at 120 characters a
 * path. A repository with more fails the call that lists it, naming this
 * limit. A git that writes (add, update-index, commit) has none: nothing
 * reads what it prints, and a commit prints its summary, which names each
 * file it adds, after it moves the branch.
 */
export const GIT_LISTING_BOUNDS: OutputBounds = { chars: 128 * 1024 ** 2, lines: 1_000_000 }

/**
 * How much of a file's committed text `diff` holds (`git show`):
 * 1,048,576 characters and as many lines, twice the 524,288 bytes of a file
 * the window shows (`LIMITS.maxRepositoryFileBytes`). A file whose text is
 * longer gives no committed text, and its entry says so
 * (`DiffEntry.originalTooLarge`). Each changed file holds its text until the
 * changes are read, up to 500 files.
 */
export const GIT_FILE_BOUNDS: OutputBounds = { chars: 1_048_576, lines: 1_048_576 }

/** The token a git sends a remote, over https to its host only, and as whom (see gitCredentialUsername). */
export type RemoteAuth = Pick<CloneOptions, "token" | "username">

declare const builtByGitClient: unique symbol

/**
 * The environment a git runs with, as GitClient built it (`environment`,
 * `environmentIn`): gitSpawnEnv's guards, and in a checkout the overrides
 * of the commands its config names. `start` takes no other.
 */
export type GitEnvironment = Readonly<Record<string, string | undefined>> & {
  readonly [builtByGitClient]: true
}

/** What `environment` adds for a git that runs in no checkout. */
export interface GitEnvironmentOptions {
  /** The folder the user's core.sshCommand is read in, includeIf rules and all (resolveSshCommand). */
  readonly sshCommandFrom?: string
  /** A token git sends `url`'s host, over https only (withGitHttpAuth). */
  readonly auth?: { readonly url: string } & RemoteAuth
}

/** The token a push sends (`PushOptions.auth`), and the URL its caller chose it for. */
export interface PushAuth {
  readonly token: string
  /** Basic-auth username sent with `token` (see gitCredentialUsername); defaults to `x-access-token`. */
  readonly username?: string
  /**
   * The http(s) URL whose host the caller chose `token` for, as the caller
   * read it: GitPullRequest's origin, GitClone's Git URL. git sends the
   * token to that URL's origin (scheme, host and port) only, and only when
   * every URL the push goes to, as the repository's config and the user's
   * rewrite it (insteadOf, pushInsteadOf, pushurl), is on that origin. Else
   * the push sends no token, and authenticates as git would on its own.
   */
  readonly url: string
}

export interface PushOptions {
  readonly auth?: PushAuth
  readonly setUpstream?: boolean
}

/**
 * One file's worktree-vs-HEAD line counts, as git counts them (`git diff
 * HEAD --numstat`): none for a binary file, which git counts with `-`.
 */
export interface DiffCount {
  readonly path: string
  readonly additions: number
  readonly deletions: number
  readonly isBinary: boolean
}

/** One file's worktree-vs-HEAD line counts (`git diff HEAD --numstat`), and its committed text. */
export interface DiffEntry extends DiffCount {
  readonly changeType: string
  /** The file's content at HEAD; undefined when it has none (new file, unborn branch, binary), or when `originalTooLarge`. */
  readonly originalContent?: string | undefined
  /** The file's committed text is longer than GIT_FILE_BOUNDS, which `diff` doesn't hold. */
  readonly originalTooLarge?: true
  readonly isBinary: boolean
}

export interface StatusEntry {
  /** Repo-relative path, verbatim (never C-quoted). For a rename/copy, the new path. */
  readonly path: string
  /** Porcelain v1 XY code, trimmed (e.g. "M", "??", "R"). */
  readonly status: string
  /** For a rename/copy (R/C), the path it came from. */
  readonly origPath?: string | undefined
}

export interface GitInfo {
  /**
   * The checked-out ref: the branch name, the tag name when `refType` is
   * "tag", or "HEAD" when `refType` is "detached".
   */
  readonly branch: string
  readonly refType: "branch" | "tag" | "detached"
  readonly remoteUrl?: string | undefined
  /** HEAD's commit: none on an unborn branch, where `branch` is the one HEAD names. */
  readonly commitSha?: string | undefined
}

/** A git author/committer identity (name + email). */
export interface GitIdentity {
  readonly name: string
  readonly email: string
}

export interface CommitOptions {
  readonly allowEmpty?: boolean
  /**
   * Fallback author identity, used ONLY when the repo can resolve no git
   * identity of its own (no user.name/user.email in any config scope). This is
   * what lets MR/PR creation succeed on a machine where the user never ran
   * `git config` — the commit is attributed to the authenticated GitLab/GitHub
   * user instead of failing with "author identity unknown". When the user HAS
   * configured an identity (local or global), theirs is respected and this is
   * ignored.
   */
  readonly author?: GitIdentity | undefined
}

export interface GitClientShape {
  /**
   * Clones `url` into `dest`, for a remote runbook. Fails with a GitError
   * when it runs past CLONE_DEADLINE_MS or `dest` holds more than
   * CLONE_MAX_BYTES or CLONE_MAX_FILES, or a path too long to measure under,
   * having stopped git; git's error text is the first and
   * last lines ERROR_TEXT_BOUNDS keeps.
   */
  readonly cloneSimple: (
    url: string,
    dest: string,
    options?: CloneOptions,
  ) => Effect.Effect<void, GitError | SpawnError>
  /**
   * The value git reads for `key` for the user (`git config --get`), in a
   * folder of Runbooks' own, so no checkout's config answers; undefined when
   * the key isn't set. Fails with a GitError when git fails, and with a
   * GitError Runbooks stopped (`stoppedByRunbooks`) past
   * COLLECTED_OUTPUT_BOUNDS or CONFIG_READ_TIMEOUT_MS.
   */
  readonly configValue: (key: string) => Effect.Effect<string | undefined, GitError | SpawnError>
  /**
   * The environment for a git that runs in no checkout, from `inherited`:
   * gitSpawnEnv, with what `options` adds.
   */
  readonly environment: (
    inherited: Readonly<Record<string, string | undefined>>,
    options?: GitEnvironmentOptions,
  ) => Effect.Effect<GitEnvironment>
  /**
   * The environment for a git that runs in `checkout`, from `inherited`:
   * gitSpawnEnvIn, its config and each populated gitlink's read first.
   * Fails as gitSpawnEnvIn does, since which commands they name is then
   * unknown.
   */
  readonly environmentIn: (
    checkout: string,
    inherited: Readonly<Record<string, string | undefined>>,
  ) => Effect.Effect<GitEnvironment, GitError | SpawnError>
  /**
   * git with `args`, run with `env`, for a caller that reads it as it runs
   * (GitClone's steps and queries). Closing the scope stops it.
   */
  readonly start: (
    args: ReadonlyArray<string>,
    env: GitEnvironment,
  ) => Effect.Effect<SpawnedProcess, SpawnError, Scope.Scope>
  /**
   * The names of the branches and tags `url`'s remote lists (`git
   * ls-remote --refs --heads --tags`), without `refs/heads/` or
   * `refs/tags/`, with `auth` sent as a clone sends it. Fails with a
   * GitError, git's stderr redacted, when git fails, and with a GitError
   * Runbooks stopped (`stoppedByRunbooks`) past REF_LIST_MAX_CHARS or
   * REF_LIST_DEADLINE_MS.
   */
  readonly listRemoteRefs: (
    url: string,
    auth?: RemoteAuth,
  ) => Effect.Effect<ReadonlyArray<string>, GitError | SpawnError>
  /**
   * Pushes `branch` to `remote`, with `options.auth`'s token sent to the
   * origin it was chosen for only (`PushAuth.url`).
   */
  readonly push: (
    repoPath: string,
    remote: string,
    branch: string,
    options?: PushOptions,
  ) => Effect.Effect<void, GitError | SpawnError>
  readonly deleteBranch: (
    repoPath: string,
    branch: string,
  ) => Effect.Effect<void, GitError | SpawnError>
  readonly getCurrentBranch: (repoPath: string) => Effect.Effect<string, GitError | SpawnError>
  /** Absolute path of the repository root containing `repoPath` (`git rev-parse --show-toplevel`). */
  readonly getRepoRoot: (repoPath: string) => Effect.Effect<string, GitError | SpawnError>
  readonly getRemoteUrl: (repoPath: string) => Effect.Effect<string, GitError | SpawnError>
  /**
   * Whether the repository has a local branch named `branch`
   * (`git rev-parse --verify --quiet refs/heads/<branch>`). Fails when the
   * repository can't be queried.
   */
  readonly hasLocalBranch: (
    repoPath: string,
    branch: string,
  ) => Effect.Effect<boolean, GitError | SpawnError>
  readonly getInfo: (repoPath: string) => Effect.Effect<GitInfo, GitError | SpawnError>
  /**
   * Changed tracked files, worktree vs HEAD (staged and unstaged alike), with
   * HEAD content for text files, or `originalTooLarge` for one longer than
   * GIT_FILE_BOUNDS. `paths`, each a path in the repository
   * taken literally, are the only files git diffs and reads HEAD content
   * for; omit them to diff the whole worktree in one pass. On an unborn
   * branch it falls back to worktree vs index. It writes nothing, the
   * index included: git would refresh the entry of a file whose time
   * changed and rewrite the index under its lock.
   */
  readonly diff: (
    repoPath: string,
    paths?: ReadonlyArray<string>,
  ) => Effect.Effect<DiffEntry[], GitError | SpawnError>
  /**
   * The line counts of `paths`, each a path in the repository taken
   * literally, as `diff` has them, without the committed text: one git that
   * counts, and reads no file's text into Runbooks. A path that git does
   * not list as changed has none. On an unborn branch it counts worktree vs
   * index, as `diff` does. It writes nothing, the index included.
   */
  readonly diffCounts: (
    repoPath: string,
    paths: ReadonlyArray<string>,
  ) => Effect.Effect<DiffCount[], GitError | SpawnError>
  /** Every changed and untracked file, as `git status --porcelain=v1`. It writes nothing, the index included (it takes no optional lock). */
  readonly status: (repoPath: string) => Effect.Effect<StatusEntry[], GitError | SpawnError>
  /**
   * Whether HEAD resolves to a commit. False only for an unborn HEAD (a fresh
   * `git init` or an empty clone); fails when the repo can't be queried.
   */
  readonly hasCommits: (repoPath: string) => Effect.Effect<boolean, GitError | SpawnError>
  /**
   * Whether HEAD has commits that `ref` (a full refname, `refs/…`) doesn't
   * (`git rev-list <ref>..HEAD`). Fails when either can't be resolved.
   */
  readonly hasCommitsNotIn: (
    repoPath: string,
    ref: string,
  ) => Effect.Effect<boolean, GitError | SpawnError>
  /**
   * How many commits HEAD has that `ref` (a full refname, `refs/…`) doesn't
   * (`git rev-list --count <ref>..HEAD`). Fails when either can't be resolved.
   */
  readonly countCommitsNotIn: (
    repoPath: string,
    ref: string,
  ) => Effect.Effect<number, GitError | SpawnError>
  /**
   * Whether HEAD has commits that no remote-tracking branch of `remote` has
   * (`git rev-list HEAD --not --remotes=<remote>`): commits that, as far as
   * the last fetch or push knows, were never pushed there. Fails when HEAD
   * can't be resolved.
   */
  readonly hasCommitsNotOnRemote: (
    repoPath: string,
    remote: string,
  ) => Effect.Effect<boolean, GitError | SpawnError>
  /**
   * Which of `paths` git ignores in the repository at `repoPath`. Fails
   * with a GitError, giving no part of an answer, when git runs past its
   * deadline or answers with more than it was asked.
   */
  readonly checkIgnored: (
    repoPath: string,
    paths: string[],
  ) => Effect.Effect<Set<string>, GitError | SpawnError>
  readonly createBranch: (
    repoPath: string,
    branch: string,
  ) => Effect.Effect<void, GitError | SpawnError>
  readonly stageAll: (
    repoPath: string,
    excludePaths?: string[],
  ) => Effect.Effect<void, GitError | SpawnError>
  readonly commit: (
    repoPath: string,
    message: string,
    options?: CommitOptions,
  ) => Effect.Effect<void, GitError | SpawnError>
}

export class GitClient extends Context.Service<GitClient, GitClientShape>()("GitClient") {}
