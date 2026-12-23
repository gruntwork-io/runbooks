import { describe, expect, it } from "bun:test"
import { Effect, Exit, Fiber, Layer, Logger, Option, Schema, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { BlockId, defineTask } from "@runbooks/blocks-core/contract"
import { SessionDatabaseError } from "../errors/index.ts"
import { Engine } from "../engine/engine.ts"
import { Caller, type Origin, type SessionId, shownSession } from "../engine/protocol.ts"
import { MAX_SESSION_AGE_MILLIS, SessionStore } from "../engine/sessionStore.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { SessionDatabase, type SessionRow } from "../services/SessionDatabase.ts"
import type { OpenedDatabase } from "./sessionDatabaseContract.ts"
import { settle } from "./settle.ts"
import { testCredentialProviders } from "./TestCredentialProviders.ts"
import { testFileSystem } from "./TestFileSystem.ts"
import { makeTestBoilerplate, makeTestGitClient } from "./TestLayer.ts"
import { testSessionCipher } from "./TestSessionCipher.ts"
import { testSettingsStore } from "./TestSettingsFile.ts"
import { TOY_REGISTRY } from "./toyRegistry.ts"

const blockId = Schema.decodeSync(BlockId)
const START = 1_800_000_000_000
const DAY = 86_400_000

const REGISTRY = {
  ...TOY_REGISTRY,
  Run: defineTask({
    ...TOY_REGISTRY.Run,
    run: (p) =>
      Stream.ensuring(
        Stream.never,
        p.command === "never stops" ? Effect.never : Effect.sleep(`${Number(p.command)} seconds`),
      ),
  }),
  Asks: defineTask({
    ...TOY_REGISTRY.Run,
    name: "Asks",
    question: {
      choices: [{ key: "go", label: "Go", does: "It goes." }],
      ask: () => Effect.never,
    },
  }),
  Wrap: defineTask({ ...TOY_REGISTRY.Run, name: "Wrap", finishesSession: true }),
}

const NOTHING_RUNS = "# A runbook"
const stopsAfter = (seconds: number) => `<Run id="slow" command="${seconds}" />`
const NEVER_STOPS = '<Run id="slow" command="never stops" />'

type Write = { readonly runbook: string; readonly usedAt: number; readonly at: number }

interface Machine {
  readonly engine: Layer.Layer<Engine | SessionStore | SessionDatabase>
  readonly warnings: string[]
  readonly writes: Write[]
  readonly refusing: { row: (row: SessionRow) => boolean }
}

const nameOf = (runbook: string) => runbook.split("/")[2] ?? runbook

const machine = (
  database: Layer.Layer<SessionDatabase>,
  runbooks: Readonly<Record<string, string>>,
): Machine => {
  const warnings: string[] = []
  const writes: Write[] = []
  const refusing = { row: (_row: SessionRow): boolean => false }
  const files = Object.fromEntries(
    Object.entries(runbooks).map(([name, text]) => [`/rb/${name}/runbook.mdx`, text]),
  )
  const watched = Layer.effect(
    SessionDatabase,
    Effect.map(SessionDatabase, (db) =>
      SessionDatabase.of({
        ...db,
        putSession: (row) =>
          Effect.suspend(() =>
            refusing.row(row)
              ? Effect.fail(
                  new SessionDatabaseError({ action: "save a session", cause: new Error("full") }),
                )
              : Effect.tap(db.putSession(row), () =>
                  Effect.clockWith((clock) =>
                    Effect.sync(() =>
                      writes.push({
                        runbook: nameOf(row.runbook),
                        usedAt: row.usedAt,
                        at: clock.currentTimeMillisUnsafe(),
                      }),
                    ),
                  ),
                ),
          ),
      }),
    ),
  ).pipe(Layer.provide(database))
  const engine = Engine.layer({
    registry: REGISTRY,
    appVersion: "0.36.0",
    workingFolders: "/work",
    stateFolders: "/state",
    processEnvironment: {},
  }).pipe(
    Layer.provide(testCredentialProviders({}, [])),
    Layer.provide(testSettingsStore({})),
    Layer.provide(makeTestBoilerplate()),
    Layer.provide(makeTestGitClient()),
    Layer.provideMerge(SessionStore.layer.pipe(Layer.provide(testSessionCipher()))),
    Layer.provideMerge(watched),
    Layer.provide(Layer.succeed(FileSystem, testFileSystem(files, ["/rb"]))),
    Layer.provide(
      Logger.layer([
        Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn")
            warnings.push(Array.isArray(message) ? message.join(" ") : String(message))
        }),
      ]),
    ),
  )
  return { engine, warnings, writes, refusing }
}

