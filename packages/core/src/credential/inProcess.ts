import { Effect, Layer, type Scope } from "effect"
import type { CredentialError } from "@runbooks/blocks-core/contract"
import { type CredentialProvider, CredentialProviders, type ProviderConfig } from "./provider.ts"

export type InProcessProvider = (
  config: ProviderConfig,
) => Effect.Effect<CredentialProvider, CredentialError, Scope.Scope>

export interface InProcessForms<R> {
  readonly live: Effect.Effect<InProcessProvider, never, R>
  readonly faceValue: Effect.Effect<InProcessProvider>
}

export const withInProcess = <R2, E, R>(
  table: { readonly [name: string]: Effect.Effect<InProcessProvider, never, R2> },
  rest: Layer.Layer<CredentialProviders, E, R>,
): Layer.Layer<CredentialProviders, E, R | R2> =>
  Layer.effect(
    CredentialProviders,
    Effect.gen(function* () {
      const others = yield* CredentialProviders
      const own = new Map<string, InProcessProvider>()
      for (const [name, build] of Object.entries(table)) own.set(name, yield* build)
      return CredentialProviders.of({
        open: (provider, config) => {
          const construct = own.get(provider)
          return construct === undefined ? others.open(provider, config) : construct(config)
        },
      })
    }),
  ).pipe(Layer.provide(rest))
