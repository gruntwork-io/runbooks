import { Effect, type Layer, Option, Schema } from "effect"
import type { CredentialBlock } from "@runbooks/blocks-core/contract"
import { CredentialProviders, type ProviderInfo } from "../credential/provider.ts"
import { makeTestLayer } from "./TestLayer.ts"

/** The method that signs in with typed secrets alone, or undefined. */
export const typedSecretMethod = ({ methods }: Pick<ProviderInfo, "methods">) =>
  methods.find(
    ({ fields, unavailable }) =>
      unavailable === undefined &&
      fields.some(({ secret }) => secret) &&
      fields.every(({ required, secret }) => secret || !required),
  )

/** Whether the block's provider, as `providers` serves it, has such a method. */
export const takesTypedSecret = (
  block: CredentialBlock<unknown>,
  providers: Layer.Layer<
    CredentialProviders,
    never,
    Layer.Success<ReturnType<typeof makeTestLayer>>
  >,
) => {
  const props = Schema.decodeUnknownSync(block.props as Schema.Codec<unknown>)({ title: "Sign in" })
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const provider = yield* (yield* CredentialProviders).open(block.provider, {
          stateDir: "/state",
          environment: new Map(),
          caBundleFile: Option.none(),
          proxy: Option.none(),
          settings: block.request(props).settings,
        })
        return typedSecretMethod(yield* provider.describe) !== undefined
      }),
    ).pipe(Effect.provide(providers), Effect.provide(makeTestLayer())),
  )
}
