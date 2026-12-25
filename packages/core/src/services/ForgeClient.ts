import type { Effect, Option } from "effect"
import type { GitHubApiError, GitLabApiError, OpenRequestExists } from "../errors/index.ts"

export type ForgeApiError = GitHubApiError | GitLabApiError

export interface ForgeUser {
  readonly login: string
  readonly name?: string | undefined
  readonly avatarUrl?: string | undefined
  readonly email?: string | undefined
}

export interface TokenValidation {
  readonly user: ForgeUser
  readonly scopes?: string[] | undefined
  readonly expiresAt?: string | undefined
}

export interface ForgeLabels {
  readonly names: string[]
  readonly truncated: boolean
}

export interface ForgeRef {
  readonly ref: string
  readonly type: "branch" | "tag"
}

export interface PullRequestParams {
  readonly owner: string
  readonly repo: string
  readonly title: string
  readonly body?: string | undefined
  readonly baseBranch: string
  readonly headBranch: string
  readonly labels?: ReadonlyArray<string> | undefined
}

export type OpenPullRequestQuery = Pick<
  PullRequestParams,
  "owner" | "repo" | "baseBranch" | "headBranch"
>

export type PullRequestState = "open" | "merged" | "closed"

export type PullRequestRef = Pick<PullRequestParams, "owner" | "repo"> & {
  readonly number: number
}

export interface PullRequestResult {
  readonly url: string
  readonly number: number
  readonly branch: string
  readonly labelsRefused?: string | undefined
}

export interface ForgeClientShape<E> {
  readonly validateToken: (token: string, host?: string) => Effect.Effect<TokenValidation, E>
  readonly listLabels: (
    token: string,
    owner: string,
    repo: string,
    host?: string,
  ) => Effect.Effect<ForgeLabels, E>
  readonly listRefs: (
    token: string,
    owner: string,
    repo: string,
    query?: string,
    host?: string,
  ) => Effect.Effect<ForgeRef[], E>
  readonly createPullRequest: (
    token: string,
    params: PullRequestParams,
    host?: string,
  ) => Effect.Effect<PullRequestResult, E | OpenRequestExists>
  readonly findOpenPullRequest: (
    token: string,
    query: OpenPullRequestQuery,
    host?: string,
  ) => Effect.Effect<Option.Option<PullRequestResult>, E>
  readonly pullRequestState: (
    token: string,
    request: PullRequestRef,
    host?: string,
  ) => Effect.Effect<PullRequestState, E>
}
