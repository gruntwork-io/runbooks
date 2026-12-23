import { describe, expect, it } from "bun:test"
import {
  Deferred,
  Effect,
  Fiber,
  Option,
  Redacted,
  References,
  Schema,
  type Scope,
  Stream,
} from "effect"
import { BlockId, CredentialError } from "@runbooks/blocks-core/contract"
import type { AnyBlock } from "@runbooks/blocks-core/registry"
import { CredentialProviders, type Identity } from "../credential/provider.ts"
import { settle } from "../test-utils/settle.ts"
import {
  type ScriptedProvider,
  testCredentialProviders,
} from "../test-utils/TestCredentialProviders.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { type CredentialSlot, makeCredentials } from "./credentials.ts"
import { makeCredentialStore } from "./credentialStore.ts"
import { makeSuggestions } from "./suggestions.ts"

const ID = Schema.decodeSync(BlockId)("cloud")
const SIGN_IN = { _tag: "SignIn" as const, block: ID }
const MOST_LOOKS = 100

const ADA: Identity = {
  principal: "ada@example.com",
  kind: "user",
  method: "sso",
  targets: { account: { id: "111", name: "production" }, role: { id: "Admin", name: "Admin" } },
}

const ENV = {
  values: [
    {
      name: "CLOUD_TOKEN",
      value: Redacted.make("token"),
      sensitive: false,
      to: ["output" as const],
      file: false,
    },
  ],
  expiresAt: Option.none(),
}

const provider = (script: Partial<ScriptedProvider>): ScriptedProvider => ({
  info: {
    methods: [{ name: "sso", label: "SSO", fields: [] }],
    levels: [],
    sources: [],
    requirements: [],
    names: ["CLOUD_TOKEN"],
    choiceLists: ["region"],
  },
  env: Effect.succeed(ENV),
  choices: () => Effect.succeed([{ value: "region-1", label: "" }]),
  ...script,
})

/** A sign-in on its own, and asks of a list of it that count how often they look at its login. */
const withSignIn = <A, E>(
  script: Partial<ScriptedProvider>,
  props: Readonly<Record<string, string>>,
  use: (signIn: {
    readonly credentials: ReturnType<typeof makeCredentials>
    readonly start: Effect.Effect<void>
    readonly act: (
      action: Parameters<ReturnType<typeof makeCredentials>["act"]>[1],
    ) => Effect.Effect<unknown>
    readonly ask: Effect.Effect<
      { readonly looks: () => number; readonly reply: Effect.Effect<unknown, unknown> },
      never,
      Scope.Scope
    >
  }) => Effect.Effect<A, E, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const block: AnyBlock = TOY_REGISTRY.CloudLogin
    if (block.class !== "credential") throw new Error("CloudLogin is a credential block")
    const slot: CredentialSlot = { index: 0, id: ID, block, outputs: block.outputs({}) }
    const request = block.request(props)
    const scope = yield* Effect.scope
    const providers = yield* CredentialProviders
    const credentials = makeCredentials([slot], {
      update: (change) => Effect.sync(() => change(() => {})),
      sourceRun: () => ({ _tag: "Pending" }),
      sourceEnded: () => Effect.never,
      scope,
      stateFolder: "/state/s1",
      environmentNow: () => Effect.succeed(new Map()),
      secrets: [],
      store: makeCredentialStore([ID]),
      network: Effect.succeed({ caBundleFile: Option.none(), proxy: Option.none() }),
      rereadTrust: Effect.void,
      resuming: new Map(),
      roles: () => [],
      unlocked: (work) => work,
      usersOf: () => [],
      secretsRead: () => [],
      closing: () => false,
    })
    const suggestions = makeSuggestions(scope)
    return yield* use({
      credentials,
      start: Effect.suspend(() =>
        credentials.begin(
          credentials.enter(
            () => request,
            () => {},
          ),
          providers.open,
        ),
      ),
      act: (action) => Effect.orDie(credentials.act(0, action, providers.open, "person")),
      ask: Effect.gen(function* () {
        let looks = 0
        const asked = yield* Effect.forkScoped(
          suggestions(
            () => {
              if (++looks > MOST_LOOKS) throw new Error("the ask never waits")
              return credentials.login(0)
            },
            {
              block: ID,
              name: "region",
              list: { from: "choices" },
              lists: {},
              parent: () => undefined,
              value: "id",
              query: "",
              refresh: false,
            },
          ),
        )
        yield* settle
        return { looks: () => looks, reply: Fiber.join(asked) }
      }),
    })
  }).pipe(
    Effect.scoped,
    Effect.provide(testCredentialProviders({ cloud: () => provider(script) }, [])),
    Effect.runPromise,
  )

const gate = () => {
  const open = Deferred.makeUnsafe<void>()
  return { open: Deferred.succeed(open, undefined), wait: Deferred.await(open) }
}

