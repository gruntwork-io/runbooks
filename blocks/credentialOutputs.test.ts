import { describe, expect, it } from "bun:test"
import { Effect, Layer, Option, Redacted, Schema, type Scope, Stream } from "effect"
import type { CredentialBlock } from "@runbooks/blocks-core/contract"
import { blocksOf } from "@runbooks/blocks-core/registry"
import {
  type FakeLogin,
  type FakeScript,
  fakeCredentialProviders,
  fakeName,
} from "@runbooks/core/credential/fake"
import { withInProcess } from "@runbooks/core/credential/inProcess"
import { isSecretName } from "@runbooks/core/domain/vcs/redact"
import {
  type CredentialProvider,
  CredentialProviders,
  type Identity,
} from "@runbooks/core/credential/provider"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { makeTestLayer } from "@runbooks/core/test-utils/TestLayer"
import { takesTypedSecret, typedSecretMethod } from "@runbooks/core/test-utils/typedSecret"
import * as fakes from "./fakes.ts"
import * as inProcess from "./inProcess.ts"
import * as registry from "./index.ts"

const credentialBlocks = Object.keys(registry).flatMap((tag) =>
  blocksOf(registry, tag).flatMap((block) => (block.class === "credential" ? [block] : [])),
)
const scripts: { readonly [provider: string]: FakeScript } = fakes
const forms: {
  readonly [provider: string]: (typeof inProcess)[keyof typeof inProcess]
} = inProcess

const providerLayer = withInProcess(
  Object.fromEntries(Object.entries(forms).map(([name, form]) => [name, form.live])),
  fakeCredentialProviders(fakes),
)

const fromVariablesOnly = new Set<string>()
for (const block of credentialBlocks)
  if (!Object.hasOwn(scripts, block.provider) && !(await takesTypedSecret(block, providerLayer)))
    fromVariablesOnly.add(block.name)

const STATE_DIR = "/state/s1/login"
const SIGNED_IN_USER = "fake-signed-in-user"
const TYPED_SECRET = "fake-typed-secret-0001"

const loginEnvironment = (script: FakeScript, login: FakeLogin) => ({
  ...Object.fromEntries(
    [
      ...fakeName(script, "token"),
      ...(script.tokenVariable === undefined ? [] : [script.tokenVariable]),
    ].map((name) => [name, login.token]),
  ),
  ...Object.fromEntries(
    Object.entries(login.values ?? {}).flatMap(([part, value]) =>
      fakeName(script, part).map((name) => [name, value]),
    ),
  ),
})

const propsOf = (block: CredentialBlock<unknown>) =>
  Schema.decodeUnknownSync(block.props as Schema.Codec<unknown>)({ title: "Sign in" })

const opened = (
  block: CredentialBlock<unknown>,
  environment: Readonly<Record<string, string>>,
): Effect.Effect<CredentialProvider, unknown, CredentialProviders | Scope.Scope> =>
  Effect.gen(function* () {
    const providers = yield* CredentialProviders
    return yield* providers.open(block.provider, {
      stateDir: STATE_DIR,
      environment: new Map(
        Object.entries(environment).map(([name, value]) => [name, Redacted.make(value)]),
      ),
      caBundleFile: Option.none(),
      proxy: Option.none(),
      settings: block.request(propsOf(block)).settings,
    })
  })

interface SignedIn {
  readonly identity: Identity
  readonly outputs: ReadonlyArray<string>
}

const outputsOf = (block: CredentialBlock<unknown>, provider: CredentialProvider) =>
  Effect.gen(function* () {
    const declared = new Set(Object.keys(block.outputs(propsOf(block))))
    const { values } = yield* provider.env
    return values.flatMap(({ name, value, to }) =>
      to.includes("output") && declared.has(name) ? [Redacted.value(value)] : [],
    )
  })

