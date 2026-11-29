/**
 * Shared helper for reading an access token from a git provider CLI
 * (`gh auth token`, `glab config get token`). Spawns the command, takes the
 * first stdout line with a timeout, and returns undefined on any failure.
 */
import { Effect } from "effect"
import { ProcessSpawner, collectOutput } from "../../services/ProcessSpawner.ts"
import { Environment } from "../../services/Environment.ts"

/**
 * Child-environment shaping for CLI spawns:
 * `unset` strips ambient token vars so the CLI reports its own stored
 * credential (a distinct source, not an echo of the env source — and an env
 * token is never leaked to the wrong host); `set` adds the prompt/update/
 * telemetry kill switches so a spawn can never hang or phone home.
 */
export interface CliEnvOverrides {
  readonly unset: readonly string[]
  readonly set: Readonly<Record<string, string>>
}

/** Build the child env from the ambient environment plus overrides. */
export const buildCliEnv = (
  base: Record<string, string | undefined>,
  overrides: CliEnvOverrides,
): Record<string, string | undefined> => {
  const env: Record<string, string | undefined> = { ...base }
  for (const name of overrides.unset) {
    delete env[name]
  }
  return { ...env, ...overrides.set }
}

/**
 * Detect an access token by running a provider CLI's token command
 * (e.g. `gh auth token --hostname github.com`). Runs with the given timeout
 * and returns undefined if the CLI is not installed, not authenticated, or the
 * command fails/times out. When `envOverrides` is given, the child env is the
 * ambient environment with the listed vars stripped and the hygiene vars set.
 */
export const detectCliToken = (
  command: string,
  args: string[],
  timeoutMs: number,
  envOverrides?: CliEnvOverrides,
) =>
  Effect.gen(function* () {
    const spawner = yield* ProcessSpawner
    const environment = yield* Environment

    const result = yield* Effect.result(
      Effect.gen(function* () {
        const childEnv = envOverrides
          ? buildCliEnv(yield* environment.getAll(), envOverrides)
          : undefined
        const proc = yield* spawner.spawn(command, args, childEnv ? { env: childEnv } : undefined)
        const { exitCode, lines } = yield* collectOutput(proc, timeoutMs)

        const firstStdout = lines.find((line) => line.source === "stdout")
        if (exitCode !== 0 || !firstStdout) {
          return undefined
        }

        const token = firstStdout.line.trim()
        return token.length > 0 ? token : undefined
      }).pipe(Effect.scoped),
    )

    // If the command failed for any reason, return undefined
    if (result._tag === "Failure") {
      return undefined
    }

    return result.success
  })
