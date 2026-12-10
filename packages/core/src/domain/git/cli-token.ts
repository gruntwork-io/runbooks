import { Effect } from "effect"
import { ProcessSpawner, collectOutput } from "../../services/ProcessSpawner.ts"
import { Environment } from "../../services/Environment.ts"

export interface CliEnvOverrides {
  readonly unset: readonly string[]
  readonly set: Readonly<Record<string, string>>
}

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
        const { exitCode, stdout } = yield* collectOutput(proc, timeoutMs)

        const firstStdout = stdout[0]
        if (exitCode !== 0 || firstStdout === undefined) {
          return undefined
        }

        const token = firstStdout.trim()
        return token.length > 0 ? token : undefined
      }).pipe(Effect.scoped),
    )

    if (result._tag === "Failure") {
      return undefined
    }

    return result.success
  })
