import { Effect, Semaphore } from "effect"
import { Environment } from "../../services/Environment.ts"
import { ProcessSpawner, collectOutput } from "../../services/ProcessSpawner.ts"
import { GITHUB_ENTERPRISE_TOKEN_ENV_VARS, GITHUB_TOKEN_ENV_VARS } from "../git/github-host.ts"
import { GITLAB_TOKEN_ENV_VARS } from "../git/gitlab-host.ts"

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

export const GH_ENV_OVERRIDES: CliEnvOverrides = {
  unset: [...GITHUB_TOKEN_ENV_VARS, ...GITHUB_ENTERPRISE_TOKEN_ENV_VARS, "GH_HOST"],
  set: { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" },
}

/** Every glab spawn runs with these, NO_PROMPT unset and never set: glab deprecates it, and warns on stdout ahead of what is parsed. */
export const GLAB_ENV_OVERRIDES: CliEnvOverrides = {
  unset: [...GITLAB_TOKEN_ENV_VARS, "GIT_DIR", "GIT_WORK_TREE", "NO_PROMPT"],
  set: {
    GLAB_CHECK_UPDATE: "false",
    GLAB_SEND_TELEMETRY: "false",
    GLAB_NO_PROMPT: "true",
    NO_COLOR: "1",
  },
}

const outputOf = (
  command: string,
  overrides: CliEnvOverrides,
  args: string[],
  timeoutMs: number,
  cwd?: string,
) =>
  Effect.gen(function* () {
    const spawner = yield* ProcessSpawner
    const environment = yield* Environment
    const childEnv = buildCliEnv(yield* environment.getAll(), overrides)
    const proc = yield* spawner.spawn(command, args, { cwd, env: childEnv })
    return yield* collectOutput(proc, timeoutMs)
  }).pipe(Effect.scoped)

export const runGh = (args: string[], timeoutMs: number) =>
  outputOf("gh", GH_ENV_OVERRIDES, args, timeoutMs)

const glabRuns = Semaphore.makeUnsafe(1)

declare const permitted: unique symbol

/** The right to run glab. One run at a time: before 1.115, glab rewrites config.yml, which holds every host's login, with no lock. */
export interface GlabPermit {
  readonly [permitted]: true
}

export const withGlab = <A, E, R>(
  use: (permit: GlabPermit) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => glabRuns.withPermits(1)(Effect.suspend(() => use({} as GlabPermit)))

export const runGlab = (_: GlabPermit, args: string[], timeoutMs: number) =>
  outputOf("glab", GLAB_ENV_OVERRIDES, args, timeoutMs, "/")
