import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Layer, Option, Redacted, Schema, type Scope } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { blocksOf } from "@runbooks/blocks-core/registry"
import type { Constraints, Identity } from "@runbooks/core/credential/provider"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { countSteps, type EngineServed } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { once, openTrusted, type TrustedSession } from "@runbooks/core/test-utils/credentialSession"
import {
  type ScriptedProvider,
  testCredentialProviders,
} from "@runbooks/core/test-utils/TestCredentialProviders"
import { eventually } from "@runbooks/core/test-utils/eventually"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import {
  makeTestBoilerplate,
  makeTestGitClient,
  makeTestGitHubClient,
  makeTestGitLabClient,
} from "@runbooks/core/test-utils/TestLayer"
import { memorySessionDatabase } from "@runbooks/core/test-utils/TestSessionDatabase"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { asCredential } from "@runbooks/core/test-utils/views"
import * as registry from "./index.ts"

const RUNBOOK = "/rb/runbook.mdx"
const LOGIN = Schema.decodeSync(BlockId)("login")
const DEPLOY = Schema.decodeSync(BlockId)("deploy")
const signedInTo = (pins: Constraints["pins"]): Identity => ({
  principal: "someone",
  kind: "user",
  method: "env",
  targets: Object.fromEntries(
    Object.entries(pins).map(([level, id]) => [level, { id: String(id), name: String(id) }]),
  ),
})

const signIns = Object.keys(registry).flatMap((tag) =>
  blocksOf(registry, tag).flatMap((block) =>
    block.class === "credential"
      ? [{ tag, provider: block.provider, name: block.envNames[0]! }]
      : [],
  ),
)

const scripted = (
  name: string,
  checksSaved: Effect.Effect<unknown>,
  finds: () => boolean,
): ScriptedProvider => ({
  info: { methods: [], levels: [], sources: [], requirements: [], names: [name] },
  detect: ([source], { pins }) =>
    Effect.as(
      source?.kind === "values" ? checksSaved : Effect.void,
      finds() ? Option.some({ identity: signedInTo(pins), source: "env" }) : Option.none(),
    ),
  env: Effect.succeed({
    expiresAt: Option.none(),
    values: [
      { name, value: Redacted.make("tok-SECRET"), sensitive: true, to: ["env"], file: false },
    ],
  }),
})

const shownBy = (s: TrustedSession) =>
  Effect.gen(function* () {
    const view = yield* s.view("login")
    const steps = countSteps(yield* s.document(), new Map([["login", view]]), () => false, false)
    return {
      status: "status" in view ? view.status._tag : undefined,
      checking: "checkingSavedLogin" in view,
      done: steps.done,
      running: steps.running,
    }
  })

describe("a sign-in that comes back with a session", () => {
  it("is tried for each credential block and each alias of one", () => {
    expect(signIns.length).toBeGreaterThan(4)
  })

  const setUp = async ({ tag, provider, name }: (typeof signIns)[number]) => {
    const database = memorySessionDatabase()
    const gate = Deferred.makeUnsafe<void>()
    let known = true
    const inSession = <A>(
      use: (s: TrustedSession) => Effect.Effect<A, unknown, EngineServed | Scope.Scope>,
    ) =>
      Effect.runPromise(
        Effect.scoped(Effect.flatMap(openTrusted(RUNBOOK), use)).pipe(
          Effect.provide(
            serveEngine({
              registry: { ...registry, Run: TOY_REGISTRY.Run },
              appVersion: "0.31.0",
              workingFolders: "/work",
              stateFolders: "/state",
              processEnvironment: {},
            }),
          ),
          Effect.provide(
            testCredentialProviders(
              { [provider]: () => scripted(name, Deferred.await(gate), () => known) },
              [],
            ),
          ),
          Effect.provide(testSettingsStore({ agentAccess: true })),
          Effect.provide(makeTestBoilerplate()),
          Effect.provide(makeTestGitClient()),
          Effect.provide(Layer.merge(makeTestGitHubClient(), makeTestGitLabClient())),
          Effect.provide(testSessionStore({ database })),
          Effect.provide(makeTestSpawner()),
          Effect.provide(
            Layer.succeed(
              FileSystem,
              testFileSystem(
                {
                  [RUNBOOK]: `<${tag} id="login" title="Sign in" />\n\n<Run id="deploy" command="deploy" envFrom={["login"]} />`,
                },
                ["/rb"],
              ),
            ),
          ),
        ),
      )
    await inSession((s) =>
      Effect.gen(function* () {
        const state = Effect.map(s.view("login"), (view) => asCredential(view).credential?._tag)
        const found = yield* eventually(state, (now) => now === "Found" || now === "Ready")
        const action = { _tag: "Confirm" } as const
        if (found === "Found")
          yield* s.client.ActOnCredential({ session: s.session, block: LOGIN, action })
        yield* once(s, "login", "Ready")
      }),
    )
    return {
      inSession,
      answer: Deferred.succeed(gate, undefined),
      forget: () => {
        known = false
      },
    }
  }

  for (const signIn of signIns) {
    it(`counts as done while its login is checked again, still running: ${signIn.tag}`, async () => {
      const { inSession, answer } = await setUp(signIn)
      const [during, after] = await inSession((s) =>
        Effect.gen(function* () {
          const checked = yield* shownBy(s)
          yield* answer
          yield* once(s, "login", "Ready")
          return [checked, yield* shownBy(s)] as const
        }),
      )
      expect(during).toEqual({ status: "Running", checking: true, done: 1, running: 0 })
      expect(after).toEqual({ status: "Done", checking: false, done: 1, running: 0 })
    })

    it(`lets nobody run what needs it before the answer, and no longer counts once refused: ${signIn.tag}`, async () => {
      const { inSession, answer, forget } = await setUp(signIn)
      forget()
      const [runs, after] = await inSession((s) =>
        Effect.gen(function* () {
          const target = { session: s.session, block: DEPLOY }
          const asked = [
            yield* s.client.RunBlock(target),
            yield* (yield* makeInProcessClient("agent")).RunBlock(target),
          ]
          yield* answer
          yield* once(s, "login", "SignedOut")
          return [asked, yield* shownBy(s)] as const
        }),
      )
      const by = [{ _tag: "WaitingFor", block: "login", capability: "env" }]
      const refused = { _tag: "Refused", reason: { _tag: "Blocked", by } }
      expect(runs).toMatchObject([refused, refused])
      expect(after).toMatchObject({ checking: false, done: 0, running: 0 })
    })
  }
})
