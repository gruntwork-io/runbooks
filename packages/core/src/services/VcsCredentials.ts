import { Context, Effect } from "effect"
import type { VcsTransportErrorKind } from "../errors/index.ts"
import type { CliStatus } from "../domain/vcs/cli-status.ts"
import type { ForgeUser } from "./ForgeClient.ts"

export type VcsProvider = "github" | "gitlab"

/** A found token stays in the main process and never crosses IPC. */
interface FoundToken {
  readonly token: string
  readonly source?: "env" | "cli" | "config"
  readonly envVar?: string
  readonly divergenceHint?: string | undefined
}

export type DetectionResult =
  | {
      readonly outcome: "absent"
      readonly hint?: string
    }
  | (FoundToken & {
      readonly outcome: "valid"
      readonly user: ForgeUser | undefined
      readonly scopes: string[] | undefined
      readonly expiresAt: string | undefined
    })
  | (FoundToken & {
      readonly outcome: "unreachable"
      readonly errorKind: VcsTransportErrorKind
      readonly status: number | undefined
      readonly error: string | undefined
    })
  | (Omit<FoundToken, "token"> & {
      readonly outcome: "invalid"
      readonly token?: string
      readonly status?: number | undefined
      readonly error?: string | undefined
      readonly warnings: string[]
    })

export interface VcsCliStatusInfo {
  readonly gh: CliStatus
  readonly glab: CliStatus
  readonly git?: { readonly sslBackend?: string }
}

export interface MergedGitLabHosts {
  readonly hosts: string[]
  readonly defaultHost: string
}

export interface GitHubHostsInfo {
  readonly configHosts: string[]
  readonly envHost?: string
  readonly defaultHost: string
}

export interface VcsCredentialsShape {
  readonly detectGitHubEnv: (host: string, prefix?: string) => Effect.Effect<DetectionResult>
  readonly detectGitHubCli: (host: string) => Effect.Effect<DetectionResult>
  readonly detectGitLabEnv: (instance: string, prefix?: string) => Effect.Effect<DetectionResult>
  readonly detectGitLabCli: (instance: string) => Effect.Effect<DetectionResult>

  readonly validateDirect: (
    provider: VcsProvider,
    host: string,
    token: string,
  ) => Effect.Effect<DetectionResult>

  readonly tokenForHost: (host: string) => Effect.Effect<string | undefined>

  readonly enumerateGitLabHosts: () => Effect.Effect<MergedGitLabHosts>

  readonly enumerateGitHubHosts: () => Effect.Effect<GitHubHostsInfo>

  readonly detectProvider: (host: string) => Effect.Effect<VcsProvider | undefined>

  readonly cliStatus: () => Effect.Effect<VcsCliStatusInfo>

  readonly invalidateCache: () => Effect.Effect<void>
}

export class VcsCredentials extends Context.Service<VcsCredentials, VcsCredentialsShape>()(
  "VcsCredentials",
) {}
