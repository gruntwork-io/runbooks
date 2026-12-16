import { Context, Effect, type Scope } from "effect"
import type { GitError, SpawnError } from "../errors/index.ts"
import type { OutputBounds, SpawnedProcess } from "./ProcessSpawner.ts"

export interface CloneOptions {
  readonly ref?: string
  readonly repoPath?: string
  readonly token?: string
  readonly username?: string
  readonly force?: boolean
}

export const CLONE_DEADLINE_MS = 10 * 60_000

/** The same 10 minutes as CLONE_DEADLINE_MS. */
export const PUSH_DEADLINE_MS = 10 * 60_000

export const CLONE_MAX_BYTES = 2 * 1024 ** 3

export const CLONE_MAX_FILES = 100_000

export const REF_LIST_MAX_CHARS = 10_000_000

export const REF_LIST_DEADLINE_MS = 60_000

export const GIT_READ_DEADLINE_MS = 60_000

/** The same 10 minutes as the clone and push deadlines. */
export const GIT_WRITE_DEADLINE_MS = 10 * 60_000

export const GIT_ANSWER_BOUNDS: OutputBounds = { chars: 65_536, lines: 1_000 }

export const GIT_LISTING_BOUNDS: OutputBounds = { chars: 128 * 1024 ** 2, lines: 1_000_000 }

/** Twice LIMITS.maxRepositoryFileBytes, held for at most LIMITS.maxRepositoryChanges files. */
export const GIT_FILE_BOUNDS: OutputBounds = { chars: 1_048_576, lines: 1_048_576 }

export type RemoteAuth = Pick<CloneOptions, "token" | "username">

declare const builtByGitClient: unique symbol

export type GitEnvironment = Readonly<Record<string, string | undefined>> & {
  readonly [builtByGitClient]: true
}

export interface GitEnvironmentOptions {
  readonly sshCommandFrom?: string
  readonly auth?: { readonly url: string } & RemoteAuth
}

export interface PushAuth {
  readonly token: string
  readonly username?: string
  readonly url: string
}

export interface PushOptions {
  readonly auth?: PushAuth
  readonly setUpstream?: boolean
}

export interface DiffCount {
  readonly path: string
  readonly additions: number
  readonly deletions: number
  readonly isBinary: boolean
}

export interface DiffEntry extends DiffCount {
  readonly changeType: string
  readonly originalContent?: string | undefined
  readonly originalTooLarge?: true
  readonly isBinary: boolean
}

export interface StatusEntry {
  readonly path: string
  readonly status: string
  readonly origPath?: string | undefined
}

export interface GitInfo {
  readonly branch: string
  readonly refType: "branch" | "tag" | "detached"
  readonly remoteUrl?: string | undefined
  readonly commitSha?: string | undefined
}

export interface GitIdentity {
  readonly name: string
  readonly email: string
}

export interface CommitOptions {
  readonly allowEmpty?: boolean
  readonly author?: GitIdentity | undefined
}

export interface GitClientShape {
  readonly cloneSimple: (
    url: string,
    dest: string,
    options?: CloneOptions,
  ) => Effect.Effect<void, GitError | SpawnError>
  readonly configValue: (key: string) => Effect.Effect<string | undefined, GitError | SpawnError>
  readonly environment: (
    inherited: Readonly<Record<string, string | undefined>>,
    options?: GitEnvironmentOptions,
  ) => Effect.Effect<GitEnvironment>
  readonly environmentIn: (
    checkout: string,
    inherited: Readonly<Record<string, string | undefined>>,
  ) => Effect.Effect<GitEnvironment, GitError | SpawnError>
  readonly start: (
    args: ReadonlyArray<string>,
    env: GitEnvironment,
  ) => Effect.Effect<SpawnedProcess, GitError | SpawnError, Scope.Scope>
  readonly listRemoteRefs: (
    url: string,
    auth?: RemoteAuth,
  ) => Effect.Effect<ReadonlyArray<string>, GitError | SpawnError>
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
  readonly getRepoRoot: (repoPath: string) => Effect.Effect<string, GitError | SpawnError>
  readonly getRemoteUrl: (repoPath: string) => Effect.Effect<string, GitError | SpawnError>
  readonly hasLocalBranch: (
    repoPath: string,
    branch: string,
  ) => Effect.Effect<boolean, GitError | SpawnError>
  readonly getInfo: (repoPath: string) => Effect.Effect<GitInfo, GitError | SpawnError>
  readonly diff: (
    repoPath: string,
    paths?: ReadonlyArray<string>,
  ) => Effect.Effect<DiffEntry[], GitError | SpawnError>
  readonly diffCounts: (
    repoPath: string,
    paths: ReadonlyArray<string>,
  ) => Effect.Effect<DiffCount[], GitError | SpawnError>
  /** diff, diffCounts and status write nothing, the index included: diff and diffCounts turn off its refresh, status takes no optional lock. */
  readonly status: (repoPath: string) => Effect.Effect<StatusEntry[], GitError | SpawnError>
  readonly hasCommits: (repoPath: string) => Effect.Effect<boolean, GitError | SpawnError>
  readonly hasCommitsNotIn: (
    repoPath: string,
    ref: string,
  ) => Effect.Effect<boolean, GitError | SpawnError>
  readonly countCommitsNotIn: (
    repoPath: string,
    ref: string,
  ) => Effect.Effect<number, GitError | SpawnError>
  readonly hasCommitsNotOnRemote: (
    repoPath: string,
    remote: string,
  ) => Effect.Effect<boolean, GitError | SpawnError>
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
