import { Effect } from "effect"
import { GitClient } from "../../services/GitClient.ts"
import type { CollectedOutput } from "../../services/ProcessSpawner.ts"
import { runGh, runGlab, withGlab } from "./forgeCli.ts"

export interface CliStatus {
  readonly installed: boolean
  readonly version?: string | undefined
}

const GH_VERSION_PATTERN = /gh version (\d+\.\d+\.\d+)/
const GLAB_VERSION_PATTERN = /glab (?:version )?(\d+\.\d+\.\d+)/

const PROBE_TIMEOUT_MS = 5_000

const probed = <E, R>(
  version: Effect.Effect<CollectedOutput, E, R>,
  pattern: RegExp,
): Effect.Effect<CliStatus, never, R> =>
  version.pipe(
    Effect.map(({ exitCode, stdout, stderr }) => {
      const printed = [...stdout, ...stderr].join("\n")
      return exitCode === 0
        ? { installed: true, version: pattern.exec(printed)?.[1] }
        : { installed: false }
    }),
    Effect.orElseSucceed(() => ({ installed: false })),
  )

export const probeGhStatus = () => probed(runGh(["version"], PROBE_TIMEOUT_MS), GH_VERSION_PATTERN)
export const probeGlabStatus = () =>
  probed(
    withGlab((glab) => runGlab(glab, ["version"], PROBE_TIMEOUT_MS)),
    GLAB_VERSION_PATTERN,
  )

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
