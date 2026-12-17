import { Context, type Effect, type Redacted } from "effect"
import type { GitHubApiError } from "../errors/index.ts"
import type { ForgeClientShape } from "./ForgeClient.ts"

export interface DeviceFlowStart {
  readonly deviceCode: string
  readonly userCode: string
  readonly verificationUri: string
  readonly interval: number
  readonly expiresIn: number
}

export type OAuthPollResult =
  | { readonly _tag: "Pending" }
  | { readonly _tag: "SlowDown"; readonly interval?: number }
  | { readonly _tag: "Granted"; readonly token: Redacted.Redacted<string> }
  | { readonly _tag: "Denied" }
  | { readonly _tag: "Expired" }

export interface GitHubOrg {
  readonly id: number
  readonly login: string
  readonly name?: string | undefined
}

export interface GitHubRepo {
  readonly id: number
  readonly ownerId: number
  readonly name: string
  readonly fullName: string
  readonly private: boolean
  readonly defaultBranch: string
}

export type GitHubTokenType =
  | "classic_pat"
  | "fine_grained_pat"
  | "oauth"
  | "github_app"
  | "unknown"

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
}

export class GitHubClient extends Context.Service<GitHubClient, GitHubClientShape>()(
  "GitHubClient",
) {}
