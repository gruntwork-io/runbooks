/**
 * Providers served in process, beside the ones an entry point starts as
 * plugins or fakes. GitAuth's `git` provider is TypeScript in the app, not
 * a binary: `@runbooks/blocks/inProcess` holds it, by its name, in both its
 * forms, and each entry point serves the form its run asks for over its
 * `CredentialProviders` (`withInProcess`).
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

/** An in-process provider's two forms, each built from the services it needs. */
export interface InProcessForms<R> {
  /** What the app and `runbooks mcp` sign in with: it checks what it finds with the host it signs in to. */
  readonly live: Effect.Effect<InProcessProvider, never, R>
  /**
   * What `runbooks test`, and a run from source with the fakes on
   * (`fakeCredentialsOn`), sign in with: it takes what it finds at face
   * value and sends it nowhere.
   */
  readonly faceValue: Effect.Effect<InProcessProvider>
}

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