const as =
  (origin: Origin) =>
  <A, E>(use: (engine: Engine["Service"]) => Effect.Effect<A, E, Caller>) =>
    Effect.flatMap(Engine, (engine) =>
      Effect.provideService(use(engine), Caller, Caller.of({ origin })),
    )
const person = as("person")
const agent = as("agent")

const pathOf = (name: string) => `/rb/${name}/runbook.mdx`

const opened = (
  name: string,
  { by = "person", from }: { readonly by?: Origin; readonly from?: string } = {},
) =>
  Effect.gen(function* () {
    const path = pathOf(name)
    const result = yield* by === "agent"
      ? agent((engine) => engine.openSession({ path }))
      : person((engine) =>
          engine.launchRunbook({ path, ...(from === undefined ? {} : { launchedFrom: from }) }),
        )
    if (result._tag !== "Opened") return yield* Effect.die(new Error(`${name}: ${result._tag}`))
    const { session, trust } = result.session
    yield* person((engine) => engine.trustSession({ session, hash: trust.hash }))
    yield* TestClock.adjust("1 minute")
    return session
  })

const running = (session: SessionId) =>
  Effect.flatMap(
    person((engine) => engine.runBlock({ session, block: blockId("slow") })),
    ({ _tag }) => (_tag === "Started" ? settle : Effect.die(new Error(`It did not run: ${_tag}`))),
  )

const shown = Effect.map(
  person((engine) => engine.listSessions),
  (sessions) => nameOf(shownSession(sessions)?.path ?? ""),
)

const closeOrder = Effect.gen(function* () {
  const order: string[] = []
  for (;;) {
    const top = shownSession(yield* person((engine) => engine.listSessions))
    if (top === undefined) return order
    order.push(nameOf(top.path))
    yield* person((engine) => engine.closeSession({ session: top.session }))
  }
})

interface Quit<A> {
  readonly got: A
  readonly at: number
  readonly ended: boolean
}

const quit = <A, E>(
  on: Machine,
  before: Effect.Effect<A, E, Engine>,
  wentOn: Array<Fiber.Fiber<unknown, unknown>> = [],
): Promise<Quit<A>> =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(START)
      const scope = yield* Scope.make()
      const context = yield* Layer.buildWithScope(on.engine, scope)
      const got = yield* Effect.provideContext(before, context)
      const at = yield* Effect.clockWith((clock) => clock.currentTimeMillis)
      on.writes.length = 0
      const closing = yield* Effect.forkDetach(Scope.close(scope, Exit.void))
      yield* settle
      for (let second = 0; second < 10; second++) {
        yield* TestClock.adjust("1 second")
        yield* settle
      }
      wentOn.push(closing)
      return { got, at, ended: closing.pollUnsafe() !== undefined }
    }).pipe(Effect.provide(TestClock.layer())),
  )

const later = <A, E>(
  on: Machine,
  program: Effect.Effect<A, E, Engine | SessionStore | SessionDatabase>,
): Promise<A> =>
  Effect.runPromise(
    Effect.andThen(TestClock.setTime(START + DAY), Effect.provide(program, on.engine)).pipe(
      Effect.provide(TestClock.layer()),
    ),
  )

const saved = Effect.map(
  Effect.flatMap(SessionStore, (store) => store.list(100)),
  ({ rows }) => rows,
)

const order = (on: Machine) =>
  later(
    on,
    Effect.map(saved, (rows) => rows.map(({ runbook }) => nameOf(runbook))),
  )

const nextStart = (on: Machine, from?: string) =>
  later(
    on,
    Effect.map(
      person((engine) => engine.launchRunbook(from === undefined ? {} : { launchedFrom: from })),
      (result) => (result._tag === "Opened" ? nameOf(result.session.path) : result._tag),
    ),
  )

