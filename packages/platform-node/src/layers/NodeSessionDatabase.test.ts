import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"
import { DatabaseSync } from "node:sqlite"
import { Effect, Logger, Option } from "effect"
import { SessionDatabase, type SessionRow } from "@runbooks/core/services/SessionDatabase"
import { sessionDatabaseContract } from "@runbooks/core/test-utils/sessionDatabaseContract"
import { MIGRATIONS, nodeSessionDatabase, SESSIONS_APPLICATION_ID } from "./NodeSessionDatabase.ts"

const tempRoot = () =>
  nodeFs.realpathSync(nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "runbooks-sessions-")))

sessionDatabaseContract("SQLite", async () => {
  const root = tempRoot()
  return {
    layer: nodeSessionDatabase(root),
    release: async () => nodeFs.rmSync(root, { recursive: true, force: true }),
  }
})

let root = ""
let data = ""
let file = ""

beforeEach(() => {
  root = tempRoot()
  data = nodePath.join(root, "data")
  file = nodePath.join(data, "sessions.db")
})

afterEach(() => {
  nodeFs.rmSync(root, { recursive: true, force: true })
})

const run = <A, E>(use: (db: SessionDatabase["Service"]) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* use(yield* SessionDatabase)
    }).pipe(Effect.provide(nodeSessionDatabase(data))),
  )

const runWarned = async <A, E>(use: (db: SessionDatabase["Service"]) => Effect.Effect<A, E>) => {
  const warnings: string[] = []
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn")
      warnings.push(Array.isArray(message) ? message.join(" ") : String(message))
  })
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* use(yield* SessionDatabase)
    }).pipe(Effect.provide(nodeSessionDatabase(data)), Effect.provide(Logger.layer([logger]))),
  )
  return { result, warnings }
}

const inMemory = () => run((db) => Effect.succeed(db.inMemory))

const modeOf = (at: string) => nodeFs.statSync(at).mode & 0o777

const session: SessionRow = {
  id: "s1",
  name: "s1",
  runbook: "/rb/a.mdx",
  createdAt: 1,
  usedAt: 2,
  trusted: Option.none(),
  nextSequence: 0,
  finishedAt: Option.none(),
  launchedFrom: Option.none(),
}

