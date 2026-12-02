import { Context, Effect } from "effect"
import type { GitHubApiError } from "../errors/index.ts"

export interface GitHubUser {
  readonly login: string
  readonly name?: string | undefined
  readonly avatarUrl?: string | undefined
  readonly email?: string | undefined
}

export interface GitHubTokenValidation {
  readonly user: GitHubUser
  /** Scopes parsed from the X-OAuth-Scopes response header. Undefined for fine-grained PATs and GitHub App tokens. */
  readonly scopes?: string[] | undefined
  /**
   * When the token expires, as an ISO timestamp, from the
   * GitHub-Authentication-Token-Expiration response header. Undefined for a
   * token that doesn't expire.
   */
  readonly expiresAt?: string | undefined
}

export interface DeviceFlowStart {
  readonly deviceCode: string
  readonly userCode: string
  readonly verificationUri: string
  readonly interval: number
  /** Seconds until the device code expires (GitHub's default is 900). */
  readonly expiresIn: number
}

/**
 * What the device flow's token endpoint answered (RFC 8628 §3.5). GitHub
 * answers each of these with HTTP 200, so each is a value: only a poll that
 * got no answer, a non-200 answer, or a 200 with neither an error nor a token
 * fails, with GitHubApiError.
 */
export type OAuthPollResult =
  /** authorization_pending: the user hasn't approved yet. */
  | { readonly status: "pending" }
  /** slow_down: still pending, and poll less often, at least `interval` seconds apart if GitHub sent one. */
  | { readonly status: "slowDown"; readonly interval: number | undefined }
  /** The user approved. */
  | { readonly status: "complete"; readonly token: string }
  /** expired_token: the device code lapsed before the user approved it. */
  | { readonly status: "expired" }
  /** access_denied: the user declined. */
  | { readonly status: "denied" }
  /** Any other error code, such as incorrect_device_code or device_flow_disabled. */
  | { readonly status: "refused"; readonly code: string }

export interface GitHubOrg {
  /** GitHub numeric database ID — stable across renames. */
  readonly id: number
  readonly login: string
  readonly name?: string | undefined
}

export interface GitHubRepo {
  /** GitHub numeric database ID — stable across renames and transfers. */
  readonly id: number
  /** Numeric database ID of the owning user or organization. */
  readonly ownerId: number
  readonly name: string
  readonly fullName: string
  readonly private: boolean
  readonly defaultBranch: string
}

export interface GitHubRef {
  readonly ref: string
  readonly type: "branch" | "tag"
}

export interface CreatePRParams {
  readonly owner: string
  readonly repo: string
  readonly title: string
  readonly body?: string | undefined
  readonly baseBranch: string
  readonly headBranch: string
}

export interface FindOpenPRParams {
  readonly owner: string
  readonly repo: string
  readonly baseBranch: string
  readonly headBranch: string
}

export interface PullRequestResult {
  readonly url: string
  readonly number: number
  readonly branch: string
}

/** How GitHub merges a pull request's commits into its base branch. */
export type MergeMethod = "merge" | "squash" | "rebase"

/** What GitHub says about whether a pull request can merge, as its API names it. */
export interface PullRequestMergeFacts {
  readonly state: "open" | "closed"
  readonly merged: boolean
  readonly draft: boolean
  /** Null while GitHub is still working it out. */
  readonly mergeable: boolean | null
  /** Such as `clean`, `blocked`, `behind`, `dirty`, `unstable` or `unknown`. */
  readonly mergeableState: string
  readonly mergeCommitSha: string | null
  /** The commit at the head of the pull request's branch, which the facts are about. */
  readonly headSha: string
}

/** The merge methods a repository allows. */
export interface RepoMergeMethods {
  readonly merge: boolean
  readonly squash: boolean
  readonly rebase: boolean
}

export type GitHubTokenType =
  | "classic_pat"
  | "fine_grained_pat"
  | "oauth"
  | "github_app"
  | "unknown"

/**
 * Every method takes an optional trailing `host` — the GitHub host to target
 * (`github.com`, a GHES host, or a `<sub>.ghe.com` tenant; a bare host or a
 * URL). It defaults to github.com. A `host` that is given but unparseable
 * FAILS the call rather than falling back to github.com, so a token is never
 * sent to a host other than the one the caller named.
 */
export interface GitHubClientShape {
  readonly validateToken: (
    token: string,
    host?: string,
  ) => Effect.Effect<GitHubTokenValidation, GitHubApiError>
  readonly startOAuthDeviceFlow: (
    clientId: string,
    scopes: string[],
    host?: string,
  ) => Effect.Effect<DeviceFlowStart, GitHubApiError>
  readonly pollOAuthToken: (
    clientId: string,
    deviceCode: string,
    host?: string,
  ) => Effect.Effect<OAuthPollResult, GitHubApiError>
  readonly listOrgs: (token: string, host?: string) => Effect.Effect<GitHubOrg[], GitHubApiError>
  readonly listRepos: (
    token: string,
    owner: string,
    query?: string,
    host?: string,
  ) => Effect.Effect<GitHubRepo[], GitHubApiError>
  readonly getRepo: (
    token: string,
    owner: string,
    repo: string,
    host?: string,
  ) => Effect.Effect<GitHubRepo, GitHubApiError>
  readonly listRefs: (
    token: string,
    owner: string,
    repo: string,
    query?: string,
    host?: string,
  ) => Effect.Effect<GitHubRef[], GitHubApiError>
  readonly listLabels: (
    token: string,
    owner: string,
    repo: string,
    host?: string,
  ) => Effect.Effect<string[], GitHubApiError>
  readonly createPullRequest: (
    token: string,
    params: CreatePRParams,
    host?: string,
  ) => Effect.Effect<PullRequestResult, GitHubApiError>
  /**
   * The open PR from `headBranch` into `baseBranch` of owner/repo, or
   * undefined when there is none. A PR from a fork's branch of the same name
   * does not count: its head is in another repository.
   */
  readonly findOpenPullRequest: (
    token: string,
    params: FindOpenPRParams,
    host?: string,
  ) => Effect.Effect<PullRequestResult | undefined, GitHubApiError>
  readonly addLabels: (
    token: string,
    owner: string,
    repo: string,
    prNumber: number,
    labels: string[],
    host?: string,
  ) => Effect.Effect<void, GitHubApiError>
  /** Whether a pull request can merge, and whether it has. */
  readonly getPullRequestMergeFacts: (
    token: string,
    owner: string,
    repo: string,
    prNumber: number,
    host?: string,
  ) => Effect.Effect<PullRequestMergeFacts, GitHubApiError>
  /** The merge methods the repository allows. */
  readonly getRepoMergeMethods: (
    token: string,
    owner: string,
    repo: string,
    host?: string,
  ) => Effect.Effect<RepoMergeMethods, GitHubApiError>
  /**
   * Merges a pull request whose head is still `headSha`; GitHub refuses when
   * the branch has moved. Resolves to the merge commit's sha.
   */
  readonly mergePullRequest: (
    token: string,
    owner: string,
    repo: string,
    prNumber: number,
    method: MergeMethod,
    headSha: string,
    host?: string,
  ) => Effect.Effect<{ readonly sha: string }, GitHubApiError>
}

export class GitHubClient extends Context.Service<GitHubClient, GitHubClientShape>()(
  "GitHubClient",
) {}
