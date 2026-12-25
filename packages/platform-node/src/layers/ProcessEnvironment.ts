import { Effect, Layer } from "effect"
import { REPOSITORY_VARIABLES } from "@runbooks/core/domain/git/env"
import { Environment } from "@runbooks/core/services/Environment"
import type { EnvironmentShape } from "@runbooks/core/services/Environment"

function filterStringValues(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).flatMap(([key, value]) =>
      typeof value === "string" ? [[key, value] as const] : [],
    ),
  )
}

/** What a runbook's scripts and sign-ins get: a hook, or a `rebase -x` in a linked worktree, that starts Runbooks names its own repository in `env`, and a script's git would write to that one. */
export function scriptEnvironment(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  const copy = Object.fromEntries(
    Object.entries(filterStringValues(env)).filter(([name]) => !REPOSITORY_VARIABLES.has(name)),
  )
  // Windows looks for a program in the folder it starts in before PATH unless this is set; cmd obeys it too, so scripts don't get it.
  if (platform === "win32") env["NoDefaultCurrentDirectoryInExePath"] = "1"
  return copy
}

let handed: NodeJS.ProcessEnv | undefined

/** What Runbooks' own children get: `process.env`, unless the app keeps the user's own apart from it. */
export const childEnvironment = (): NodeJS.ProcessEnv => handed ?? process.env

export const handChildren = (env: NodeJS.ProcessEnv | undefined): void => {
  handed = env
}

const impl: EnvironmentShape = {
  get: (key: string) => Effect.sync(() => childEnvironment()[key]),

  getAll: () => Effect.sync(() => filterStringValues(childEnvironment())),

  platform: process.platform,
}

export const ProcessEnvironmentLive = Layer.succeed(Environment, impl)
