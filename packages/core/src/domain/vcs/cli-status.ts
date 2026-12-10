import { Effect } from "effect"
import { GitClient } from "../../services/GitClient.ts"
import { ProcessSpawner, collectOutput } from "../../services/ProcessSpawner.ts"

export interface CliStatus {
  readonly installed: boolean
  readonly version?: string | undefined
}

const GH_VERSION_PATTERN = /gh version (\d+\.\d+\.\d+)/
const GLAB_VERSION_PATTERN = /glab (?:version )?(\d+\.\d+\.\d+)/

const PROBE_TIMEOUT_MS = 5_000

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

/** The caller passes the gh or glab hygiene env, as for every other CLI spawn. */
export const probeGhStatus = (env?: Record<string, string | undefined>) =>
  probeCliStatus("gh", GH_VERSION_PATTERN, env)
export const probeGlabStatus = (env?: Record<string, string | undefined>) =>
  probeCliStatus("glab", GLAB_VERSION_PATTERN, env)

export const GIT_SSL_BACKEND_DEFAULT = "default"

/** Git for Windows defaults to OpenSSL's own CA bundle; only `schannel` reads the Windows store. */
export const probeGitSslBackend = (): Effect.Effect<string | undefined, never, GitClient> =>
  Effect.gen(function* () {
    const value = (yield* (yield* GitClient).configValue("http.sslBackend"))?.trim() ?? ""
    return value.length > 0 ? value : GIT_SSL_BACKEND_DEFAULT
  }).pipe(
    Effect.timeout(PROBE_TIMEOUT_MS),
    Effect.orElseSucceed(() => undefined),
  )