const none = Effect.succeed(Option.none())
const signedIn = () => Stream.make({ _tag: "SignedIn" as const, identity: ADA })
const found = Effect.succeed(Option.some({ identity: ADA, source: "keys" }))
const ITEMS = { _tag: "Items" }

describe("an ask that waits for a sign-in looks at its login once, and again when something moved", () => {
  it("while a sign-in that waited for a block is checked again", () => {
    const { open, wait } = gate()
    let looking = false
    return withSignIn(
      { detect: () => (looking ? Effect.andThen(wait, none) : none) },
      { keysFrom: "keys" },
      ({ start, act, ask }) =>
        Effect.gen(function* () {
          yield* start
          yield* settle
          looking = true
          yield* Effect.forkScoped(act({ _tag: "CheckAgain" }))
          yield* settle
          const asked = yield* ask
          expect(asked.looks()).toBe(1)
          yield* open
          expect(yield* asked.reply).toEqual(SIGN_IN)
          expect(asked.looks()).toBe(2)
        }),
    )
  })

  it("while a login is looked for", () => {
    const { open, wait } = gate()
    return withSignIn({ detect: () => Effect.andThen(wait, none) }, {}, ({ start, ask }) =>
      Effect.gen(function* () {
        yield* start
        const asked = yield* ask
        expect(asked.looks()).toBe(1)
        yield* open
        expect(yield* asked.reply).toEqual(SIGN_IN)
        expect(asked.looks()).toBe(2)
      }),
    )
  })

  it("while a login that was confirmed is taken", () => {
    const { open, wait } = gate()
    return withSignIn(
      { detect: () => found, env: Effect.as(wait, ENV) },
      // Keys named by the block need a person to confirm them.
      { keys: "given" },
      ({ start, act, ask }) =>
        Effect.gen(function* () {
          yield* start
          yield* settle
          yield* act({ _tag: "Confirm" })
          const asked = yield* ask
          expect(asked.looks()).toBe(1)
          yield* open
          expect(yield* asked.reply).toMatchObject(ITEMS)
          // Its login, and once more when the list is there.
          expect(asked.looks()).toBe(3)
        }),
    )
  })

  it("while a lost login is found again for two callers", () => {
    const { open, wait } = gate()
    let lost = false
    let looking = false
    return withSignIn(
      {
        signIn: signedIn,
        env: Effect.suspend(() => {
          if (!lost) return Effect.succeed(ENV)
          lost = false
          return Effect.fail(new CredentialError({ kind: "notSignedIn", message: "gone" }))
        }),
        detect: () =>
          looking
            ? Effect.andThen(wait, Effect.succeed(Option.some({ identity: ADA, source: "sso" })))
            : none,
      },
      {},
      ({ credentials, start, act, ask }) =>
        Effect.gen(function* () {
          yield* start
          yield* settle
          yield* act({ _tag: "SignIn", method: "sso", fields: {} })
          yield* settle
          lost = true
          looking = true
          const read = credentials.handle(0).env
          const callers = [yield* Effect.forkScoped(read), yield* Effect.forkScoped(read)]
          yield* settle
          const asked = yield* ask
          expect(asked.looks()).toBe(1)
          yield* open
          for (const caller of callers) yield* Fiber.join(caller)
          expect(yield* asked.reply).toMatchObject(ITEMS)
          expect(asked.looks()).toBeLessThanOrEqual(4)
        }),
    )
  })

  it("while the sign-in starts over under it", () => {
    const first = gate()
    const second = gate()
    let detects = 0
    return withSignIn(
      { detect: () => Effect.andThen(++detects === 1 ? first.wait : second.wait, none) },
      {},
      ({ credentials, start, ask }) =>
        Effect.gen(function* () {
          yield* start
          const asked = yield* ask
          const retired = credentials.restart(0)
          yield* start
          yield* retired
          yield* settle
          expect(asked.looks()).toBe(2)
          yield* second.open
          expect(yield* asked.reply).toEqual(SIGN_IN)
          expect(asked.looks()).toBe(3)
        }),
    )
  })

  it("and ends with another, wherever the fibers give way to each other", async () => {
    for (let ops = 1; ops <= 60; ops++) {
      const { open, wait } = gate()
      await withSignIn({ detect: () => Effect.andThen(wait, none) }, {}, ({ start, ask }) =>
        Effect.gen(function* () {
          yield* start
          yield* Effect.forkScoped(Effect.andThen(Effect.yieldNow, open))
          const both = yield* Effect.all([ask, ask], { concurrency: "unbounded" })
          for (const asked of both) {
            expect(yield* asked.reply).toEqual(SIGN_IN)
            expect(asked.looks()).toBeLessThanOrEqual(3)
          }
        }).pipe(Effect.provideService(References.MaxOpsBeforeYield, ops)),
      )
    }
  })
})
