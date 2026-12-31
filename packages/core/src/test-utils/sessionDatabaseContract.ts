import { describe, expect, it } from "bun:test"
import { Effect, type Layer, Option } from "effect"
import { SessionDatabaseError } from "../errors/index.ts"
import {
  type EventRow,
  MAX_SESSION_EVENTS,
  SessionDatabase,
  type SessionRow,
} from "../services/SessionDatabase.ts"

export interface OpenedDatabase {
  readonly layer: Layer.Layer<SessionDatabase>
  readonly release: () => Promise<void>
}

const HASH = `sha256:${"a".repeat(64)}`

const session = (id: string, over: Partial<SessionRow> = {}): SessionRow => ({
  id,
  name: `name-${id}`,
  runbook: "/rb/a.mdx",
  createdAt: 1,
  usedAt: 1,
  trusted: Option.none(),
  nextSequence: 0,
  finishedAt: Option.none(),
  launchedFrom: Option.none(),
  ...over,
})

const event = (
  sessionId: string,
  block: string,
  kind: string,
  over: Partial<EventRow> = {},
): EventRow => ({
  session: sessionId,
  block,
  kind,
  version: 1,
  at: 1,
  runbookHash: HASH,
  fileHashes: {},
  payload: Uint8Array.of(1, 2, 3),
  ...over,
})

const placesOf = (events: ReadonlyArray<EventRow>) => events.map((e) => `${e.block}/${e.kind}`)