describe("the sessions database file", () => {
  it("keeps what was saved after it is closed and opened again", async () => {
    await run((db) => db.putSession(session))
    expect(await run((db) => db.latest("/rb/a.mdx"))).toEqual(Option.some(session))
  })

  it("is readable and writable by its owner only, with its journal, in a folder only its owner opens", async () => {
    const umask = process.umask(0o022)
    try {
      await run((db) =>
        Effect.gen(function* () {
          yield* db.putSession(session)
          expect(modeOf(`${file}-wal`)).toBe(0o600)
        }),
      )
    } finally {
      process.umask(umask)
    }
    expect(modeOf(file)).toBe(0o600)
    expect(modeOf(data)).toBe(0o700)
  })

  it("leaves a database a newer Runbooks wrote as it is, and keeps this run's sessions in memory", async () => {
    nodeFs.mkdirSync(data)
    const newer = new DatabaseSync(file)
    newer.exec(
      `CREATE TABLE future (x TEXT); PRAGMA application_id = ${SESSIONS_APPLICATION_ID}; PRAGMA user_version = 99`,
    )
    newer.close()
    const before = nodeFs.readFileSync(file)

    await run((db) => db.putSession(session))
    expect(nodeFs.readFileSync(file)).toEqual(before)
    expect(Option.isNone(await run((db) => db.latest("/rb/a.mdx")))).toBe(true)
    expect(await inMemory()).toEqual(
      Option.some({ file, problem: { _tag: "Newer", version: 99, reads: MIGRATIONS.length } }),
    )
  })

  const writeSessionsOf035 = () => {
    nodeFs.mkdirSync(data)
    const earlier = new DatabaseSync(file)
    earlier.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, runbook_path TEXT NOT NULL) STRICT;
      CREATE TABLE session_events (
        seq INTEGER PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
        block_id TEXT NOT NULL, kind TEXT NOT NULL, payload BLOB NOT NULL
      ) STRICT;
      INSERT INTO sessions VALUES ('s1', 'brave-otter', '/rb/a.mdx');
      PRAGMA user_version = 1;`)
    earlier.close()
  }

  it("leaves a database it did not make as it is, as Runbooks 0.35's sessions.db, and keeps this run's sessions in memory", async () => {
    writeSessionsOf035()
    const before = nodeFs.readFileSync(file)

    expect(
      await run((db) => Effect.andThen(db.putSession(session), db.latest("/rb/a.mdx"))),
    ).toEqual(Option.some(session))
    expect(nodeFs.readFileSync(file)).toEqual(before)
    expect(await inMemory()).toEqual(
      Option.some({
        file,
        problem: { _tag: "Unusable", why: expect.stringContaining("Runbooks 0.35") },
      }),
    )
  })

  it("names Runbooks 0.35 in its warning for a sessions.db that version wrote", async () => {
    writeSessionsOf035()

    const { warnings } = await runWarned((db) => db.putSession(session))
    expect(warnings.join("\n")).toContain("Runbooks 0.35")
  })

  it("marks a database it makes as its own", async () => {
    await run((db) => db.putSession(session))
    const made = new DatabaseSync(file, { readOnly: true })
    try {
      expect(made.prepare("PRAGMA application_id").get()).toEqual({
        application_id: SESSIONS_APPLICATION_ID,
      })
    } finally {
      made.close()
    }
  })

  it("brings a database at an earlier schema version up to this one, keeping its sessions, none finished", async () => {
    nodeFs.mkdirSync(data)
    const earlier = new DatabaseSync(file)
    earlier.exec(`
      PRAGMA application_id = ${SESSIONS_APPLICATION_ID}; ${MIGRATIONS[0]} PRAGMA user_version = 1;
      INSERT INTO sessions (id, runbook, created_at, used_at, trusted, next_sequence)
        VALUES ('s1', '/rb/a.mdx', 1, 2, NULL, 0);`)
    earlier.close()

    expect(await run((db) => db.latest("/rb/a.mdx"))).toEqual(Option.some(session))
    const finished: SessionRow = { ...session, finishedAt: Option.some(3) }
    expect(
      await run((db) => Effect.andThen(db.putSession(finished), db.latest("/rb/a.mdx"))),
    ).toEqual(Option.some(finished))
    const migrated = new DatabaseSync(file, { readOnly: true })
    try {
      expect(migrated.prepare("PRAGMA user_version").get()).toEqual({
        user_version: MIGRATIONS.length,
      })
    } finally {
      migrated.close()
    }
  })

  it("names each session a database from before names holds by its id, and keeps names unique after", async () => {
    nodeFs.mkdirSync(data)
    const earlier = new DatabaseSync(file)
    earlier.exec(`
      PRAGMA application_id = ${SESSIONS_APPLICATION_ID}; ${MIGRATIONS[0]} ${MIGRATIONS[1]}
      PRAGMA user_version = 2;
      INSERT INTO sessions (id, runbook, created_at, used_at, trusted, next_sequence, finished_at)
        VALUES ('s1', '/rb/a.mdx', 1, 2, NULL, 0, NULL), ('s2', '/rb/b.mdx', 1, 2, NULL, 0, 4);`)
    earlier.close()

    const found = await run((db) =>
      Effect.gen(function* () {
        const taken = yield* db.namesTaken(["s1", "s2", "s3"])
        const refused = yield* Effect.match(db.putSession({ ...session, id: "s3", name: "s2" }), {
          onFailure: (error) => error._tag,
          onSuccess: () => undefined,
        })
        return {
          a: yield* db.latest("/rb/a.mdx"),
          b: yield* db.latest("/rb/b.mdx"),
          taken,
          refused,
        }
      }),
    )
    expect(found.a).toEqual(Option.some(session))
    expect(found.b).toEqual(
      Option.some({
        ...session,
        id: "s2",
        name: "s2",
        runbook: "/rb/b.mdx",
        finishedAt: Option.some(4),
      }),
    )
    expect([...found.taken].sort()).toEqual(["s1", "s2"])
    expect(found.refused).toBe("SessionDatabaseError")
  })

  it("gives each session a database from before launch folders holds none, and finds it by its folder once one is saved", async () => {
    nodeFs.mkdirSync(data)
    const earlier = new DatabaseSync(file)
    earlier.exec(`
      PRAGMA application_id = ${SESSIONS_APPLICATION_ID}; ${MIGRATIONS[0]} ${MIGRATIONS[1]} ${MIGRATIONS[2]}
      PRAGMA user_version = 3;
      INSERT INTO sessions (id, name, runbook, created_at, used_at, trusted, next_sequence, finished_at)
        VALUES ('s1', 's1', '/rb/a.mdx', 1, 2, NULL, 0, NULL);`)
    earlier.close()

    const launched: SessionRow = { ...session, launchedFrom: Option.some("/work/infra") }
    const found = await run((db) =>
      Effect.gen(function* () {
        const before = yield* db.latest("/rb/a.mdx")
        yield* db.putSession(launched)
        return { before, after: yield* db.lastLaunchedFrom("/work/infra") }
      }),
    )
    expect(found).toEqual({ before: Option.some(session), after: Option.some(launched) })
  })

  it("brings a database from before remembered trust up with none remembered, its sessions' trust kept, and remembers one once saved", async () => {
    nodeFs.mkdirSync(data)
    const earlier = new DatabaseSync(file)
    earlier.exec(`
      PRAGMA application_id = ${SESSIONS_APPLICATION_ID}; ${MIGRATIONS.slice(0, 4).join(" ")}
      PRAGMA user_version = 4;
      INSERT INTO sessions (id, name, runbook, created_at, used_at, trusted, next_sequence, finished_at, launched_from)
        VALUES ('s1', 's1', '/rb/a.mdx', 1, 2, 'sha256:${"a".repeat(64)}', 0, NULL, NULL);`)
    earlier.close()

    const remembered = { runbook: "/rb/a.mdx", hashes: "{}", at: 3 }
    const found = await run((db) =>
      Effect.gen(function* () {
        const before = yield* db.rememberedTrust("/rb/a.mdx")
        yield* db.putRememberedTrust(remembered, 100)
        return {
          before,
          after: yield* db.rememberedTrust("/rb/a.mdx"),
          trusted: Option.flatMap(yield* db.session("s1"), (row) => row.trusted),
        }
      }),
    )
    expect(found).toEqual({
      before: Option.none(),
      after: Option.some(remembered),
      trusted: Option.some(`sha256:${"a".repeat(64)}`),
    })
    const migrated = new DatabaseSync(file)
    expect(migrated.prepare("PRAGMA user_version").get()).toEqual({ user_version: 5 })
    migrated.close()
  })

  it("refuses a remembered trust whose time is text, as its table is strict", async () => {
    await run((db) => db.rememberedTrust("/rb/a.mdx"))
    const made = new DatabaseSync(file)
    try {
      const put = made.prepare(
        "INSERT INTO remembered_trust (runbook, hashes, at) VALUES (?, ?, ?)",
      )
      expect(() => put.run("/rb/a.mdx", "{}", "soon")).toThrow(
        "cannot store TEXT value in INTEGER column remembered_trust.at",
      )
      expect(made.prepare("SELECT count(*) AS rows FROM remembered_trust").get()).toEqual({
        rows: 0,
      })
    } finally {
      made.close()
    }
  })

  it("leaves a file that is not a database as it is, and keeps this run's sessions in memory", async () => {
    nodeFs.mkdirSync(data)
    nodeFs.writeFileSync(file, "not a database, ".repeat(512))
    const before = nodeFs.readFileSync(file)

    const { result, warnings } = await runWarned((db) =>
      Effect.andThen(db.putSession(session), db.latest("/rb/a.mdx")),
    )
    expect(result).toEqual(Option.some(session))
    expect(warnings).toEqual([expect.stringContaining(file)])
    expect(warnings[0]).toContain("sessions are not kept after this run")
    expect(nodeFs.readFileSync(file)).toEqual(before)
    expect(await inMemory()).toEqual(
      Option.some({ file, problem: { _tag: "Damaged", found: "file is not a database" } }),
    )
  })
})

/** Long enough that the open starts while the other writer holds its lock. */
const HOLD_MILLIS = 75

/** `node:sqlite` blocks its thread while it waits for a lock, so the holder cannot be this process. */
async function anotherWriter(at: string, millis: number, inside: string) {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const { DatabaseSync } = require("node:sqlite")
       const db = new DatabaseSync(process.env.DB_FILE)
       db.exec("BEGIN IMMEDIATE")
       db.exec(process.env.INSIDE)
       console.log("held")
       setTimeout(() => { db.exec("COMMIT"); db.close() }, ${millis})`,
    ],
    { env: { ...process.env, DB_FILE: at, INSIDE: inside }, stdout: "pipe" },
  )
  const reader = child.stdout.getReader()
  let said = ""
  while (!said.includes("held")) {
    const { value, done } = await reader.read()
    if (done) throw new Error(`the other writer ended first: ${said}`)
    said += new TextDecoder().decode(value)
  }
  reader.releaseLock()
  return child
}

