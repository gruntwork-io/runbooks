/**
 * `withInProcess`: the providers an entry point serves in process (GitAuth's
 * `git`), beside the ones it starts or fakes.
 */
import { describe, expect, it } from "bun:test"
import { Context, Effect, Layer, Option, Stream } from "effect"
import { CredentialError } from "@runbooks/blocks-core/contract"
import { type InProcessProvider, withInProcess } from "./inProcess.ts"
import {
  type CredentialProvider,
  CredentialProviders,
  type ProviderConfig,
  type ProviderInfo,
} from "./provider.ts"

const CONFIG: ProviderConfig = {
  stateDir: "/state/block",
  environment: new Map(),
  caBundleFile: Option.none(),
  proxy: Option.none(),
  settings: { region: "here" },
}

/** A provider that describes itself by `name`, so a test can tell which one opened. */
const named = (name: string): CredentialProvider => {
  const info: ProviderInfo = {
    methods: [],
    levels: [],
    sources: [],
    requirements: [],
    names: [name],
  }
  const none = Effect.fail(new CredentialError({ kind: "internal", message: "not in this test" }))
  return {
    describe: Effect.succeed(info),
    detect: () => Effect.succeed(Option.none()),
    signIn: () =>
      Stream.fail(new CredentialError({ kind: "internal", message: "not in this test" })),
    targets: () => none,
    select: () => none,
    env: none,
    signOut: Effect.void,
  }
}

/** The plugins an entry point starts: `aws` and `git`, any other name refused as the plugin layer refuses it. */
const REST = Layer.succeed(
  CredentialProviders,
  CredentialProviders.of({
    open: (provider) =>
      provider === "aws" || provider === "git"
        ? Effect.succeed(named(`rest:${provider}`))
        : Effect.fail(
            new CredentialError({ kind: "providerFailed", message: `no provider ${provider}` }),
          ),
  }),
)

/** A service an in-process provider reads, as GitAuth's reads its HTTP clients. */
class Greeting extends Context.Service<Greeting, { readonly word: string }>()("test/Greeting") {}

const describedBy = (provider: string, layer: Layer.Layer<CredentialProviders>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const providers = yield* CredentialProviders
        const opened = yield* providers.open(provider, CONFIG)
        return (yield* opened.describe).names
      }),
    ).pipe(Effect.provide(layer)),
  )

describe("withInProcess", () => {
  const inProcess: InProcessProvider = (config) =>
    Effect.succeed(named(`in-process:${config.stateDir}:${config.settings.region}`))

  it("opens a name in its table in process, before the providers it wraps, with the config the engine gave", async () => {
    const layer = withInProcess({ git: Effect.succeed(inProcess) }, REST)
    expect(await describedBy("git", layer)).toEqual(["in-process:/state/block:here"])
  })

  it("passes every other name to the providers it wraps", async () => {
    const layer = withInProcess({ git: Effect.succeed(inProcess) }, REST)
    expect(await describedBy("aws", layer)).toEqual(["rest:aws"])
  })

  it("fails a name neither serves as the wrapped providers fail it", async () => {
    const layer = withInProcess({ git: Effect.succeed(inProcess) }, REST)
    const failed = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const providers = yield* CredentialProviders
          return yield* Effect.flip(providers.open("azure", CONFIG))
        }),
      ).pipe(Effect.provide(layer)),
    )
    expect({ kind: failed.kind, message: failed.message }).toEqual({
      kind: "providerFailed",
      message: "no provider azure",
    })
  })

  it("builds each provider once, from the services it needs, and opens it anew for each block", async () => {
    let built = 0
    let opened = 0
    const greeting = Effect.gen(function* () {
      const { word } = yield* Greeting
      built++
      const make: InProcessProvider = () =>
        Effect.sync(() => {
          opened++
          return named(`${word} ${opened}`)
        })
      return make
    })
    const layer = withInProcess({ git: greeting }, REST).pipe(
      Layer.provide(Layer.succeed(Greeting, Greeting.of({ word: "hello" }))),
    )
    const names = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const providers = yield* CredentialProviders
          const first = yield* providers.open("git", CONFIG)
          const second = yield* providers.open("git", CONFIG)
          return [...(yield* first.describe).names, ...(yield* second.describe).names]
        }),
      ).pipe(Effect.provide(layer)),
    )
    expect(names).toEqual(["hello 1", "hello 2"])
    expect(built).toBe(1)
  })

  it("closes what an in-process provider holds with the scope it was opened in", async () => {
    const events: string[] = []
    const holding: InProcessProvider = () =>
      Effect.acquireRelease(
        Effect.sync(() => {
          events.push("opened")
          return named("holding")
        }),
        () => Effect.sync(() => events.push("released")),
      )
    const layer = withInProcess({ git: Effect.succeed(holding) }, REST)
    await Effect.runPromise(
      Effect.gen(function* () {
        const providers = yield* CredentialProviders
        yield* Effect.scoped(providers.open("git", CONFIG))
        events.push("after the scope")
      }).pipe(Effect.provide(layer)),
    )
    expect(events).toEqual(["opened", "released", "after the scope"])
  })
})
