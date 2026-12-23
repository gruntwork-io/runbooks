import { describe, expect, it } from "bun:test"
import { Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { RecentSessions } from "../domain/system/recentSessions.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { memorySessionDatabase } from "../test-utils/TestSessionDatabase.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { Engine } from "./engine.ts"
import { Caller } from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"

const told = async <A, E>(program: Effect.Effect<A, E, Engine | Caller>) => {
  const database = memorySessionDatabase()
  const lists: string[][] = []
  const listed = () =>
    [...database.sessions()]
      .reverse()
      .sort((a, b) => b.usedAt - a.usedAt)
      .map(({ name, usedAt }) => `${name}@${usedAt / 60_000}`)
  const got = await Effect.runPromise(
    program.pipe(
      Effect.provide(
        Engine.layer({
          registry: TOY_REGISTRY,
          appVersion: "0.36.0",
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
      Effect.provide(
        Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: "# A runbook" }, ["/rb"])),
      ),
      Effect.provideService(RecentSessions, {
        opened: () => Effect.void,
        changed: Effect.sync(() => void lists.push(listed())),
      }),
      Effect.provideService(Caller, { origin: "person" }),
      Effect.provide(TestClock.layer()),
    ),
  )
  return { got, lists, after: listed() }
}

const open = Effect.gen(function* () {
  const result = yield* (yield* Engine).openSession({ path: RUNBOOK })
  if (result._tag !== "Opened") return yield* Effect.die(new Error("The runbook did not open."))
  yield* TestClock.adjust("1 minute")
  return result.session.session
})

const nameOf = (session: Parameters<Engine["Service"]["closeSession"]>[0]["session"]) =>
  Effect.flatMap(Engine, (engine) => engine.listSessions).pipe(
    Effect.map((sessions) => sessions.find((each) => each.session === session)?.name ?? ""),
  )

describe("what the recent sessions are told", () => {
  it("is told of a close once the close has saved when the session was used", async () => {
    const { got, lists } = await told(
      Effect.gen(function* () {
        const one = yield* open
        const two = yield* open
        const names = [yield* nameOf(one), yield* nameOf(two)]
        yield* TestClock.adjust("1 minute")
        const engine = yield* Engine
        yield* engine.closeSession({ session: two })
        yield* TestClock.adjust("1 minute")
        yield* engine.closeSession({ session: one })
        return names
      }),
    )
    const [one = "", two = ""] = got
    expect(lists).toEqual([
      [`${two}@3`, `${one}@0`],
      [`${one}@4`, `${two}@3`],
    ])
  })

  it("is told of the session Start New Session and Switch Session replace", async () => {
    const { got, lists } = await told(
      Effect.gen(function* () {
        const engine = yield* Engine
        const first = yield* open
        const firstName = yield* nameOf(first)
        const reset = yield* engine.resetSession({ session: first })
        if (reset._tag !== "Opened") return yield* Effect.die(new Error("Nothing was reset."))
        const second = reset.session.session
        const secondName = yield* nameOf(second)
        yield* TestClock.adjust("1 minute")
        yield* engine.resumeSession({ session: first, replacing: second })
        return [firstName, secondName]
      }),
    )
    const [first = "", second = ""] = got
    expect(lists).toEqual([
      [`${second}@1`, `${first}@1`],
      [`${second}@2`, `${first}@2`],
    ])
  })

  it("is told of a new name once it is saved, and not of one that was not taken", async () => {
    const { lists } = await told(
      Effect.gen(function* () {
        const engine = yield* Engine
        const session = yield* open
        yield* engine.renameSession({ session, name: "prod-deploy" })
        yield* engine.renameSession({ session, name: "prod-deploy" })
        yield* engine.renameSession({ session, name: "Not a name" })
      }),
    )
    expect(lists).toEqual([["prod-deploy@0"]])
  })

  it("is told of a session an agent opens, once it is saved", async () => {
    const { got, lists } = await told(
      Effect.gen(function* () {
        const mine = yield* open
        const agents = yield* Effect.provideService(open, Caller, { origin: "agent" })
        return [yield* nameOf(mine), yield* nameOf(agents)]
      }),
    )
    const [mine = "", agents = ""] = got
    expect(lists).toEqual([[`${agents}@1`, `${mine}@0`]])
  })

  it("is told nothing as the app quits", async () => {
    const { lists, after } = await told(Effect.andThen(open, open))
    expect(after).toHaveLength(2)
    expect(lists).toEqual([])
  })
})
