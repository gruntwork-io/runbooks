import { Context, type Effect, type Redacted } from "effect"
import type { GitHubApiError } from "../errors/index.ts"
import type { ForgeClientShape, ForgeRef, PullRequestResult } from "./ForgeClient.ts"

export interface DeviceFlowStart {
  readonly deviceCode: string
  readonly userCode: string
  readonly verificationUri: string
  readonly interval: number
  /** Seconds until the device code expires (GitHub's default is 900). */
  readonly expiresIn: number
}

/**
 * What one poll of the device flow answered (RFC 8628 §3.5). A closed set:
 * the person's refusal and an expired device code are answers, not
 * failures. Any other error code fails the call.
 */
export type OAuthPollResult =
  /** authorization_pending: the person has not answered yet. */
  | { readonly _tag: "Pending" }
  /** slow_down: poll less often, every `interval` seconds when GitHub sent one. */
  | { readonly _tag: "SlowDown"; readonly interval?: number }
  | { readonly _tag: "Granted"; readonly token: Redacted.Redacted<string> }
  /** access_denied: the person declined. */
  | { readonly _tag: "Denied" }
  /** expired_token: the device code ran out before the person answered. */
  | { readonly _tag: "Expired" }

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

export interface CreatePRParams {
  readonly owner: string
  readonly repo: string
  readonly title: string
  readonly body?: string | undefined
  readonly baseBranch: string
  readonly headBranch: string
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
export interface GitHubClientShape extends ForgeClientShape<GitHubApiError> {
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
  ) => Effect.Effect<ForgeRef[], GitHubApiError>
  readonly createPullRequest: (
    token: string,
    params: CreatePRParams,
    host?: string,
  ) => Effect.Effect<PullRequestResult, GitHubApiError>
  readonly addLabels: (
    token: string,
    owner: string,
    repo: string,
    prNumber: number,
    labels: string[],
    host?: string,
  ) => Effect.Effect<void, GitHubApiError>
}

export class GitHubClient extends Context.Service<GitHubClient, GitHubClientShape>()(
  "GitHubClient",
) {}
