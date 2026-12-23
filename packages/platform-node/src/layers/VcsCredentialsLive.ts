import { Context, Effect, Layer } from "effect"
import { VcsCredentials } from "@runbooks/core/services/VcsCredentials"
import type {
  ForgeApiError,
  ForgeClientShape,
  ForgeUser,
} from "@runbooks/core/services/ForgeClient"
import type { VcsTransportErrorKind } from "@runbooks/core/errors"
import type {
  DetectionResult,
  GitHubHostsInfo,
  MergedGitLabHosts,
  VcsCredentialsShape,
  VcsCliStatusInfo,
  VcsProvider,
} from "@runbooks/core/services/VcsCredentials"
import { Environment } from "@runbooks/core/services/Environment"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { ProcessSpawner } from "@runbooks/core/services/ProcessSpawner"
import { GitHubClient } from "@runbooks/core/services/GitHubClient"
import { GitClient } from "@runbooks/core/services/GitClient"
import { GitLabClient } from "@runbooks/core/services/GitLabClient"
import {
  detectEnvCredentials as detectGitHubEnvCredentials,
  detectCliCredentials as detectGitHubCliToken,
  detectHostsYmlCredentials,
  detectGhConfigHosts,
  cliScopes as detectGhCliScopes,
  GH_ENV_OVERRIDES,
} from "@runbooks/core/domain/github/auth"
import {
  detectEnvCredentials as detectGitLabEnvCredentials,
  detectConfigCredentials,
  detectConfigHosts,
  detectHostMeta,
  readGlabTokenForHost,
  mayAutoSendEnvToken,
  mayAutoSendGlabToken,
  GLAB_ENV_OVERRIDES,
} from "@runbooks/core/domain/gitlab/auth"
import type { GlabCliRead } from "@runbooks/core/domain/gitlab/auth"
import {
  probeGhStatus,
  probeGlabStatus,
  probeGitSslBackend,
} from "@runbooks/core/domain/vcs/cli-status"
import { buildCliEnv } from "@runbooks/core/domain/git/cli-token"
import { isSafeShellWord, shellWord } from "@runbooks/core/domain/exec/blockEnv"
import {
  DEFAULT_GITLAB_HOST,
  envTokenHost,
  isGitLabHost,
  tryNormalizeGitLabBaseUrl,
} from "@runbooks/core/domain/git/gitlab-host"
import {
  configuredGhHost,
  DEFAULT_GITHUB_HOST,
  isGitHubHost,
  tryNormalizeGitHubHost,
} from "@runbooks/core/domain/git/github-host"

const GH_KEYRING_HINT = "gh stores this token in the OS keyring; install gh or paste a token."
const GLAB_KEYRING_BLOCKED_HINT =
  "glab stores this token in the OS keyring but could not read it — unlock your keyring or paste a token."
const GLAB_KEYRING_ABSENT_HINT =
  "glab is configured to store tokens in the keyring; install glab or paste a token"
const ENV_DIVERGENCE_HINT =
  "GH_TOKEN is also set and differs; Runbooks used GITHUB_TOKEN — gh would use GH_TOKEN."
const glabOAuthStaleWarning = (host: string) =>
  `GitLab CLI token for ${host} has expired.${isSafeShellWord(host) ? ` To refresh it, run: glab auth login --hostname ${shellWord(host)}` : ""}`
const glabInvalidWarning = (host: string) => `glab token for ${host} is invalid or expired`

/** glab's OAuth token expires after 2 hours, so a cached read is kept for much less. */
const CLI_READ_TTL_MS = 5 * 60_000

interface CacheEntry<T> {
  readonly value: T
  readonly expiresAt: number
}

type Detection<O extends DetectionResult["outcome"]> = Extract<
  DetectionResult,
  { readonly outcome: O }
>

const absent = (hint?: string): DetectionResult =>
  hint === undefined
    ? ({ outcome: "absent" } satisfies Detection<"absent">)
    : ({ outcome: "absent", hint } satisfies Detection<"absent">)

type Found = Omit<Detection<"valid">, "outcome" | "user" | "scopes" | "expiresAt">

