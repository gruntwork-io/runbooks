import { describe, expect, it } from "bun:test"
import { Effect, Layer, Option, Result, Stream } from "effect"
import { fakeCredentialProviders } from "@runbooks/core/credential/fake"
import {
  type Constraints,
  CredentialProviders,
  type ProviderConfig,
} from "@runbooks/core/credential/provider"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { AZURE_FAKE, FABRIKAM, MANAGEMENT } from "./fake.ts"

// The fake Azure provider asked to sign in directly, with the pins a block
// sends, to see which text it takes as a tenant or a subscription.

const STATE = "/state/s1/azure"

const config: ProviderConfig = {
  stateDir: STATE,
  environment: new Map(),
  caBundleFile: Option.none(),
  proxy: Option.none(),
  settings: {},
}

/**
 * What signing in with `method`, with no fields and `pins`, ends in: the
 * tenant and the subscription the login chose, or the kind of error that
 * refused it.
 */
const signInWith = (method: string, pins: Constraints["pins"]) => {
  const fs = testFileSystem({}, [])
  Effect.runSync(fs.mkdir(STATE, { recursive: true, mode: 0o700 }))
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const providers = yield* CredentialProviders
        const provider = yield* providers.open("azure", config)
        yield* provider.describe
        const events = yield* Effect.result(
          Stream.runCollect(provider.signIn(method, {}, { pins, requirements: [] })),
        )
        if (Result.isFailure(events)) return { refused: events.failure.kind }
        const [identity] = Array.from(events.success).flatMap((event) =>
          event._tag === "SignedIn" ? [event.identity] : [],
        )
        return {
          tenant: identity?.targets["tenant"]?.id,
          subscription: identity?.targets["subscription"]?.id,
        }
      }),
    ).pipe(
      Effect.provide(
        fakeCredentialProviders({ azure: AZURE_FAKE }).pipe(
          Layer.provide(Layer.succeed(FileSystem, fs)),
        ),
      ),
    ),
  )
}

describe("the fake Azure provider's pins", () => {
  // The plugin reads a tenant pin as an id or a domain, and only a subscription
  // pin as a name: a display name pins no tenant, and is refused as invalidParams.
  it("takes a tenant pinned by its id or its domain in any case, and a subscription by its name, but no tenant by its display name", async () => {
    expect(await signInWith("device_code", { tenant: FABRIKAM })).toEqual({
      tenant: FABRIKAM,
      subscription: undefined,
    })
    expect(await signInWith("device_code", { tenant: "FakeFabrikam.OnMicrosoft.com" })).toEqual({
      tenant: FABRIKAM,
      subscription: undefined,
    })
    expect(await signInWith("cli", { subscription: "fake management" })).toEqual({
      tenant: undefined,
      subscription: MANAGEMENT,
    })
    for (const name of ["Fake Fabrikam", "fake fabrikam"])
      expect(await signInWith("device_code", { tenant: name })).toEqual({
        refused: "invalidParams",
      })
  })
})
