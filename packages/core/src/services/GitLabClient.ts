import { Context, Effect } from "effect"
import type { GitLabApiError } from "../errors/index.ts"
import type { ForgeClientShape, ForgeRef, PullRequestResult } from "./ForgeClient.ts"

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

/**
 * A method's `baseUrl` is the instance origin (e.g.
 * `https://gitlab.example.com`); a bare host or a full URL is accepted (the
 * client normalizes it) and it defaults to gitlab.com when omitted. One that
 * is given but doesn't parse fails with status 400 — never a fallback to
 * gitlab.com, which would send another instance's token there.
 */
export interface GitLabClientShape extends ForgeClientShape<GitLabApiError> {
  readonly createMergeRequest: (
    token: string,
    params: CreateMRParams,
  ) => Effect.Effect<PullRequestResult, GitLabApiError>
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
  ) => Effect.Effect<ForgeRef[], GitLabApiError>
}

export class GitLabClient extends Context.Service<GitLabClient, GitLabClientShape>()(
  "GitLabClient",
) {}
