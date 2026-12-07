/**
 * What GitHub's and GitLab's clients have in common: the
 * calls both make, in one shape, and the types they answer with. A caller
 * that serves either forge holds the client its provider names as a
 * `ForgeClientShape<ForgeApiError>` and makes the same call: opening a merge
 * request is GitLab's `createPullRequest`. A
 * call only one forge has (GitHub's device flow, GitLab's namespaces) is on
 * that client's own shape.
 */
import type { Effect, Option } from "effect"
import type { GitHubApiError, GitLabApiError } from "../errors/index.ts"

/** Either client's failure. Both carry a status, a message and a kind. */
export type ForgeApiError = GitHubApiError | GitLabApiError

/** Who a token signs in as. */
export interface ForgeUser {
  readonly login: string
  readonly name?: string | undefined
  readonly avatarUrl?: string | undefined
  readonly email?: string | undefined
}

/** What checking a token at its host learned of it. */
export interface TokenValidation {
  readonly user: ForgeUser
  /**
   * The token's scopes, where the host says: GitHub's X-OAuth-Scopes
   * header, or GitLab's token details, read best-effort. Undefined when
   * they can't be told, as for a fine-grained GitHub token or a GitLab
   * project token.
   */
  readonly scopes?: string[] | undefined
  /**
   * When the token expires, as an ISO timestamp. Undefined for a token that
   * doesn't expire, or whose expiry the host doesn't say.
   */
  readonly expiresAt?: string | undefined
}

/** The names of a repository's labels, and whether the forge has more than were read. */
export interface ForgeLabels {
  readonly names: string[]
  readonly truncated: boolean
}

/** A branch or tag of a repository. */
export interface ForgeRef {
  readonly ref: string
  readonly type: "branch" | "tag"
}

/**
 * A pull request to open: on GitLab, a merge request, whose `owner` is the
 * project's namespace path (`group/subgroup`) and `repo` the project's name.
 */
export interface PullRequestParams {
  readonly owner: string
  readonly repo: string
  readonly title: string
  readonly body?: string | undefined
  /** The branch it merges into. */
  readonly baseBranch: string
  /** The branch it merges from. */
  readonly headBranch: string
  readonly labels?: ReadonlyArray<string> | undefined
}

/**
 * Which open pull request to look for, on GitLab which open merge request:
 * the one from `headBranch` of `owner`/`repo` into its `baseBranch`.
 */
export type OpenPullRequestQuery = Pick<
  PullRequestParams,
  "owner" | "repo" | "baseBranch" | "headBranch"
>

/** A pull request a forge opened: on GitLab, a merge request. */
export interface PullRequestResult {
  readonly url: string
  /** GitHub's pull request number, or GitLab's project-scoped iid (`!42`), never its global id. */
  readonly number: number
  readonly branch: string
  /**
   * Why the forge refused the labels asked for, when it opened the pull
   * request but did not label it: GitHub labels one with a request of its
   * own, after opening it. Undefined when it took them, or none were asked.
   */
  readonly labelsRefused?: string | undefined
}

/**
 * The calls both clients make, each failing with the client's own error
 * (GitHubApiError, GitLabApiError). Each takes an optional trailing `host`,
 * the forge's instance as a bare host or a URL, which each client parses
 * as its shape says. It defaults to github.com or gitlab.com; one given
 * that doesn't parse fails the call with status 400, never falling back,
 * so a token goes only to the host its caller named.
 */
export interface ForgeClientShape<E> {
  readonly validateToken: (token: string, host?: string) => Effect.Effect<TokenValidation, E>
  /**
   * The names of a repository's labels. On GitLab, `owner` is the
   * project's namespace path. A repository with more labels than the
   * pages the client reads hold (`FORGE_HTTP.maxPages` of 100) is not a
   * failure: the names of the pages it read, and `truncated`.
   */
  readonly listLabels: (
    token: string,
    owner: string,
    repo: string,
    host?: string,
  ) => Effect.Effect<ForgeLabels, E>
  /** A repository's branches, then its tags; with a `query`, those whose name holds it, in any case. */
  readonly listRefs: (
    token: string,
    owner: string,
    repo: string,
    query?: string,
    host?: string,
  ) => Effect.Effect<ForgeRef[], E>
  /**
   * Opens a pull request, on GitLab a merge request, with its labels.
   * GitLab sets them as it opens one. GitHub labels one with a second
   * request once it is open: a refusal of the labels leaves it open, and is
   * in the answer's `labelsRefused`.
   */
  readonly createPullRequest: (
    token: string,
    params: PullRequestParams,
    host?: string,
  ) => Effect.Effect<PullRequestResult, E>
  /**
   * The pull request, on GitLab the merge request, open from `headBranch`
   * of owner/repo into its `baseBranch`, or none. A request whose head is
   * a branch of the same name in another repository, such as a fork's, is
   * none, as is one closed, merged, or into another base. Its result has
   * no `labelsRefused`: nothing labels it.
   */
  readonly findOpenPullRequest: (
    token: string,
    query: OpenPullRequestQuery,
    host?: string,
  ) => Effect.Effect<Option.Option<PullRequestResult>, E>
}
