import { Context, Effect } from "effect"
import type { GitLabApiError } from "../errors/index.ts"

export interface GitLabUser {
  readonly login: string
  readonly name?: string | undefined
  readonly avatarUrl?: string | undefined
  readonly email?: string | undefined
}

export interface GitLabTokenValidation {
  readonly user: GitLabUser
  /**
   * GitLab's `GET /user` exposes no scope header, so scopes are introspected
   * separately (best-effort): `/oauth/token/info` for OAuth tokens and
   * `/personal_access_tokens/self` for personal access tokens. Undefined when
   * scopes can't be determined (e.g. a project/group token or an introspection
   * failure).
   */
  readonly scopes?: string[] | undefined
  /**
   * When the token expires, as an ISO timestamp, introspected with the
   * scopes. Undefined for a token that doesn't expire or whose expiry can't
   * be determined.
   */
  readonly expiresAt?: string | undefined
}

export type GitLabTokenType = "pat" | "oauth" | "unknown"

/**
 * Parameters for creating a merge request. Field names mirror GitHub's
 * CreatePRParams so the domain layer can build either from one shape:
 *   - `owner` is the project's namespace path (group, or group/subgroup).
 *   - `repo` is the project name. `owner/repo` is URL-encoded into the
 *     `:id` path segment (slashes become %2F).
 *   - `headBranch` -> GitLab `source_branch`, `baseBranch` -> `target_branch`.
 */
export interface CreateMRParams {
  readonly owner: string
  readonly repo: string
  readonly title: string
  readonly body?: string | undefined
  readonly baseBranch: string
  readonly headBranch: string
  readonly labels?: string[] | undefined
  /**
   * GitLab instance origin to target (e.g. `https://gitlab.example.com`).
   * Defaults to gitlab.com when omitted; one that is given but doesn't parse
   * fails the call rather than falling back to gitlab.com. Lets a self-hosted
   * instance receive the MR instead of gitlab.com.
   */
  readonly baseUrl?: string
}

/**
 * Result of a created merge request. `number` is the project-scoped **iid**
 * (the user-facing `!42`), NOT the global `id`. Shape matches GitHub's
 * PullRequestResult so the renderer's git:pr-result contract is reused.
 */
export interface MergeRequestResult {
  readonly url: string
  readonly number: number
  readonly branch: string
}

/** Which open merge request to look for; field names as in CreateMRParams. */
export interface FindOpenMRParams {
  readonly owner: string
  readonly repo: string
  readonly baseBranch: string
  readonly headBranch: string
  /** GitLab instance origin; see CreateMRParams.baseUrl. */
  readonly baseUrl?: string
}

/** A group the user belongs to, or the user's personal namespace. */
export interface GitLabNamespace {
  readonly id: number
  readonly kind: "group" | "user"
  /** Full path, such as `group/subgroup`, or the username for a personal namespace. */
  readonly fullPath: string
}

export interface GitLabProject {
  readonly id: number
  readonly name: string
  /** Full path, such as `group/subgroup/project`. */
  readonly pathWithNamespace: string
  /** HTTPS clone URL as the instance reports it, port included. */
  readonly httpUrlToRepo: string
  /** Absent when GitLab reports none. */
  readonly defaultBranch?: string | undefined
  readonly visibility: string
}

export interface GitLabProjectList {
  readonly projects: GitLabProject[]
  /** True when the namespace has more projects than were listed. */
  readonly truncated: boolean
}

export interface GitLabRef {
  readonly ref: string
  readonly type: "branch" | "tag"
}

export interface GitLabClientShape {
  /**
   * Validate a token against a GitLab instance. `baseUrl` is the instance
   * origin (e.g. `https://gitlab.example.com`); a bare host or a full URL is
   * accepted (the client normalizes it) and it defaults to gitlab.com when
   * omitted. One that is given but doesn't parse fails with status 400 — never
   * a fallback to gitlab.com, which would send another instance's token there.
   */
  readonly validateToken: (
    token: string,
    baseUrl?: string,
  ) => Effect.Effect<GitLabTokenValidation, GitLabApiError>
  readonly createMergeRequest: (
    token: string,
    params: CreateMRParams,
  ) => Effect.Effect<MergeRequestResult, GitLabApiError>
  /**
   * The open MR from `headBranch` into `baseBranch` of owner/repo, or
   * undefined when there is none. An MR from a fork's branch of the same name
   * does not count: its source project is another project.
   */
  readonly findOpenMergeRequest: (
    token: string,
    params: FindOpenMRParams,
  ) => Effect.Effect<MergeRequestResult | undefined, GitLabApiError>
  /** `baseUrl` is the instance origin (bare host or full URL); see validateToken. */
  readonly listLabels: (
    token: string,
    owner: string,
    repo: string,
    baseUrl?: string,
  ) => Effect.Effect<string[], GitLabApiError>
  /**
   * The token user's personal namespace, then every group they belong to
   * (nested subgroups included), sorted by path.
   */
  readonly listNamespaces: (
    token: string,
    baseUrl?: string,
  ) => Effect.Effect<GitLabNamespace[], GitLabApiError>
  /**
   * Projects in a namespace, including those in a group's subgroups.
   * `search` narrows the list on the server, for namespaces too large to list.
   */
  readonly listProjects: (
    token: string,
    namespace: Pick<GitLabNamespace, "id" | "kind">,
    search?: string,
    baseUrl?: string,
  ) => Effect.Effect<GitLabProjectList, GitLabApiError>
  /** Branches, then tags, of the project at `projectPath` (`group/subgroup/project`). */
  readonly listRefs: (
    token: string,
    projectPath: string,
    baseUrl?: string,
  ) => Effect.Effect<GitLabRef[], GitLabApiError>
}

export class GitLabClient extends Context.Service<GitLabClient, GitLabClientShape>()(
  "GitLabClient",
) {}