const inFile = (at: string) => {
  const reader = new DatabaseSync(at, { readOnly: true })
  try {
    return reader.prepare("SELECT id FROM sessions").all()
  } finally {
    reader.close()
  }
}

describe("the sessions database with a second Runbooks", () => {
  it("waits for the other one's write, rather than drop the save", async () => {
    await run((db) => db.putSession(session))
    const other = await anotherWriter(file, HOLD_MILLIS, "SELECT 1")
    const { warnings } = await runWarned((db) => db.putSession({ ...session, usedAt: 3 }))
    await other.exited
    expect(warnings).toEqual([])
    expect(await run((db) => db.latest("/rb/a.mdx"))).toEqual(
      Option.some({ ...session, usedAt: 3 }),
    )
  })

  it("opens a new database the other one is making at that moment, and saves into it", async () => {
    nodeFs.mkdirSync(data)
    const other = await anotherWriter(
      file,
      HOLD_MILLIS,
      `PRAGMA application_id = ${SESSIONS_APPLICATION_ID}; ${MIGRATIONS[0]} PRAGMA user_version = 1;`,
    )
    const { warnings } = await runWarned((db) => db.putSession(session))
    await other.exited
    expect(warnings).toEqual([])
    expect(inFile(file)).toEqual([{ id: "s1" }])
  })

  it("switches a database the other one made to WAL once the other's write ends", async () => {
    nodeFs.mkdirSync(data)
    const made = new DatabaseSync(file)
    made.exec(
      `PRAGMA application_id = ${SESSIONS_APPLICATION_ID}; ${MIGRATIONS[0]} PRAGMA user_version = 1;`,
    )
    made.close()
    const other = await anotherWriter(file, HOLD_MILLIS, "SELECT 1")
    const { warnings } = await runWarned((db) => db.putSession(session))
    await other.exited
    expect(warnings).toEqual([])
    expect(inFile(file)).toEqual([{ id: "s1" }])
  })

  it("keeps this run's sessions in memory, and says the file is held, while the other one's lock outlasts the wait to bring its schema up", async () => {
    nodeFs.mkdirSync(data)
    const other = new DatabaseSync(file)
    try {
      other.exec(
        `PRAGMA application_id = ${SESSIONS_APPLICATION_ID}; ${MIGRATIONS[0]} PRAGMA user_version = 1;`,
      )
      other.exec("BEGIN IMMEDIATE")
      expect(await inMemory()).toEqual(Option.some({ file, problem: { _tag: "Held" } }))
      other.exec("ROLLBACK")
    } finally {
      other.close()
    }
    expect(await inMemory()).toEqual(Option.none())
  })
})