interface DirectValidation {
  readonly ok: boolean
  readonly user?: ForgeUser
  readonly scopes?: string[] | undefined
  readonly expiresAt?: string | undefined
  readonly status?: number
  readonly kind?: VcsTransportErrorKind | undefined
  readonly message?: string
}

const toDetection = (
  validation: DirectValidation,
  base: Found,
  invalidWarnings: string[],
): DetectionResult => {
  if (validation.ok) {
    return {
      outcome: "valid",
      ...base,
      user: validation.user,
      scopes: validation.scopes,
      expiresAt: validation.expiresAt,
    } satisfies Detection<"valid">
  }
  if (validation.kind) {
    return {
      outcome: "unreachable",
      ...base,
      errorKind: validation.kind,
      status: validation.status,
      error: validation.message,
    } satisfies Detection<"unreachable">
  }
  if (validation.status === 0) {
    return {
      outcome: "unreachable",
      ...base,
      errorKind: "tls",
      status: 0,
      error: validation.message,
    } satisfies Detection<"unreachable">
  }
  return {
    outcome: "invalid",
    ...base,
    status: validation.status,
    error: validation.message,
    warnings: invalidWarnings,
  } satisfies Detection<"invalid">
}

export const VcsCredentialsLive = Layer.effect(
  VcsCredentials,
  Effect.gen(function* () {
    const environment = yield* Environment
    const spawner = yield* ProcessSpawner
    const fs = yield* FileSystem
    const githubClient = yield* GitHubClient
    const gitlabClient = yield* GitLabClient
    const gitClient = yield* GitClient

    const domainContext = Context.empty().pipe(
      Context.add(Environment, environment),
      Context.add(ProcessSpawner, spawner),
      Context.add(FileSystem, fs),
    )
    const run = <A, E>(
      effect: Effect.Effect<A, E, Environment | ProcessSpawner | FileSystem>,
    ): Effect.Effect<A, E> => Effect.provide(effect, domainContext)

    const cliReadCache = new Map<string, CacheEntry<unknown>>()
    let cliStatusCache: CacheEntry<VcsCliStatusInfo> | undefined

    const cachedRead = <T>(
      key: string,
      compute: Effect.Effect<T>,
      cacheable: (value: T) => boolean,
    ) =>
      Effect.gen(function* () {
        const hit = cliReadCache.get(key)
        if (hit && hit.expiresAt > Date.now()) return hit.value as T
        const value = yield* compute
        if (cacheable(value)) {
          cliReadCache.set(key, { value, expiresAt: Date.now() + CLI_READ_TTL_MS })
        }
        return value
      })

    const flushOnAuthFailure = (key: string) => Effect.sync(() => cliReadCache.delete(key))

    const ghReadCached = (host: string) =>
      cachedRead(`gh:${host}`, run(detectGitHubCliToken(host)), (token) => token !== undefined)
    const glabReadCached = (host: string) =>
      cachedRead(
        `glab:${host}`,
        run(readGlabTokenForHost(host)),
        (read: GlabCliRead) => read.kind === "token",
      )

    const cliStatus = (): Effect.Effect<VcsCliStatusInfo> =>
      Effect.gen(function* () {
        if (cliStatusCache && cliStatusCache.expiresAt > Date.now()) return cliStatusCache.value
        const allEnv = yield* environment.getAll()
        const probes = {
          gh: run(probeGhStatus(buildCliEnv(allEnv, GH_ENV_OVERRIDES))),
          glab: run(probeGlabStatus(buildCliEnv(allEnv, GLAB_ENV_OVERRIDES))),
        }
        const status: VcsCliStatusInfo =
          process.platform === "win32"
            ? yield* Effect.all(
                {
                  ...probes,
                  git: probeGitSslBackend().pipe(
                    Effect.provideService(GitClient, gitClient),
                    Effect.map((sslBackend) => ({ sslBackend })),
                  ),
                },
                { concurrency: "unbounded" },
              )
            : yield* Effect.all(probes, { concurrency: "unbounded" })
        cliStatusCache = { value: status, expiresAt: Date.now() + CLI_READ_TTL_MS }
        return status
      })

    const validateWith = (
      client: ForgeClientShape<ForgeApiError>,
      token: string,
      host: string,
    ): Effect.Effect<DirectValidation> =>
      client.validateToken(token, host).pipe(
        Effect.map((v): DirectValidation => ({
          ok: true,
          user: v.user,
          scopes: v.scopes,
          expiresAt: v.expiresAt,
        })),
        Effect.catch((err) =>
          Effect.succeed<DirectValidation>({
            ok: false,
            status: err.status,
            kind: err.kind,
            message: err.message,
          }),
        ),
      )

    const validateGitHubDirect = (token: string, host: string) =>
      validateWith(githubClient, token, host)

    const validateGitLabDirect = (token: string, host: string) =>
      validateWith(gitlabClient, token, host)

    const detectGitHubEnv = (rawHost: string, prefix?: string): Effect.Effect<DetectionResult> =>
      Effect.gen(function* () {
        const host = tryNormalizeGitHubHost(rawHost)
        if (!host) return absent()
        const cred = yield* run(detectGitHubEnvCredentials(host, prefix))
        if (!cred) return absent()
        const validation = yield* validateGitHubDirect(cred.token, host)
        const base = {
          token: cred.token,
          source: "env" as const,
          envVar: cred.envVar,
          divergenceHint: cred.shadowedVar ? ENV_DIVERGENCE_HINT : undefined,
        }
        return toDetection(validation, base, [`${cred.envVar} is not valid for ${host}`])
      })

    const detectGitHubCli = (rawHost: string): Effect.Effect<DetectionResult> =>
      Effect.gen(function* () {
        const host = tryNormalizeGitHubHost(rawHost)
        if (!host) return absent()
        let token = yield* ghReadCached(host)
        let source: "cli" | "config" = "cli"
        if (!token) {
          const status = yield* cliStatus()
          if (!status.gh.installed) {
            const fallback = yield* run(detectHostsYmlCredentials(host))
            if (fallback.token) {
              token = fallback.token
              source = "config"
            } else if (fallback.entryExists) {
              return absent(GH_KEYRING_HINT)
            }
          }
          if (!token) return absent()
        }
        const validation = yield* validateGitHubDirect(token, host)
        if (!validation.ok) yield* flushOnAuthFailure(`gh:${host}`)
        let scopes = validation.scopes
        if (validation.ok && (!scopes || scopes.length === 0) && source === "cli") {
          scopes = (yield* run(detectGhCliScopes(host))) ?? scopes
        }
        return toDetection({ ...validation, scopes }, { token, source }, [
          host === DEFAULT_GITHUB_HOST
            ? "GitHub CLI token is invalid or expired"
            : `GitHub CLI token for ${host} is invalid or expired`,
        ])
      })

    const detectGitLabEnv = (instance: string, prefix?: string): Effect.Effect<DetectionResult> =>
      Effect.gen(function* () {
        const origin = tryNormalizeGitLabBaseUrl(instance)
        if (origin === undefined) return absent()
        const host = new URL(origin).host
        const cred = yield* run(detectGitLabEnvCredentials(prefix))
        if (!cred) return absent()
        const allEnv = yield* environment.getAll()
        if (!mayAutoSendEnvToken(origin, allEnv, prefix)) return absent()
        const validation = yield* validateGitLabDirect(cred.token, origin)
        const base = { token: cred.token, source: "env" as const, envVar: cred.envVar }
        return toDetection(validation, base, [`${cred.envVar} is not valid for ${host}`])
      })

    const detectGitLabCli = (instance: string): Effect.Effect<DetectionResult> =>
      Effect.gen(function* () {
        const origin = tryNormalizeGitLabBaseUrl(instance)
        if (origin === undefined) return absent()
        const host = new URL(origin).host
        if (!(yield* run(mayAutoSendGlabToken(origin, host)))) return absent()
        const read = yield* glabReadCached(host)
        let token: string | undefined
        let source: "cli" | "config" = "cli"
        switch (read.kind) {
          case "token":
            token = read.token
            break
          case "keyring-blocked":
            return absent(GLAB_KEYRING_BLOCKED_HINT)
          case "oauth-stale":
            return {
              outcome: "invalid",
              source: "cli",
              warnings: [glabOAuthStaleWarning(host)],
              error: glabOAuthStaleWarning(host),
            } satisfies Detection<"invalid">
          case "not-installed": {
            token = yield* run(detectConfigCredentials(host))
            source = "config"
            if (!token) {
              const meta = yield* run(detectHostMeta(host))
              if (meta?.useKeyring) return absent(GLAB_KEYRING_ABSENT_HINT)
              return absent()
            }
            break
          }
          case "absent":
            return absent()
        }
        const validation = yield* validateGitLabDirect(token, origin)
        if (!validation.ok) yield* flushOnAuthFailure(`glab:${host}`)
        if (validation.ok || validation.kind) {
          return toDetection(validation, { token, source }, [])
        }
        const meta = yield* run(detectHostMeta(host))
        const warning = meta?.isOAuth2 ? glabOAuthStaleWarning(host) : glabInvalidWarning(host)
        return toDetection(validation, { token, source }, [warning])
      })

    const validateDirect = (
      provider: VcsProvider,
      host: string,
      token: string,
    ): Effect.Effect<DetectionResult> =>
      Effect.gen(function* () {
        const validation =
          provider === "github"
            ? yield* validateGitHubDirect(token, host)
            : yield* validateGitLabDirect(token, host)
        return toDetection(validation, { token }, [])
      })

    const enumerateGitHubHosts = (): Effect.Effect<GitHubHostsInfo> =>
      Effect.gen(function* () {
        const configHosts = yield* run(detectGhConfigHosts())
        const raw = configuredGhHost(yield* environment.getAll())
        const envHost = raw !== undefined ? tryNormalizeGitHubHost(raw) : undefined
        return {
          configHosts,
          ...(envHost ? { envHost } : {}),
          defaultHost: envHost ?? DEFAULT_GITHUB_HOST,
        }
      })

    const isKnownGitHub = (host: string): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        if (isGitHubHost(host)) return true
        const { configHosts, envHost } = yield* enumerateGitHubHosts()
        return isGitHubHost(host, envHost ? [...configHosts, envHost] : configHosts)
      })

    const isKnownGitLab = (host: string): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const allEnv = yield* environment.getAll()
        const { hosts } = yield* run(detectConfigHosts())
        return (
          host === DEFAULT_GITLAB_HOST ||
          hosts.some((h) => h.toLowerCase() === host) ||
          envTokenHost(allEnv) === host ||
          isGitLabHost(host)
        )
      })

    const detectProvider = (rawHost: string): Effect.Effect<VcsProvider | undefined> =>
      Effect.gen(function* () {
        const host = rawHost.trim().toLowerCase()
        if (!host) return undefined
        if (yield* isKnownGitHub(host)) return "github" as const
        if (yield* isKnownGitLab(host)) return "gitlab" as const
        return undefined
      })

    const tokenForHost = (rawHost: string): Effect.Effect<string | undefined> =>
      Effect.gen(function* () {
        const host = rawHost.trim().toLowerCase()
        const provider = yield* detectProvider(host)
        if (provider === undefined) return undefined

        if (provider === "github") {
          const cred = yield* run(detectGitHubEnvCredentials(host))
          if (cred) return cred.token
          const cli = yield* ghReadCached(host)
          if (cli) return cli
          const status = yield* cliStatus()
          if (!status.gh.installed) {
            const fallback = yield* run(detectHostsYmlCredentials(host))
            if (fallback.token) return fallback.token
          }
          return undefined
        }

        const allEnv = yield* environment.getAll()
        if (mayAutoSendEnvToken(host, allEnv)) {
          const cred = yield* run(detectGitLabEnvCredentials())
          if (cred) return cred.token
        }
        const read = yield* glabReadCached(host)
        if (read.kind === "token") return read.token
        if (read.kind === "not-installed") {
          return yield* run(detectConfigCredentials(host))
        }
        return undefined
      })

    const shape: VcsCredentialsShape = {
      detectGitHubEnv,
      detectGitHubCli,
      detectGitLabEnv,
      detectGitLabCli,
      validateDirect,
      tokenForHost,
      enumerateGitLabHosts: (): Effect.Effect<MergedGitLabHosts> => run(detectConfigHosts()),
      enumerateGitHubHosts,
      detectProvider,
      cliStatus,
      invalidateCache: () =>
        Effect.sync(() => {
          cliReadCache.clear()
          cliStatusCache = undefined
        }),
    }

    return shape
  }),
)
