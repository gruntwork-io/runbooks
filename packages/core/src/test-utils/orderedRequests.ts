/**
 * The engine behind the real RPC, for tests of the order a session takes requests in. A request sent
 * with `ask` is named in `took` at its first read of the settings, which is in the session's lock.
 */
import { Context, Effect, Layer, Option, Redacted, Schema, type Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { BlockId } from "@runbooks/blocks-core/contract"
import type { ProviderConfig } from "../credential/provider.ts"
import { Engine } from "../engine/engine.ts"
import { EngineHandlers } from "../engine/handlers.ts"
import { makeInProcessClient } from "../engine/inProcess.ts"
import type { EngineClient } from "../engine/protocol.ts"
import { SettingsStore } from "../engine/settings.ts"
import { heldRenders } from "./heldRenders.ts"
import { ownBlock, type Ran, recording, stepBlock } from "./probeBlocks.ts"
import {
  type ProviderCall,
  type ScriptedProvider,
  testCredentialProviders,
} from "./TestCredentialProviders.ts"
import { makeTestFileSystem } from "./TestFileSystem.ts"
import { makeTestGitClient } from "./TestLayer.ts"
import { testSessionStore } from "./TestSessionStore.ts"
import { testSettingsStore } from "./TestSettingsFile.ts"
import { TOY_REGISTRY } from "./toyRegistry.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const AskedAs = Context.Reference<string | undefined>("@runbooks/test/AskedAs", {
  defaultValue: () => undefined,
})

/** `busy` holds the lock over a turn at each read, so that requests sent together queue for it. */
const notingSettings = (took: string[], busy: boolean) =>
  Layer.effect(
    SettingsStore,
    Effect.map(SettingsStore, (real) => ({
      ...real,
      get: Effect.gen(function* () {
        const name = yield* AskedAs
        if (name !== undefined && !took.includes(name)) took.push(name)
        if (busy) yield* Effect.yieldNow
        return yield* real.get
      }),
    })),
  ).pipe(Layer.provide(testSettingsStore({ agentAccess: true })))

/** Sends a request at once, under a name no other request of the test has. */
export const ask = <A, E, R>(name: string, request: Effect.Effect<A, E, R>) =>
  Effect.forkChild(Effect.exit(Effect.provideService(request, AskedAs, name)), {
    startImmediately: true,
  })

export const settle = Effect.gen(function* () {
  for (let round = 0; round < 3; round++) {
    for (let turn = 0; turn < 40; turn++) yield* Effect.yieldNow
    yield* TestClock.adjust(5)
  }
  for (let turn = 0; turn < 40; turn++) yield* Effect.yieldNow
})

const signsIn = (): ScriptedProvider => ({
  info: {
    methods: [{ name: "sso", label: "SSO", fields: [] }],
    levels: [],
    sources: [],
    requirements: [],
    names: ["CLOUD_TOKEN"],
  },
  signIn: () =>
    Stream.make({
      _tag: "SignedIn" as const,
      identity: { principal: "me", kind: "user", method: "sso", targets: {} },
    }),
  env: Effect.succeed({
    values: [
      {
        name: "CLOUD_TOKEN",
        value: Redacted.make("token"),
        sensitive: true,
        to: ["output" as const],
        file: false,
      },
    ],
    expiresAt: Option.none(),
  }),
})

export const openAndTrust = Effect.fnUntraced(function* (client: EngineClient) {
  const opened = yield* client.OpenSession({ path: RUNBOOK })
  if (opened._tag !== "Opened") return yield* Effect.die(new Error(JSON.stringify(opened)))
  const { session, trust } = opened.session
  yield* client.TrustSession({ session, hash: trust.hash })
  yield* settle
  return (block: string) => ({ session, block: blockId(block) })
})

interface Ground {
  readonly person: EngineClient
  readonly agent: EngineClient
  readonly renders: ReturnType<typeof heldRenders>
  readonly took: ReadonlyArray<string>
  readonly calls: ReadonlyArray<ProviderCall>
  readonly ran: ReadonlyArray<Ran>
}

const engineFor = (
  page: string,
  settings: ReturnType<typeof notingSettings>,
  renders: ReturnType<typeof heldRenders>,
  script: (config: ProviderConfig) => ScriptedProvider,
  calls: ProviderCall[],
  noted: ReturnType<typeof recording>,
) =>
  EngineHandlers.pipe(
    Layer.provideMerge(
      Engine.layer({
        registry: { ...TOY_REGISTRY, Step: stepBlock(noted), Own: ownBlock(noted) },
        appVersion: "0.36.0",
        workingFolders: "/work",
        stateFolders: "/state",
        processEnvironment: {},
      }),
    ),
    Layer.provideMerge(settings),
    Layer.provideMerge(renders.layer),
    Layer.provideMerge(makeTestGitClient()),
    Layer.provide(testCredentialProviders({ cloud: script }, calls)),
    Layer.provide(testSessionStore()),
    Layer.provideMerge(makeTestFileSystem({ [RUNBOOK]: page })),
    Layer.provideMerge(TestClock.layer()),
  )

type Served = Layer.Success<ReturnType<typeof engineFor>> | Scope.Scope

export const withEngine = <A, E>(
  page: string,
  use: (ground: Ground) => Effect.Effect<A, E, Served>,
  {
    script = signsIn,
    busy = false,
  }: {
    readonly script?: (config: ProviderConfig) => ScriptedProvider
    readonly busy?: boolean
  } = {},
) => {
  const took: string[] = []
  const calls: ProviderCall[] = []
  const ran: Ran[] = []
  const renders = heldRenders()
  const noted = recording((each) => void ran.push(each))
  const engine = engineFor(page, notingSettings(took, busy), renders, script, calls, noted)
  return Effect.gen(function* () {
    const person = yield* makeInProcessClient("person")
    const agent = yield* makeInProcessClient("agent")
    return yield* use({ person, agent, renders, took, calls, ran })
  }).pipe(Effect.scoped, Effect.provide(engine), Effect.runPromise)
}