describe("a sessions database that refuses a delete", () => {
  it("fails it with its own error and keeps the row and its events, and deletes it once the refusal is gone", async () => {
    await run((db) => db.putSession(session))
    const ran = { session: "s1", block: "deploy", kind: "run", version: 1, at: 1, runbookHash: "h" }
    await run((db) => db.putEvent({ ...ran, fileHashes: {}, payload: Uint8Array.of(1) }))
    const exec = (sql: string) => {
      const other = new DatabaseSync(file)
      other.exec(sql)
      other.close()
    }
    exec("CREATE TRIGGER keep BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'kept'); END")
    expect(await run((db) => Effect.flip(db.deleteSession("s1")))).toMatchObject({
      _tag: "SessionDatabaseError",
    })
    expect(inFile(file)).toHaveLength(1)
    expect(await run((db) => db.events("s1"))).toHaveLength(1)
    exec("DROP TRIGGER keep")
    await run((db) => db.deleteSession("s1"))
    expect(inFile(file)).toEqual([])
  })
})

describe("a sessions database that is damaged", () => {
  async function made() {
    await run((db) => db.putSession(session))
    const filler = new DatabaseSync(file)
    const insert = filler.prepare(
      "INSERT INTO sessions (id, name, runbook, created_at, used_at, trusted, next_sequence) VALUES (?, ?, ?, 1, 1, NULL, 0)",
    )
    for (let i = 0; i < 300; i++)
      insert.run(`filler-${i}`, `filler-${i}`, `/rb/filler-${i}.mdx`.repeat(8))
    filler.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    filler.close()
  }

  const blank = (from: number, to: number) => {
    const handle = nodeFs.openSync(file, "r+")
    nodeFs.writeSync(handle, Buffer.alloc(to - from), 0, to - from, from)
    nodeFs.closeSync(handle)
  }

  const damages: ReadonlyArray<readonly [string, () => void, RegExp]> = [
    ["cut short", () => nodeFs.truncateSync(file, 2 * 4096), /^\w.*page \d/],
    // Page 2 is the root of the sessions table, the first table the schema makes.
    ["with a page overwritten", () => blank(4096, 2 * 4096), /^\w.*page 2/],
    // The file's header is its first 100 bytes, and its schema the rest of page 1.
    ["with its schema overwritten", () => blank(100, 4096), /malformed/],
  ]

  for (const [how, damage, found] of damages)
    it(`leaves one ${how} as it is, and keeps this run's sessions in memory`, async () => {
      await made()
      damage()
      const before = nodeFs.readFileSync(file)

      const saved = { ...session, id: "s2", name: "s2", runbook: "/rb/b.mdx" }
      expect(
        await run((db) => Effect.andThen(db.putSession(saved), db.latest("/rb/b.mdx"))),
      ).toEqual(Option.some(saved))
      expect(nodeFs.readFileSync(file)).toEqual(before)
      expect(await inMemory()).toEqual(
        Option.some({ file, problem: { _tag: "Damaged", found: expect.stringMatching(found) } }),
      )
    })
})
