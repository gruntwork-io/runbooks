import { describe, expect, it } from "bun:test"
import {
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Option,
  Result,
  Schema,
  Scope,
  Stream,
} from "effect"
import { TestClock } from "effect/testing"
import { BlockId, defineDisplay, defineTask } from "@runbooks/blocks-core/contract"
import { SessionDatabase, type SessionRow } from "../services/SessionDatabase.ts"
import { closingSessionContract } from "../test-utils/closingSessionContract.ts"
import { settle } from "../test-utils/settle.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { makeHold, memorySessionDatabase } from "../test-utils/TestSessionDatabase.ts"
import { makeTestFileSystem } from "../test-utils/TestFileSystem.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { Engine } from "./engine.ts"
import { Caller, type SessionId } from "./protocol.ts"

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

const blockId = Schema.decodeSync(BlockId)
const TOKEN_FIELD = "fake-secret-field-3d81"
const TOKEN_IN_ENVIRONMENT = "fake-secret-environment-b7c4"

const pathOf = (name: string) => `/rb/${name}/runbook.mdx`

const pageOf = (name: string) => `<Fickle page="${name}" />

<Form id="login">
\`\`\`yaml
- name: token
  type: string
  sensitive: true
\`\`\`
</Form>

<Run id="first" command="${name} first" />

<Run id="second" command="${name} second" />
`

const brokeOn = (name: string) =>
  new Error(`${name} broke on ${TOKEN_FIELD} and ${TOKEN_IN_ENVIRONMENT}`)

const machine = (...names: ReadonlyArray<string>) => {
  const broken = new Set<string>()
  const unwritable = new Set<string>()
  const database = memorySessionDatabase()
  const dyingDatabase = Layer.effect(
    SessionDatabase,
    Effect.map(SessionDatabase, (db) =>
      SessionDatabase.of({
        ...db,
        putSession: (row) => {
          const name = names.find((each) => pathOf(each) === row.runbook)
          return name !== undefined && unwritable.has(name)
            ? Effect.die(brokeOn(name))
            : db.putSession(row)
        },
      }),
    ),
  ).pipe(Layer.provide(database.layer))
  const stopped = new Set<string>()
  const rowsAtFirstStop: SessionRow[] = []
  const logged: string[] = []
  const layer = Engine.layer({
    registry: {
      ...TOY_REGISTRY,
      Run: defineTask({
        ...TOY_REGISTRY.Run,
        run: ({ command = "" }) =>
          Stream.ensuring(
            Stream.never,
            Effect.sync(() => {
              if (stopped.size === 0) rowsAtFirstStop.push(...database.sessions())
              stopped.add(command)
            }),
          ),
      }),
      Fickle: defineDisplay({
        name: "Fickle",
        since: "0.1.0",
        class: "display",
        props: Schema.Struct({ page: Schema.String }),
        children: { kind: "none" },
        references: {},
        viewData: {
          schema: Schema.Null,
          passes: ({ page }) => {
            if (broken.has(page)) throw brokeOn(page)
            return false
          },
          pass: () => null,
        },
      }),
    },
    appVersion: "0.36.0",
    workingFolders: "/work",
    stateFolders: "/state",
    processEnvironment: { API_TOKEN: TOKEN_IN_ENVIRONMENT },
  }).pipe(
    Layer.provide(testCredentialProviders({}, [])),
    Layer.provide(testSettingsStore({ agentAccess: true })),
    Layer.provide(makeTestBoilerplate()),
    Layer.provide(makeTestGitClient()),
    Layer.provide(testSessionStore({ database: { ...database, layer: dyingDatabase } })),
    Layer.provide(
      makeTestFileSystem(Object.fromEntries(names.map((name) => [pathOf(name), pageOf(name)]))),
    ),
    Layer.provideMerge(
      Logger.layer([
        Logger.make(({ message }) => {
          logged.push(Array.isArray(message) ? message.join(" ") : String(message))
        }),
      ]),
    ),
  )
  return { layer, broken, unwritable, stopped, rowsAtFirstStop, logged }
}

const withScriptsRunning = (name: string) =>
  Effect.gen(function* () {
    const engine = yield* Engine
    const opened = yield* engine.openSession({ path: pathOf(name) })
    if (opened._tag !== "Opened") return yield* Effect.die(`${name} did not open`)
    const { session, trust } = opened.session
    yield* engine.trustSession({ session, hash: trust.hash })
    const values = { token: TOKEN_FIELD }
    expect(yield* engine.setValues({ session, block: blockId("login"), values })).toMatchObject({
      errors: {},
      rejected: {},
    })
    for (const block of ["first", "second"].map((id) => blockId(id)))
      expect(yield* engine.runBlock({ session, block })).toMatchObject({ _tag: "Started" })
    yield* settle
    return session
  })

const asPerson = <A, E>(program: Effect.Effect<A, E, Caller | Scope.Scope>) =>
  Effect.runPromise(
    program.pipe(Effect.scoped, Effect.provideService(Caller, { origin: "person" })),
  )