export function quitContract(name: string, open: () => Promise<OpenedDatabase>): void {
  const withMachine = async (
    runbooks: Readonly<Record<string, string>>,
    test: (on: Machine) => Promise<void>,
  ) => {
    const { layer, release } = await open()
    try {
      await test(machine(layer, runbooks))
    } finally {
      await release()
    }
  }

  describe(`${name}: a quit`, () => {
    it("saves the session on screen as used last, then the ones behind it as Close Runbook would show them, then an agent's, whichever closes first", () =>
      withMachine(
        {
          behind: stopsAfter(3),
          agents: stopsAfter(4),
          next: stopsAfter(2),
          screen: NOTHING_RUNS,
        },
        async (on) => {
          const { got, at, ended } = await quit(
            on,
            Effect.gen(function* () {
              yield* running(yield* opened("behind"))
              yield* running(yield* opened("next"))
              yield* opened("screen")
              yield* running(yield* opened("agents", { by: "agent" }))
              return yield* shown
            }),
          )
          expect({ got, ended }).toEqual({ got: "screen", ended: true })
          expect(await order(on)).toEqual(["screen", "next", "behind", "agents"])
          for (const { usedAt } of on.writes) expect(Math.abs(usedAt - at)).toBeLessThan(10)
          expect(await nextStart(on)).toBe("screen")
        },
      ))

    it("puts two of a person's before an agent's, and one Close Runbook is still closing after them all", () =>
      withMachine(
        {
          behind: stopsAfter(1),
          screen: NOTHING_RUNS,
          agents: stopsAfter(2),
          closing: stopsAfter(3),
        },
        async (on) => {
          await quit(
            on,
            Effect.gen(function* () {
              yield* running(yield* opened("behind"))
              yield* opened("screen")
              yield* running(yield* opened("agents", { by: "agent" }))
              const session = yield* opened("closing")
              yield* running(session)
              yield* Effect.forkDetach(person((engine) => engine.closeSession({ session })))
              yield* settle
            }),
          )
          expect(await order(on)).toEqual(["screen", "behind", "agents", "closing"])
        },
      ))

    it("has an agent's session come back after a quit with the start screen showing", () =>
      withMachine({ closed: NOTHING_RUNS, agents: NOTHING_RUNS }, async (on) => {
        const { got } = await quit(
          on,
          Effect.gen(function* () {
            yield* opened("agents", { by: "agent" })
            const session = yield* opened("closed")
            yield* person((engine) => engine.closeSession({ session }))
            return yield* shown
          }),
        )
        expect(got).toBe("")
        expect(await nextStart(on)).toBe("agents")
      }))

    it("saves the session on screen as used after one closed in the same millisecond as the quit", () =>
      withMachine({ screen: NOTHING_RUNS, closed: NOTHING_RUNS }, async (on) => {
        await quit(
          on,
          Effect.gen(function* () {
            yield* opened("screen")
            const session = yield* opened("closed")
            yield* person((engine) => engine.closeSession({ session }))
          }),
        )
        expect(await order(on)).toEqual(["screen", "closed"])
        expect(await nextStart(on)).toBe("screen")
      }))

    it("saves them in the order Close Runbook shows them, after launches brought some to the front", () =>
      withMachine(
        { a: NOTHING_RUNS, b: NOTHING_RUNS, c: NOTHING_RUNS, d: NOTHING_RUNS },
        async (on) => {
          const openAll = Effect.gen(function* () {
            for (const one of ["a", "b", "c", "d", "b", "a"]) yield* opened(one)
          })
          await quit(on, openAll)
          const saveOrder = await order(on)
          const { got } = await quit(on, Effect.andThen(openAll, closeOrder))
          expect(saveOrder).toEqual([...got])
          expect(got).toEqual(["a", "b", "d", "c"])
        },
      ))

    it("has the session on screen come back when its script never stops and the quit gives up", () =>
      withMachine(
        { behind: NOTHING_RUNS, agents: NOTHING_RUNS, screen: NEVER_STOPS },
        async (on) => {
          const { ended } = await quit(
            on,
            Effect.gen(function* () {
              yield* opened("behind")
              yield* running(yield* opened("screen"))
              yield* opened("agents", { by: "agent" })
            }),
          )
          expect(ended).toBe(false)
          expect(await order(on)).toEqual(["screen", "behind", "agents"])
          expect(await nextStart(on)).toBe("screen")
        },
      ))

    it("keeps the places of the sessions behind when one never stops and the quit gives up", () =>
      withMachine({ last: NOTHING_RUNS, stuck: NEVER_STOPS, screen: stopsAfter(5) }, async (on) => {
        const { ended } = await quit(
          on,
          Effect.gen(function* () {
            yield* opened("last")
            yield* running(yield* opened("stuck"))
            yield* running(yield* opened("screen"))
          }),
        )
        expect(ended).toBe(false)
        expect(await order(on)).toEqual(["screen", "stuck", "last"])
      }))

    for (const [stops, runbook] of [
      ["takes 3 seconds to stop", stopsAfter(3)],
      ["never stops", NEVER_STOPS],
    ] as const) {
      it(`puts a session Close Runbook was closing, whose script ${stops}, behind the one it would have shown and the ones behind that`, () =>
        withMachine({ last: NOTHING_RUNS, next: NOTHING_RUNS, closing: runbook }, async (on) => {
          await quit(
            on,
            Effect.gen(function* () {
              yield* opened("last")
              yield* opened("next")
              const session = yield* opened("closing")
              yield* running(session)
              yield* Effect.forkDetach(person((engine) => engine.closeSession({ session })))
              yield* settle
            }),
          )
          expect(await order(on)).toEqual(["next", "last", "closing"])
          expect(await nextStart(on)).toBe("next")
        }))

      it(`puts a session Switch Session was replacing, whose script ${stops}, behind the one switched to and the ones behind that`, () =>
        withMachine(
          { chosen: NOTHING_RUNS, behind: NOTHING_RUNS, replaced: runbook },
          async (on) => {
            const { got } = await quit(
              on,
              Effect.gen(function* () {
                const chosen = yield* opened("chosen")
                yield* person((engine) => engine.closeSession({ session: chosen }))
                yield* opened("behind")
                const replaced = yield* opened("replaced")
                yield* running(replaced)
                yield* Effect.forkDetach(
                  person((engine) =>
                    engine.resumeSession({ session: chosen, replacing: replaced }),
                  ),
                )
                yield* settle
                return yield* shown
              }),
            )
            expect(got).toBe("chosen")
            expect(await order(on)).toEqual(["chosen", "behind", "replaced"])
            expect(await nextStart(on)).toBe("chosen")
          },
        ))
    }

    it("logs a last-used time the database refuses, saves the others', and the session's close saves it", () =>
      withMachine({ behind: stopsAfter(2), screen: stopsAfter(1) }, async (on) => {
        const { ended } = await quit(
          on,
          Effect.gen(function* () {
            yield* running(yield* opened("behind"))
            yield* running(yield* opened("screen"))
            yield* Effect.sync(() => {
              let refused = false
              on.refusing.row = ({ runbook }) => {
                if (refused || nameOf(runbook) !== "screen") return false
                refused = true
                return true
              }
            })
          }),
        )
        expect(ended).toBe(true)
        expect(on.warnings).toEqual(["The session store could not save a session: full"])
        expect(await order(on)).toEqual(["screen", "behind"])
      }))

    it("ends when the database refuses every write, and leaves the times that were saved", () =>
      withMachine({ behind: NOTHING_RUNS, screen: stopsAfter(1) }, async (on) => {
        const { ended } = await quit(
          on,
          Effect.gen(function* () {
            yield* opened("behind")
            yield* running(yield* opened("screen"))
            yield* Effect.sync(() => {
              on.refusing.row = () => true
            })
          }),
        )
        on.refusing.row = () => false
        expect({ ended, writes: on.writes }).toEqual({ ended: true, writes: [] })
        const refusedOneMarkAndEachClose = 3
        expect(on.warnings).toHaveLength(refusedOneMarkAndEachClose)
        expect(await order(on)).toEqual(["screen", "behind"])
      }))

    it("saves no row for a session that has none until it closes, which saves it at its place", () =>
      withMachine({ behind: NOTHING_RUNS, screen: stopsAfter(3) }, async (on) => {
        const { at } = await quit(
          on,
          Effect.gen(function* () {
            yield* opened("behind")
            on.refusing.row = ({ runbook }) => nameOf(runbook) === "screen"
            yield* running(yield* opened("screen"))
            on.refusing.row = () => false
          }),
        )
        const wrote = on.writes.filter(({ runbook }) => runbook === "screen")
        expect(wrote.map((write) => write.at - at).at(-1)).toBe(3_000)
        for (const { usedAt } of wrote) expect(Math.abs(usedAt - at)).toBeLessThan(10)
        expect(await order(on)).toEqual(["screen", "behind"])
      }))

    it("waits for no command that holds the session", () =>
      withMachine({ behind: NOTHING_RUNS, screen: '<Asks id="slow" />' }, async (on) => {
        const { at } = await quit(
          on,
          Effect.gen(function* () {
            yield* opened("behind")
            const session = yield* opened("screen")
            yield* Effect.forkDetach(
              person((engine) => engine.runBlock({ session, block: blockId("slow") })),
            )
            yield* settle
          }),
        )
        const wrote = on.writes.filter(({ runbook }) => runbook === "screen")
        expect(wrote.map((write) => write.at - at)).toEqual([0, 2_000])
        expect(await order(on)).toEqual(["screen", "behind"])
      }))

    it("has a start from a folder open the nearest to the front of those launched from it, and one from none the one on screen", () =>
      withMachine(
        {
          first: stopsAfter(4),
          second: stopsAfter(3),
          elsewhere: stopsAfter(2),
          screen: NOTHING_RUNS,
        },
        async (on) => {
          await quit(
            on,
            Effect.gen(function* () {
              yield* running(yield* opened("first", { from: "/infra" }))
              yield* running(yield* opened("second", { from: "/infra" }))
              yield* running(yield* opened("elsewhere", { from: "/app" }))
              yield* opened("screen")
            }),
          )
          const last = (from?: string) =>
            Effect.map(
              Effect.flatMap(SessionStore, (store) =>
                store.lastLaunched(Option.fromUndefinedOr(from)),
              ),
              Option.map(({ runbook }) => nameOf(runbook)),
            )
          expect(
            await later(on, Effect.all([last("/infra"), last("/app"), last("/none"), last()])),
          ).toEqual([
            Option.some("second"),
            Option.some("elsewhere"),
            Option.none(),
            Option.some("screen"),
          ])
          expect(await nextStart(on, "/infra")).toBe("second")
        },
      ))

    it("has an open of a runbook that a person and an agent had open resume the person's", () =>
      withMachine({ shared: stopsAfter(2), screen: NOTHING_RUNS }, async (on) => {
        const { got } = await quit(
          on,
          Effect.gen(function* () {
            const persons = yield* opened("shared")
            yield* opened("screen")
            yield* running(yield* opened("shared", { by: "agent" }))
            return persons
          }),
        )
        const latest = await later(
          on,
          Effect.flatMap(SessionStore, (store) => store.latest(pathOf("shared"))),
        )
        expect(latest).toMatchObject({ _tag: "Resumable", session: { id: got } })
      }))

    it("has an open of a runbook finished as the app quits resume the session of it that was open behind", () =>
      withMachine({ shared: '<Wrap id="slow" />', between: NOTHING_RUNS }, async (on) => {
        const { got } = await quit(
          on,
          Effect.gen(function* () {
            const unfinished = yield* opened("shared")
            yield* opened("between")
            const second = yield* person((engine) => engine.openSession({ path: pathOf("shared") }))
            if (second._tag !== "Opened") return yield* Effect.die("not opened")
            const { session } = second.session
            yield* TestClock.adjust("1 minute")
            yield* person((engine) =>
              engine.markDone({ session, block: blockId("slow"), done: true }),
            )
            return { unfinished, finished: session }
          }),
        )
        expect(got.finished).not.toBe(got.unfinished)
        const latest = await later(
          on,
          Effect.flatMap(SessionStore, (store) => store.latest(pathOf("shared"))),
        )
        expect(latest).toMatchObject({ _tag: "Resumable", session: { id: got.unfinished } })
      }))

    it("leaves what a start drops as it was: by age, and past the most kept, least recently used first", () =>
      withMachine(
        { behind: stopsAfter(1), screen: NOTHING_RUNS, agents: stopsAfter(2) },
        async (on) => {
          const { at } = await quit(
            on,
            Effect.gen(function* () {
              yield* running(yield* opened("behind"))
              yield* opened("screen")
              yield* running(yield* opened("agents", { by: "agent" }))
            }),
          )
          const named = (expired: ReadonlyArray<string>, rows: ReadonlyArray<SessionRow>) =>
            expired.map((id) => nameOf(rows.find((row) => row.id === id)!.runbook))
          const found = await later(
            on,
            Effect.gen(function* () {
              const db = yield* SessionDatabase
              const rows = yield* db.recent(100)
              return {
                young: yield* db.expired({ before: at - 10, keep: 100, limit: 50 }),
                keepsTwo: named(yield* db.expired({ before: at - 10, keep: 2, limit: 50 }), rows),
                keepsNone: named(yield* db.expired({ before: at - 10, keep: 0, limit: 50 }), rows),
                keepsNoneAtATime: named(
                  yield* db.expired({ before: at - 10, keep: 0, limit: 2 }),
                  rows,
                ),
              }
            }),
          )
          expect(found).toEqual({
            young: [],
            keepsTwo: ["agents"],
            keepsNone: ["agents", "behind", "screen"],
            keepsNoneAtATime: ["agents", "behind"],
          })
          const kept = (since: number) =>
            Effect.runPromise(
              Effect.andThen(
                TestClock.setTime(at - 10 + MAX_SESSION_AGE_MILLIS + since),
                Effect.provide(
                  Effect.map(saved, (rows) => rows.length),
                  on.engine,
                ),
              ).pipe(Effect.provide(TestClock.layer())),
            )
          expect(await kept(0)).toBe(3)
          expect(await kept(1_000)).toBe(0)
        },
      ))
  })
}
