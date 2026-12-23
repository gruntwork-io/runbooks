import { Effect, Layer } from "effect"
import { Environment } from "@runbooks/core/services/Environment"
import type { EnvironmentShape } from "@runbooks/core/services/Environment"

function filterStringValues(env: NodeJS.ProcessEnv): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") {
      result[key] = value
    }
  }
  return result
}

export function scriptEnvironment(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  const copy = filterStringValues(env)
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
