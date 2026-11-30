/**
 * Providers served in process, beside the ones an entry point starts as
 * plugins or fakes. GitAuth's `git` provider is TypeScript in the app, not
 * a binary, so the entry points wrap their `CredentialProviders` with it.
 */
import { Effect, Layer, type Scope } from "effect"
import type { CredentialError } from "@runbooks/blocks-core/contract"
import { type CredentialProvider, CredentialProviders, type ProviderConfig } from "./provider.ts"

/**
 * Constructs one block's in-process provider from the config the engine
 * opens it with. What it holds is released when the scope closes, as a
 * plugin's process is.
 */
export type InProcessProvider = (
  config: ProviderConfig,
) => Effect.Effect<CredentialProvider, CredentialError, Scope.Scope>

/**
 * `rest`'s providers, with each name in `table` served in process instead.
 * Each entry builds its constructor once, when the layer is built, from the
 * services it needs; each block's `open` then constructs a provider of its
 * own. A name in `table` is served in process even if `rest` serves it too.
 * Any other name goes to `rest`, which fails a name it lacks with
 * `providerFailed`.
 */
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
