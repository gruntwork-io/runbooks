/**
 * VCS CLI diagnostics (the `vcs:cli-status` channel): which provider CLIs
 * are installed, their versions, and, on Windows, which TLS backend git is
 * configured with.
 *
 * Pure probe helpers; result caching lives with the caller
 * (VcsCredentialsLive).
 */
import { Effect } from "effect"
import { ProcessSpawner, collectOutput } from "../../services/ProcessSpawner.ts"

export interface CliStatus {
  readonly installed: boolean
  readonly version?: string | undefined
}

/** `gh version 2.40.1 (2023-12-13)` */
const GH_VERSION_PATTERN = /gh version (\d+\.\d+\.\d+)/
/** `glab 1.55.0` and older `glab version 1.22.0` — loose on purpose. */
const GLAB_VERSION_PATTERN = /glab (?:version )?(\d+\.\d+\.\d+)/

const PROBE_TIMEOUT_MS = 5_000

/** Run a command and collect combined output; undefined on spawn failure/timeout. */
const runForOutput = (
  command: string,
  args: string[],
  env?: Record<string, string | undefined>,
): Effect.Effect<{ exitCode: number; output: string } | undefined, never, ProcessSpawner> =>
  Effect.gen(function* () {
    const spawner = yield* ProcessSpawner
    const result = yield* Effect.result(
      Effect.gen(function* () {
        const proc = yield* spawner.spawn(command, args, env ? { env } : undefined)
        const { exitCode, stdout, stderr } = yield* collectOutput(proc, PROBE_TIMEOUT_MS)
        return { exitCode, output: [...stdout, ...stderr].join("\n") }
      }).pipe(Effect.scoped),
    )
    return result._tag === "Failure" ? undefined : result.success
  })

const probeCliStatus = (
  command: string,
  pattern: RegExp,
  env?: Record<string, string | undefined>,
): Effect.Effect<CliStatus, never, ProcessSpawner> =>
  Effect.gen(function* () {
    const result = yield* runForOutput(command, ["version"], env)
    if (!result || result.exitCode !== 0) {
      return { installed: false }
    }
    return { installed: true, version: pattern.exec(result.output)?.[1] }
  })

/**
 * `env` is the child env for the spawn — the caller passes the gh/glab
 * hygiene env (buildCliEnv with GH_/GLAB_ENV_OVERRIDES) so the version probe
 * follows the same no-prompt/no-update-check rules as every other CLI spawn.
 */
export const probeGhStatus = (env?: Record<string, string | undefined>) =>
  probeCliStatus("gh", GH_VERSION_PATTERN, env)
export const probeGlabStatus = (env?: Record<string, string | undefined>) =>
  probeCliStatus("glab", GLAB_VERSION_PATTERN, env)

/**
 * Sentinel sslBackend value for "git is present but the key is unset": git is
 * running on its compiled-in default, which is NOT schannel, so the
 * suggestion still applies. The renderer only ever tests `!== "schannel"`, but
 * the value crosses the vcs:cli-status channel — this const is its one owner.
 */
export const GIT_SSL_BACKEND_DEFAULT = "default"

/**
 * Read git's configured HTTPS backend (Windows): the Git-for-Windows
 * default is OpenSSL with its own CA bundle, which ignores the Windows
 * certificate store; only the opt-in `schannel` backend consults it. Cheap
 * read-only subprocess — we NEVER write git config without explicit consent.
 *
 * An UNSET key (`git config --get` exit 1 — portable/MSYS2 gits with no
 * configured backend) returns GIT_SSL_BACKEND_DEFAULT. Undefined means no
 * signal at all (git absent or the read itself failed).
 */
export const probeGitSslBackend = (): Effect.Effect<string | undefined, never, ProcessSpawner> =>
  Effect.gen(function* () {
    const result = yield* runForOutput("git", ["config", "--get", "http.sslBackend"])
    if (!result) return undefined
    if (result.exitCode === 1) return GIT_SSL_BACKEND_DEFAULT
    if (result.exitCode !== 0) return undefined
    const value = result.output.trim()
    return value.length > 0 ? value : GIT_SSL_BACKEND_DEFAULT
  })