describe("a session whose own state change dies as it closes", () => {
  const closed = (session: SessionId) =>
    Effect.flatMap(Engine, (engine) => Effect.exit(engine.closeSession({ session })))

  it("stops its scripts, answers as any other close does, and is gone from the list", () => {
    const { layer, broken, stopped } = machine("broken")
    return asPerson(
      Effect.gen(function* () {
        const session = yield* withScriptsRunning("broken")
        expect(stopped).toEqual(new Set())
        broken.add("broken")
        const answer = yield* closed(session)
        expect(stopped).toEqual(new Set(["broken first", "broken second"]))
        expect(answer).toEqual(Exit.void)
        expect(yield* (yield* Engine).listSessions).toEqual([])
      }).pipe(Effect.provide(layer)),
    )
  })

  it("ends its event stream with SessionClosed", () => {
    const { layer, broken } = machine("broken")
    return asPerson(
      Effect.gen(function* () {
        const engine = yield* Engine
        const session = yield* withScriptsRunning("broken")
        const recording = yield* Effect.forkChild(Stream.runCollect(engine.events({ session })))
        yield* settle
        broken.add("broken")
        yield* closed(session)
        const events = yield* Effect.timeoutOption(Fiber.join(recording), "1 second")
        expect(
          Option.map(events, (all) =>
            all.flatMap(({ event }, at) =>
              event._tag === "SessionClosed" ? [all.length - at] : [],
            ),
          ),
        ).toEqual(Option.some([1]))
      }).pipe(Effect.provide(layer)),
    )
  })

  it("logs what its block threw, with no secret of the session or the environment in it", () => {
    const { layer, broken, logged } = machine("broken")
    return asPerson(
      Effect.gen(function* () {
        const session = yield* withScriptsRunning("broken")
        broken.add("broken")
        yield* closed(session)
        expect(logged.join("\n")).toContain("broken broke on")
        expect(logged.join("\n")).not.toContain(TOKEN_FIELD)
        expect(logged.join("\n")).not.toContain(TOKEN_IN_ENVIRONMENT)
      }).pipe(Effect.provide(layer)),
    )
  })

  it("keeps no script running when the engine closes, in it or in a session opened after it", () => {
    const { layer, broken, stopped } = machine("broken", "sound")
    return asPerson(
      Effect.gen(function* () {
        const engine = yield* Scope.make()
        const services = yield* Layer.buildWithScope(layer, engine)
        yield* Effect.andThen(withScriptsRunning("broken"), withScriptsRunning("sound")).pipe(
          Effect.provideContext(services),
        )
        expect(stopped).toEqual(new Set())
        broken.add("broken")
        const answer = yield* Effect.exit(Scope.close(engine, Exit.void))
        expect(stopped).toEqual(
          new Set(["broken first", "broken second", "sound first", "sound second"]),
        )
        expect(answer).toEqual(Exit.void)
      }),
    )
  })
})

describe("an engine that closes while the write of one session's row dies", () => {
  it("closes every session, and first saves the others as used in their order", () => {
    const names = ["behind", "next", "broken"]
    const { layer, unwritable, stopped, rowsAtFirstStop, logged } = machine(...names)
    const usedAt = (name: string) =>
      rowsAtFirstStop.find(({ runbook }) => runbook === pathOf(name))?.usedAt ?? Number.NaN
    return asPerson(
      Effect.gen(function* () {
        const engine = yield* Scope.make()
        const services = yield* Layer.buildWithScope(layer, engine)
        yield* Effect.forEach(names, withScriptsRunning).pipe(Effect.provideContext(services))
        expect(stopped).toEqual(new Set())
        unwritable.add("broken")
        const answer = yield* Effect.exit(Scope.close(engine, Exit.void))
        expect(stopped).toEqual(
          new Set(names.flatMap((name) => [`${name} first`, `${name} second`])),
        )
        expect(answer).toEqual(Exit.void)
        expect(usedAt("next")).toBeGreaterThan(usedAt("behind"))
        expect(logged.join("\n")).toContain("broken broke on")
        expect(logged.join("\n")).not.toContain(TOKEN_FIELD)
        expect(logged.join("\n")).not.toContain(TOKEN_IN_ENVIRONMENT)
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })
})

describe("a stop in a session whose own state change dies", () => {
  type Command = "cancelBlock" | "resetBlock"

  const personPresses = (session: SessionId, command: Command) =>
    Effect.map(Engine, (engine) => engine[command]({ session, block: blockId("first") }))

  const personApproves = (session: SessionId, command: Command) =>
    Effect.gen(function* () {
      const engine = yield* Engine
      const asked = yield* Effect.provideService(
        engine[command]({ session, block: blockId("first") }),
        Caller,
        { origin: "agent" },
      )
      if (typeof asked === "string" || asked._tag !== "AwaitingApproval")
        return yield* Effect.die(`${command} did not ask`)
      return engine.resolveApproval({ session, approval: asked.approval, approve: true })
    })

  it.each([
    ["a person's CancelBlock", "cancelBlock", personPresses],
    ["a person's ResetBlock", "resetBlock", personPresses],
    ["an agent's CancelBlock that the person approves", "cancelBlock", personApproves],
    ["an agent's ResetBlock that the person approves", "resetBlock", personApproves],
  ] as const)(
    "stops its block's script and no other, then ends in the defect: %s",
    (_, command, by) => {
      const { layer, broken, stopped } = machine("broken")
      return asPerson(
        Effect.gen(function* () {
          const stop = yield* by(yield* withScriptsRunning("broken"), command)
          expect(stopped).toEqual(new Set())
          broken.add("broken")
          const answer = yield* Effect.exit<unknown, unknown, Caller>(stop)
          expect(stopped).toEqual(new Set(["broken first"]))
          expect(Exit.findDefect(answer)).toEqual(Result.succeed(brokeOn("broken")))
        }).pipe(Effect.provide(layer)),
      )
    },
  )
})
