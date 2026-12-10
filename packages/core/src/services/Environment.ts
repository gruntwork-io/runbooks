import { Context, Effect } from "effect"

export interface EnvironmentShape {
  readonly get: (key: string) => Effect.Effect<string | undefined>
  readonly getAll: () => Effect.Effect<Record<string, string>>
  readonly platform: NodeJS.Platform
}

export class Environment extends Context.Service<Environment, EnvironmentShape>()("Environment") {}
