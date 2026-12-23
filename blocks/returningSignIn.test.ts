import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Layer, Option, Redacted, Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { blocksOf } from "@runbooks/blocks-core/registry"
import type { Constraints, Identity } from "@runbooks/core/credential/provider"
import { serveEngine } from "@runbooks/core/handlers"
import { countSteps } from "@runbooks/core/protocol"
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
import { asCredential } from "@runbooks/core/test-utils/views"
import * as registry from "./index.ts"

const RUNBOOK = "/rb/runbook.mdx"
const LOGIN = Schema.decodeSync(BlockId)("login")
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

const scripted = (name: string, checksSaved: Effect.Effect<unknown>): ScriptedProvider => ({
  info: { methods: [], levels: [], sources: [], requirements: [], names: [name] },
  detect: ([source], { pins }) =>
    Effect.as(
      source?.kind === "values" ? checksSaved : Effect.void,
      Option.some({ identity: signedInTo(pins), source: "env" }),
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

  for (const { tag, provider, name } of signIns)
    it(`counts as done while its login is checked again, still running: ${tag}`, async () => {
      const database = memorySessionDatabase()
      const gate = Deferred.makeUnsafe<void>()
      const inSession = <A>(use: (s: TrustedSession) => Effect.Effect<A, unknown>) =>
        Effect.runPromise(
          Effect.scoped(Effect.flatMap(openTrusted(RUNBOOK), use)).pipe(
            Effect.provide(
              serveEngine({
                registry,
                appVersion: "0.31.0",
                workingFolders: "/work",
                stateFolders: "/state",
                processEnvironment: {},
              }),
            ),
            Effect.provide(
              testCredentialProviders(
                { [provider]: () => scripted(name, Deferred.await(gate)) },
                [],
              ),
            ),
            Effect.provide(testSettingsStore()),
            Effect.provide(makeTestBoilerplate()),
            Effect.provide(makeTestGitClient()),
            Effect.provide(Layer.merge(makeTestGitHubClient(), makeTestGitLabClient())),
            Effect.provide(testSessionStore({ database })),
            Effect.provide(makeTestSpawner()),
            Effect.provide(
              Layer.succeed(
                FileSystem,
                testFileSystem({ [RUNBOOK]: `<${tag} id="login" title="Sign in" />` }, ["/rb"]),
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
      const [during, after] = await inSession((s) =>
        Effect.gen(function* () {
          const checked = yield* shownBy(s)
          yield* Deferred.succeed(gate, undefined)
          yield* once(s, "login", "Ready")
          return [checked, yield* shownBy(s)] as const
        }),
      )
      expect(during).toEqual({ status: "Running", checking: true, done: 1, running: 0 })
      expect(after).toEqual({ status: "Done", checking: false, done: 1, running: 0 })
    })
})
