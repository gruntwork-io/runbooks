/**
 * VcsCredentials — the single credential resolver.
 *
 * One service unifies what used to be two resolvers (the GitAuth IPC
 * detection flows in src/domain/{github,gitlab}/auth.ts and the weaker
 * remote-source getTokenForHost): per-source detection legs with direct
 * validation, the read-only host→token resolution, CLI diagnostics, and the
 * caches.
 *
 * Tri-state ORCHESTRATION (cold trust-refresh-and-retry on tls, session
 * writes) deliberately lives in the IPC handlers: the refresh needs the
 * Electron-side cold-read child, and this service must stay Bun-test-safe.
 */
import { Context, Effect } from "effect"
import type { VcsTransportErrorKind } from "../errors/index.ts"
import type { CliStatus } from "../domain/vcs/cli-status.ts"
import type { ForgeUser } from "./ForgeClient.ts"

export type VcsProvider = "github" | "gitlab"

/** A token a detection leg found, or a caller gave, and where from. `token` stays main-side. */
interface FoundToken {
  readonly token: string
  /** Where it was found. Absent for one the caller gave (`validateDirect`). */
  readonly source?: "env" | "cli" | "config"
  /** The env var the token came from (env source). */
  readonly envVar?: string
  /** both-set-and-differ visibility hint (env source). */
  readonly divergenceHint?: string | undefined
}

/** Tri-state detection result, by `outcome`, each with only its own fields. */
export type DetectionResult =
  | {
      /** Nothing to use was found. */
      readonly outcome: "absent"
      /** Manual-UI hint copy (the keyring contracts). */
      readonly hint?: string
    }
  | (FoundToken & {
      /** The forge took the token. */
      readonly outcome: "valid"
      readonly user: ForgeUser | undefined
      readonly scopes: string[] | undefined
      /** When it expires, as an ISO timestamp; undefined when it doesn't or isn't known. */
      readonly expiresAt: string | undefined
    })
  | (FoundToken & {
      /** The forge could not be reached to ask: no answer is no verdict on the token. */
      readonly outcome: "unreachable"
      readonly errorKind: VcsTransportErrorKind
      /** HTTP status of the failed validation: 0 for none. */
      readonly status: number | undefined
      /** Raw failure message (sanitized before crossing IPC). */
      readonly error: string | undefined
    })
  | (Omit<FoundToken, "token"> & {
      /** The forge refused the token, or the login is known stale without asking. */
      readonly outcome: "invalid"
      /** Absent for a stale glab OAuth login, refused before its token is read. */
      readonly token?: string
      /** HTTP status of a failed validation (renderer distinguishes 401/403). */
      readonly status?: number | undefined
      /** Raw failure message (sanitized before crossing IPC). */
      readonly error?: string | undefined
      /** What to tell the person about it. */
      readonly warnings: string[]
    })

export interface VcsCliStatusInfo {
  readonly gh: CliStatus
  readonly glab: CliStatus
  readonly git?: { readonly sslBackend?: string }
}

/** Raw union; provenance and hasCredential annotation happen in electron/main/ipc/gitlab.ts. */
export interface MergedGitLabHosts {
  readonly hosts: string[]
  readonly defaultHost: string
}

/**
 * The GitHub hosts known from the user's own configuration (no network):
 * `configHosts` from gh's hosts.yml, `envHost` from GH_HOST (strictly
 * parsed; absent when unset or unparseable), and `defaultHost` — GH_HOST
 * when set and parseable, else github.com (gh's own default).
 */
export interface GitHubHostsInfo {
  readonly configHosts: string[]
  readonly envHost?: string
  readonly defaultHost: string
}

export interface VcsCredentialsShape {
  // --- Per-source detection legs (validated direct-fetch). The GitAuth IPC
  //     handlers call them one at a time; the source chain itself (the
  //     author's detectCredentials order — `invalid` continues, `unreachable`
  //     stops) runs in the renderer (useGitAuth.ts) ---------------------------
  // The GitLab `instance` parameters take the instance origin
  // (tryNormalizeGitLabBaseUrl output — a manually-entered `http://` scheme must
  // survive through validation); the legs derive the bare host internally for
  // glab/config reads. A bare host normalizes to its https origin; an
  // instance that doesn't parse is `absent`, never gitlab.com.
  // The GitHub `host` parameters take a bare host (github.com, a GHES host,
  // or a `<sub>.ghe.com` tenant); an unparseable host is `absent`, never
  // github.com.
  readonly detectGitHubEnv: (host: string, prefix?: string) => Effect.Effect<DetectionResult>
  readonly detectGitHubCli: (host: string) => Effect.Effect<DetectionResult>
  // `prefix` (the `{env:{prefix}}` variant) reads only <PREFIX>GITLAB_TOKEN /
  // <PREFIX>GITLAB_ACCESS_TOKEN, host-bound by the prefixed host vars.
  readonly detectGitLabEnv: (instance: string, prefix?: string) => Effect.Effect<DetectionResult>
  readonly detectGitLabCli: (instance: string) => Effect.Effect<DetectionResult>

  /** Direct (one-transport) validation of an arbitrary token — the PAT path.
   *  Tri-state outcome; no source (the caller knows it's manual). */
  readonly validateDirect: (
    provider: VcsProvider,
    host: string,
    token: string,
  ) => Effect.Effect<DetectionResult>

  /**
   * unified host→token resolution (replaces remote-source
   * getTokenForHost). READ-ONLY: source reads with no network validation
   * (golang semantics — an absent result is silent fall-through and an empty
   * final result is NOT an error; the repo may be public). Session-env
   * precedence is composed by the caller (it lives Electron-side).
   */
  readonly tokenForHost: (host: string) => Effect.Effect<string | undefined>

  readonly enumerateGitLabHosts: () => Effect.Effect<MergedGitLabHosts>

  readonly enumerateGitHubHosts: () => Effect.Effect<GitHubHostsInfo>

  /**
   * Which provider a host belongs to, from names and the user's own config
   * only (no network): GitHub for github.com, `*.ghe.com`, a gh hosts.yml
   * host or GH_HOST; GitLab for gitlab.com, a glab config host, the GitLab
   * env-bound host, or a `gitlab`-labelled name. Undefined otherwise — an
   * arbitrary host is never assumed to be either (public repos still clone).
   */
  readonly detectProvider: (host: string) => Effect.Effect<VcsProvider | undefined>

  readonly cliStatus: () => Effect.Effect<VcsCliStatusInfo>

  /** Flush the per-(binary,host) CLI read cache + the cliStatus probe cache
   *  (invalidation: auth failures and renderer-initiated re-detection). */
  readonly invalidateCache: () => Effect.Effect<void>
}

export class VcsCredentials extends Context.Service<VcsCredentials, VcsCredentialsShape>()(
  "VcsCredentials",
) {}
