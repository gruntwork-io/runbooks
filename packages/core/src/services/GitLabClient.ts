import { Context, Effect } from "effect"
import type { GitLabApiError } from "../errors/index.ts"
import type { ForgeClientShape } from "./ForgeClient.ts"

export type GitLabTokenType = "pat" | "oauth" | "unknown"

export interface GitLabNamespace {
  readonly id: number
  readonly kind: "group" | "user"
  readonly fullPath: string
}

export interface GitLabProject {
  readonly id: number
  readonly name: string
  readonly pathWithNamespace: string
  readonly httpUrlToRepo: string
  readonly defaultBranch?: string | undefined
  readonly visibility: string
}

export interface GitLabProjectList {
  readonly projects: GitLabProject[]
  readonly truncated: boolean
}

export interface GitLabClientShape extends ForgeClientShape<GitLabApiError> {
  readonly listNamespaces: (
    token: string,
    host?: string,
  ) => Effect.Effect<GitLabNamespace[], GitLabApiError>
  readonly listProjects: (
    token: string,
    namespace: Pick<GitLabNamespace, "id" | "kind">,
    search?: string,
    host?: string,
  ) => Effect.Effect<GitLabProjectList, GitLabApiError>
}

export class GitLabClient extends Context.Service<GitLabClient, GitLabClientShape>()(
  "GitLabClient",
) {}