export function sessionDatabaseContract(name: string, open: () => Promise<OpenedDatabase>): void {
  const withDatabase = async <A>(
    program: Effect.Effect<A, SessionDatabaseError, SessionDatabase>,
  ): Promise<A> => {
    const opened = await open()
    try {
      return await Effect.runPromise(Effect.provide(program, opened.layer))
    } finally {
      await opened.release()
    }
  }

  describe(`${name}: the sessions database`, () => {
    it("gives no reason to keep its rows in memory alone once it opens", async () => {
      expect(await withDatabase(Effect.map(SessionDatabase, (db) => db.inMemory))).toEqual(
        Option.none(),
      )
    })

    it("finds a runbook's most recently used session by its path, the later of two used at once", async () => {
      const found = await withDatabase(
        Effect.gen(function* () {
          const db = yield* SessionDatabase
          yield* db.putSession(session("s1", { usedAt: 10 }))
          yield* db.putSession(session("s2", { usedAt: 20 }))
          yield* db.putSession(session("s3", { usedAt: 30, runbook: "/rb/b.mdx" }))
          yield* db.putSession(session("s4", { usedAt: 20 }))
          return {
            a: yield* db.latest("/rb/a.mdx"),
            b: yield* db.latest("/rb/b.mdx"),
            c: yield* db.latest("/rb/c.mdx"),
          }
        }),
      )
      expect(found).toEqual({
        a: Option.some(session("s4", { usedAt: 20 })),
        b: Option.some(session("s3", { usedAt: 30, runbook: "/rb/b.mdx" })),
        c: Option.none(),
      })
    })

    it("finds the most recently used session launched from a folder, the later of two used at once, of any runbook", async () => {
      const from = (folder: string) => ({ launchedFrom: Option.some(folder) })
      const found = await withDatabase(
        Effect.gen(function* () {
          const db = yield* SessionDatabase
          yield* db.putSession(session("s1", { usedAt: 10, ...from("/work/infra") }))
          yield* db.putSession(session("s2", { usedAt: 20, ...from("/work/infra") }))
          yield* db.putSession(
            session("s3", { usedAt: 20, runbook: "/rb/b.mdx", ...from("/work/infra") }),
          )
          yield* db.putSession(session("s4", { usedAt: 40, ...from("/work/other") }))
          yield* db.putSession(session("s5", { usedAt: 50 }))
          return {
            infra: yield* db.lastLaunchedFrom("/work/infra"),
            other: yield* db.lastLaunchedFrom("/work/other"),
            none: yield* db.lastLaunchedFrom("/work"),
          }
        }),
      )
      expect(found).toEqual({
        infra: Option.some(
          session("s3", { usedAt: 20, runbook: "/rb/b.mdx", ...from("/work/infra") }),
        ),
        other: Option.some(session("s4", { usedAt: 40, ...from("/work/other") })),
        none: Option.none(),
      })
    })

    it("finds a runbook's most recently used unfinished session used since its last finish, in whichever session that was", async () => {
      const finished = (id: string, usedAt: number, at: number, runbook = "/rb/a.mdx") =>
        session(id, { usedAt, finishedAt: Option.some(at), runbook })
      const found = await withDatabase(
        Effect.gen(function* () {
          const db = yield* SessionDatabase
          yield* db.putSession(finished("s1", 40, 20))
          yield* db.putSession(session("s2", { usedAt: 10 }))
          yield* db.putSession(session("s3", { usedAt: 20 }))
          yield* db.putSession(session("s4", { usedAt: 30 }))
          yield* db.putSession(session("s5", { usedAt: 50, runbook: "/rb/other.mdx" }))
          yield* db.putSession(finished("s6", 40, 10, "/rb/b.mdx"))
          yield* db.putSession(session("s7", { usedAt: 20, runbook: "/rb/b.mdx" }))
          yield* db.putSession(finished("s8", 30, 30, "/rb/b.mdx"))
          yield* db.putSession(session("s9", { usedAt: 10, runbook: "/rb/c.mdx" }))
          yield* db.putSession(finished("s10", 40, 20, "/rb/d.mdx"))
          yield* db.putSession(session("s11", { usedAt: 20, runbook: "/rb/d.mdx" }))
          return {
            a: yield* db.latestUnfinishedSinceFinish("/rb/a.mdx"),
            b: yield* db.latestUnfinishedSinceFinish("/rb/b.mdx"),
            c: yield* db.latestUnfinishedSinceFinish("/rb/c.mdx"),
            d: yield* db.latestUnfinishedSinceFinish("/rb/d.mdx"),
          }
        }),
      )
      expect(Option.map(found.a, ({ id }) => id)).toEqual(Option.some("s4"))
      expect(found.b).toEqual(Option.none())
      expect(found.c).toEqual(Option.none())
      expect(Option.map(found.d, ({ id }) => id)).toEqual(Option.some("s11"))
    })

    it("replaces a session's row, and keeps its events", async () => {
      const trusted = session("s1", {
        usedAt: 50,
        trusted: Option.some(HASH),
        nextSequence: 2 ** 40,
        finishedAt: Option.some(45),
        launchedFrom: Option.some("/work/infra"),
      })
      const found = await withDatabase(
        Effect.gen(function* () {
          const db = yield* SessionDatabase
          yield* db.putSession(session("s1"))
          yield* db.putEvent(event("s1", "a", "values"))
          yield* db.putSession(trusted)
          return { latest: yield* db.latest("/rb/a.mdx"), events: yield* db.events("s1") }
        }),
      )
      expect(found).toEqual({ latest: Option.some(trusted), events: [event("s1", "a", "values")] })
    })

    it("keeps each block's latest event of each kind, where it was first saved, every field as given", async () => {
      const latest = event("s1", "a", "values", {
        version: 2,
        at: 1_764_000_000_123,
        runbookHash: `sha256:${"b".repeat(64)}`,
        fileHashes: { "scripts/deploy.sh": HASH, "templates/vpc": HASH },
        payload: Uint8Array.of(0, 255, 7, 0),
      })
      const empty = event("s1", "", "unsaved", { payload: new Uint8Array(0) })
      const events = await withDatabase(
        Effect.gen(function* () {
          const db = yield* SessionDatabase
          yield* db.putSession(session("s1"))
          yield* db.putEvent(event("s1", "a", "values"))
          yield* db.putEvent(event("s1", "b", "run"))
          yield* db.putEvent(event("s1", "a", "run"))
          yield* db.putEvent(latest)
          yield* db.putEvent(empty)
          return yield* db.events("s1")
        }),
      )
      expect(placesOf(events)).toEqual(["a/values", "b/run", "a/run", "/unsaved"])
      expect(events[0]).toEqual(latest)
      expect(events[3]).toEqual(empty)
    })

    it("keeps sessions' events apart, and refuses an event for a session it does not have", async () => {
      const found = await withDatabase(
        Effect.gen(function* () {
          const db = yield* SessionDatabase
          yield* db.putSession(session("s1"))
          yield* db.putSession(session("s2"))
          yield* db.putEvent(event("s1", "a", "values"))
          yield* db.putEvent(event("s2", "a", "values", { payload: Uint8Array.of(9) }))
          const refused = yield* Effect.match(db.putEvent(event("gone", "a", "values")), {
            onFailure: (error) => error,
            onSuccess: () => undefined,
          })
          return { s2: yield* db.events("s2"), gone: yield* db.events("gone"), refused }
        }),
      )
      expect(found.s2).toEqual([event("s2", "a", "values", { payload: Uint8Array.of(9) })])
      expect(found.gone).toEqual([])
      expect(found.refused).toBeInstanceOf(SessionDatabaseError)
    })

    it("keeps each session's name, and refuses a second session one, changing nothing", async () => {
      const found = await withDatabase(
        Effect.gen(function* () {
          const db = yield* SessionDatabase
          yield* db.putSession(session("s1", { name: "brave-badger" }))
          yield* db.putSession(session("s2", { name: "calm-cedar", usedAt: 5 }))
          const refused = yield* Effect.match(
            db.putSession(session("s2", { name: "brave-badger", usedAt: 9 })),
            { onFailure: (error) => error, onSuccess: () => undefined },
          )
          const added = yield* Effect.match(
            db.putSession(session("s3", { name: "brave-badger" })),
            { onFailure: (error) => error, onSuccess: () => undefined },
          )
          yield* db.putSession(session("s1", { name: "brave-badger", usedAt: 2 }))
          yield* db.putSession(session("s1", { name: "deft-delta", usedAt: 3 }))
          yield* db.putSession(session("s2", { name: "brave-badger", usedAt: 4 }))
          return { refused, added, latest: yield* db.latest("/rb/a.mdx") }
        }),
      )
      expect(found.refused).toBeInstanceOf(SessionDatabaseError)
      expect(found.added).toBeInstanceOf(SessionDatabaseError)
      expect(found.latest).toEqual(Option.some(session("s2", { name: "brave-badger", usedAt: 4 })))
    })

    it("lists every runbook's sessions, the most recently used first, the later of two used at once, up to a limit", async () => {
      const found = await withDatabase(
        Effect.gen(function* () {
          const db = yield* SessionDatabase
          yield* db.putSession(session("s1", { usedAt: 10 }))
          yield* db.putSession(session("s2", { usedAt: 30, runbook: "/rb/b.mdx" }))
          yield* db.putSession(session("s3", { usedAt: 20, finishedAt: Option.some(15) }))
          yield* db.putSession(session("s4", { usedAt: 30 }))
          return {
            all: yield* db.recent(10),
            two: yield* db.recent(2),
            none: yield* db.recent(0),
          }
        }),
      )
      expect(found.all.map(({ id }) => id)).toEqual(["s4", "s2", "s3", "s1"])
      expect(found.all[2]).toEqual(session("s3", { usedAt: 20, finishedAt: Option.some(15) }))
      expect(found.two.map(({ id }) => id)).toEqual(["s4", "s2"])
      expect(found.none).toEqual([])
    })

    it("finds a session by its id, and none for an id it does not have", async () => {
      const found = await withDatabase(
        Effect.gen(function* () {
          const db = yield* SessionDatabase
          yield* db.putSession(session("s1"))
          yield* db.putSession(session("s2", { runbook: "/rb/b.mdx", trusted: Option.some(HASH) }))
          return { s2: yield* db.session("s2"), gone: yield* db.session("s9") }
        }),
      )
      expect(found.s2).toEqual(
        Option.some(session("s2", { runbook: "/rb/b.mdx", trusted: Option.some(HASH) })),
      )
      expect(found.gone).toEqual(Option.none())
    })

    it("says which of the names it is asked about sessions have", async () => {
      const found = await withDatabase(
        Effect.gen(function* () {
          const db = yield* SessionDatabase
          yield* db.putSession(session("s1", { name: "brave-badger" }))
          yield* db.putSession(session("s2", { name: "calm-cedar", runbook: "/rb/b.mdx" }))
          yield* db.putSession(session("s3", { name: "deft-delta" }))
          yield* db.deleteSession("s3")
          return {
            some: yield* db.namesTaken(["calm-cedar", "deft-delta", "brave-badger", "zesty-zebra"]),
            none: yield* db.namesTaken([]),
            odd: yield* db.namesTaken(["'", '"', "%", "brave_badger", "name-s1"]),
          }
        }),
      )
      expect([...found.some].sort()).toEqual(["brave-badger", "calm-cedar"])
      expect(found.none).toEqual([])
      expect(found.odd).toEqual([])
    })

    it("deletes one event, or a session with its events; deleting what is not there does nothing", async () => {
      const found = await withDatabase(
        Effect.gen(function* () {
          const db = yield* SessionDatabase
          yield* db.putSession(session("s1"))
          yield* db.putSession(session("s2", { usedAt: 0 }))
          yield* db.putEvent(event("s1", "a", "values"))
          yield* db.putEvent(event("s1", "a", "run"))
          yield* db.putEvent(event("s2", "a", "run"))
          yield* db.deleteEvent("s1", "a", "run")
          yield* db.deleteEvent("s1", "a", "credential")
          const afterOne = placesOf(yield* db.events("s1"))
          yield* db.deleteSession("s1")
          yield* db.deleteSession("gone")
          return {
            afterOne,
            s1: yield* db.events("s1"),
            s2: placesOf(yield* db.events("s2")),
            latest: yield* db.latest("/rb/a.mdx"),
          }
        }),
      )
      expect(found).toEqual({
        afterOne: ["a/values"],
        s1: [],
        s2: ["a/run"],
        latest: Option.some(session("s2", { usedAt: 0 })),
      })
    })

    it("names the sessions unused since a time and beyond a count, least recently used first, up to a limit, and a finished one no sooner", async () => {
      const found = await withDatabase(
        Effect.gen(function* () {
          const db = yield* SessionDatabase
          for (const [id, usedAt] of [
            ["s1", 10],
            ["s2", 20],
            ["s3", 30],
            ["s4", 40],
            ["s5", 30],
          ] as const)
            yield* db.putSession(session(id, { usedAt }))
          yield* db.putSession(session("s4", { usedAt: 40, finishedAt: Option.some(40) }))
          return {
            unusedSince25: yield* db.expired({ before: 25, keep: 10, limit: 10 }),
            beyondTwo: yield* db.expired({ before: 0, keep: 2, limit: 10 }),
            both: yield* db.expired({ before: 15, keep: 3, limit: 10 }),
            limited: yield* db.expired({ before: 35, keep: 5, limit: 2 }),
            none: yield* db.expired({ before: 0, keep: 5, limit: 10 }),
          }
        }),
      )
      expect(found).toEqual({
        unusedSince25: ["s1", "s2"],
        beyondTwo: ["s1", "s2", "s3"],
        both: ["s1", "s2"],
        limited: ["s1", "s2"],
        none: [],
      })
    })

    it("remembers a runbook's trust in place of its last, and forgets it with the trust each of its sessions holds", async () => {
      const found = await withDatabase(
        Effect.gen(function* () {
          const db = yield* SessionDatabase
          yield* db.putSession(session("s1", { trusted: Option.some(HASH) }))
          yield* db.putSession(session("s2", { trusted: Option.some(HASH) }))
          yield* db.putSession(session("s3", { runbook: "/rb/b.mdx", trusted: Option.some(HASH) }))
          yield* db.putRememberedTrust({ runbook: "/rb/a.mdx", hashes: "first", at: 1 }, 10)
          yield* db.putRememberedTrust({ runbook: "/rb/a.mdx", hashes: "second", at: 2 }, 10)
          yield* db.putRememberedTrust({ runbook: "/rb/b.mdx", hashes: "b's", at: 3 }, 10)
          const before = yield* db.rememberedTrust("/rb/a.mdx")
          yield* db.forgetTrust("/rb/a.mdx")
          yield* db.forgetTrust("/rb/a.mdx")
          yield* db.forgetTrust("/rb/c.mdx")
          const trustOf = (id: string) =>
            Effect.map(db.session(id), (row) => Option.flatMap(row, ({ trusted }) => trusted))
          return {
            before,
            a: yield* db.rememberedTrust("/rb/a.mdx"),
            b: yield* db.rememberedTrust("/rb/b.mdx"),
            s1: yield* trustOf("s1"),
            s2: yield* trustOf("s2"),
            s3: yield* trustOf("s3"),
          }
        }),
      )
      expect(found).toEqual({
        before: Option.some({ runbook: "/rb/a.mdx", hashes: "second", at: 2 }),
        a: Option.none(),
        b: Option.some({ runbook: "/rb/b.mdx", hashes: "b's", at: 3 }),
        s1: Option.none(),
        s2: Option.none(),
        s3: Option.some(HASH),
      })
    })

    it("remembers and forgets a runbook's trust by its whole path: a runbook whose path a LIKE or GLOB pattern of it would match keeps its own", async () => {
      const forgotten = ["/a/r_b", "/a/100%", "/a/g?b", "/a/g*", "/a/[gh]"]
      const kept = ["/a/rxb", "/a/100x", "/a/r_b2", "/a/gxb", "/a/gxx", "/a/h"]
      const runbooks = [...kept, ...forgotten]
      const found = await withDatabase(
        Effect.gen(function* () {
          const db = yield* SessionDatabase
          for (const [at, runbook] of runbooks.entries()) {
            yield* db.putSession(session(`s${at}`, { runbook, trusted: Option.some(HASH) }))
            yield* db.putRememberedTrust({ runbook, hashes: "h", at }, runbooks.length)
          }
          const remembered = yield* Effect.forEach(runbooks, (runbook) =>
            Effect.map(db.rememberedTrust(runbook), Option.isSome),
          )
          for (const runbook of forgotten) yield* db.forgetTrust(runbook)
          const after = yield* Effect.forEach(runbooks, (runbook, at) =>
            Effect.gen(function* () {
              const row = yield* db.rememberedTrust(runbook)
              const saved = yield* db.session(`s${at}`)
              return {
                runbook,
                remembered: Option.isSome(row),
                trusted: Option.isSome(Option.flatMap(saved, ({ trusted }) => trusted)),
              }
            }),
          )
          return { remembered, after }
        }),
      )
      expect(found).toEqual({
        remembered: runbooks.map(() => true),
        after: runbooks.map((runbook) => ({
          runbook,
          remembered: kept.includes(runbook),
          trusted: kept.includes(runbook),
        })),
      })
    })

    it("keeps the remembered trust of the runbooks chosen last, the later saved of two chosen at once", async () => {
      const found = await withDatabase(
        Effect.gen(function* () {
          const db = yield* SessionDatabase
          const remember = (runbook: string, at: number) =>
            db.putRememberedTrust({ runbook, hashes: "h", at }, 2)
          yield* remember("/rb/a.mdx", 10)
          yield* remember("/rb/b.mdx", 30)
          yield* remember("/rb/c.mdx", 20)
          yield* remember("/rb/d.mdx", 30)
          const kept = (runbook: string) =>
            Effect.map(db.rememberedTrust(runbook), (row) => [runbook, Option.isSome(row)])
          const first = yield* Effect.forEach(
            ["/rb/a.mdx", "/rb/b.mdx", "/rb/c.mdx", "/rb/d.mdx"],
            kept,
          )
          yield* remember("/rb/b.mdx", 40)
          yield* remember("/rb/e.mdx", 35)
          const second = yield* Effect.forEach(["/rb/b.mdx", "/rb/d.mdx", "/rb/e.mdx"], kept)
          return { first, second }
        }),
      )
      expect(found).toEqual({
        first: [
          ["/rb/a.mdx", false],
          ["/rb/b.mdx", true],
          ["/rb/c.mdx", false],
          ["/rb/d.mdx", true],
        ],
        second: [
          ["/rb/b.mdx", true],
          ["/rb/d.mdx", false],
          ["/rb/e.mdx", true],
        ],
      })
    })

    it("reads the named sessions' events of one block and kind, and no others", async () => {
      const read = await withDatabase(
        Effect.gen(function* () {
          const db = yield* SessionDatabase
          for (const id of ["s1", "s2", "s3", "s4"]) yield* db.putSession(session(id))
          yield* db.putEvent(event("s1", "", "overview", { payload: Uint8Array.of(1) }))
          yield* db.putEvent(event("s1", "", "ticks"))
          yield* db.putEvent(event("s1", "a", "overview"))
          yield* db.putEvent(event("s2", "", "ticks"))
          yield* db.putEvent(event("s3", "", "overview", { payload: Uint8Array.of(3) }))
          yield* db.putEvent(event("s4", "", "overview"))
          return {
            found: yield* db.eventsOf(["s1", "s2", "s3", "none"], "", "overview"),
            none: yield* db.eventsOf([], "", "overview"),
          }
        }),
      )
      expect([...read.found].sort((a, b) => a.session.localeCompare(b.session))).toEqual([
        event("s1", "", "overview", { payload: Uint8Array.of(1) }),
        event("s3", "", "overview", { payload: Uint8Array.of(3) }),
      ])
      expect(read.none).toEqual([])
    })

    it(`reads at most ${MAX_SESSION_EVENTS} of a session's events`, async () => {
      const read = await withDatabase(
        Effect.gen(function* () {
          const db = yield* SessionDatabase
          yield* db.putSession(session("s1"))
          for (let i = 0; i <= MAX_SESSION_EVENTS; i += 1)
            yield* db.putEvent(event("s1", `b${i}`, "values"))
          return yield* db.events("s1")
        }),
      )
      expect(read).toHaveLength(MAX_SESSION_EVENTS)
      expect(read[0]?.block).toBe("b0")
    })
  })
}
