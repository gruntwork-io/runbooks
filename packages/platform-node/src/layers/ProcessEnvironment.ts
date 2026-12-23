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

const impl: EnvironmentShape = {
  get: (key: string) => Effect.sync(() => process.env[key]),

  getAll: () => Effect.sync(() => filterStringValues(process.env)),

  platform: process.platform,
}

export const ProcessEnvironmentLive = Layer.succeed(Environment, impl)