const served = <A>(effect: Effect.Effect<A, unknown, CredentialProviders | Scope.Scope>) =>
  Effect.runPromise(
    Effect.scoped(effect).pipe(
      Effect.provide(providerLayer),
      Effect.provide(
        makeTestLayer({
          github: {
            validateToken: () => Effect.succeed({ user: { login: SIGNED_IN_USER } }),
          },
          gitlab: {
            validateToken: () => Effect.succeed({ user: { login: SIGNED_IN_USER } }),
          },
        }),
      ),
      Effect.provide(
        Layer.succeed(FileSystem, testFileSystem({}, ["/state", "/state/s1", STATE_DIR])),
      ),
    ),
  )

const detectedLogin = (
  block: CredentialBlock<unknown>,
  environment: Readonly<Record<string, string>>,
) =>
  served(
    Effect.gen(function* () {
      const provider = yield* opened(block, environment)
      const found = yield* provider.detect([{ kind: "env", prefix: Option.none() }], {
        pins: {},
        requirements: [],
      })
      if (Option.isNone(found)) return undefined
      const signedIn: SignedIn = {
        identity: found.value.identity,
        outputs: yield* outputsOf(block, provider),
      }
      return signedIn
    }).pipe(Effect.orElseSucceed(() => undefined)),
  )

const typedLogin = (block: CredentialBlock<unknown>) =>
  served(
    Effect.gen(function* () {
      const provider = yield* opened(block, {})
      const method = typedSecretMethod(yield* provider.describe)
      if (method === undefined) return undefined
      const events = yield* Stream.runCollect(
        provider.signIn(
          method.name,
          Object.fromEntries(
            method.fields.flatMap(({ name, secret }) =>
              secret ? [[name, Redacted.make(TYPED_SECRET)] as const] : [],
            ),
          ),
          { pins: {}, requirements: [] },
        ),
      )
      const signed = [...events].flatMap((event) =>
        event._tag === "SignedIn" ? [event.identity] : [],
      )
      const identity = signed.at(-1)
      if (identity === undefined) return undefined
      const signedIn: SignedIn = { identity, outputs: yield* outputsOf(block, provider) }
      return signedIn
    }),
  )

const said = ({ identity, outputs }: SignedIn) => ({
  who: outputs.includes(identity.principal),
  where: Object.values(identity.targets).flatMap((target) =>
    target === null || outputs.includes(target.id) ? [] : [target.id],
  ),
})

describe("a credential block's outputs, against the identity its provider signs in", () => {
  it("has a credential block to hold to it, each served by a fake script or in process", () => {
    expect(credentialBlocks.length).toBeGreaterThan(0)
    for (const block of credentialBlocks)
      expect(
        Object.hasOwn(scripts, block.provider) || Object.hasOwn(forms, block.provider),
        block.name,
      ).toBe(true)
  })

  for (const block of credentialBlocks) {
    const script = Object.hasOwn(scripts, block.provider) ? scripts[block.provider] : undefined
    if (script !== undefined)
      it(`${block.name}: say who signed in, by the principal, and where, by each target's id, for each login its fake finds in the environment`, async () => {
        const found = []
        for (const login of script.logins) {
          const signedIn = await detectedLogin(block, loginEnvironment(script, login))
          if (signedIn === undefined) continue
          found.push(login.principal)
          expect(said(signedIn), login.principal).toEqual({ who: true, where: [] })
        }
        expect(found.length).toBeGreaterThan(0)
      })
    else if (fromVariablesOnly.has(block.name))
      it(`${block.name}: say who signed in, by the principal, and where, by each target's id, for a secret found in its variables`, async () => {
        const signedIn = await detectedLogin(
          block,
          Object.fromEntries(
            block.envNames.filter(isSecretName).map((name) => [name, TYPED_SECRET]),
          ),
        )
        expect(signedIn).toBeDefined()
        if (signedIn !== undefined) expect(said(signedIn)).toEqual({ who: true, where: [] })
      })
    else
      it(`${block.name}: say who signed in, by the principal, and where, by each target's id, for a secret typed in`, async () => {
        const signedIn = await typedLogin(block)
        expect(signedIn).toBeDefined()
        if (signedIn !== undefined) expect(said(signedIn)).toEqual({ who: true, where: [] })
      })
  }
})
