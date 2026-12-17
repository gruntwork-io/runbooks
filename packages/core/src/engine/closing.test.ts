import { Deferred, Effect, Fiber, Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { closingSessionContract } from "../test-utils/closingSessionContract.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { makeHold, memorySessionDatabase } from "../test-utils/TestSessionDatabase.ts"
import { makeTestFileSystem } from "../test-utils/TestFileSystem.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { Engine } from "./engine.ts"
import { Caller } from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"

closingSessionContract("the engine", (test) => {
  const database = memorySessionDatabase()
  const saving = makeHold()
  return Effect.runPromise(
    Effect.gen(function* () {
      const engine = yield* Engine
      const opened = yield* engine.openSession({ path: RUNBOOK })
      if (opened._tag !== "Opened") return yield* Effect.die("the runbook did not open")
      const { session } = opened.session
      const closeSession = (payload: { readonly session: typeof session }) =>
        Effect.provideService(engine.closeSession(payload), Caller, { origin: "person" })
      yield* test({
        session,
        block: Schema.decodeSync(BlockId)("a"),
        client: {
          Events: engine.events,
          ReadEvents: engine.readEvents,
          GetSession: engine.getSession,
          GetBlock: engine.getBlock,
        },
        closeAtLastSave: Effect.gen(function* () {
          database.holding.set("putSession", saving)
          const closing = yield* Effect.forkChild(closeSession({ session }))
          yield* Deferred.await(saving.reached)
          return {
            finish: Effect.gen(function* () {
              database.holding.delete("putSession")
              yield* Deferred.succeed(saving.release, undefined)
              yield* Fiber.join(closing)
            }),
          }
        }),
      })
    }).pipe(
      Effect.provide(
        Engine.layer({
          registry: TOY_REGISTRY,
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: {},
        }),
      ),
      Effect.provide(testCredentialProviders({}, [])),
      Effect.provide(testSettingsStore({})),
      Effect.provide(makeTestBoilerplate()),
      Effect.provide(makeTestGitClient()),
      Effect.provide(testSessionStore({ database })),
      Effect.provide(makeTestFileSystem({ [RUNBOOK]: '<Run id="a" command="ok" />' })),
      Effect.provideService(Caller, { origin: "person" }),
    ),
  )
})
