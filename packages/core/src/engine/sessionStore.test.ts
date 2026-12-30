import { describe, expect, it } from "bun:test"
import { DateTime, Deferred, Effect, Fiber, Logger, Option, Schema } from "effect"
import { TestClock } from "effect/testing"
import {
  BlockId,
  PathOutsideRoot,
  PropError,
  RunbookPath,
  TaskBlocked,
  TaskCancelled,
  TaskError,
  TaskFailed,
  TaskTimedOut,
  PermissionBits,
} from "@runbooks/blocks-core/contract"
import type { DocumentHash, RunbookDocument } from "../document/document.ts"
import { ContentHash } from "../document/contentHash.ts"
import { type FileFact, fileHash } from "../document/files.ts"
import { loadRunbook } from "../document/load.ts"
import { parseRunbook } from "../document/parse.ts"
import { SessionDatabaseError } from "../errors/index.ts"
import { FileSystem } from "../services/FileSystem.ts"
import type { EventRow } from "../services/SessionDatabase.ts"
import { makeTestFileSystem } from "../test-utils/TestFileSystem.ts"
import { type TestCipherOptions, testCiphertext } from "../test-utils/TestSessionCipher.ts"
import {
  makeHold,
  type MemorySessionDatabase,
  memorySessionDatabase,
} from "../test-utils/TestSessionDatabase.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { shapeOf } from "../test-utils/schemaShape.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { TickKey } from "../document/tree.ts"
import {
  GeneratedHash,
  LIMITS,
  type Origin,
  SessionId,
  SessionName,
  SessionsUnreadable,
} from "./protocol.ts"
import {
  MAX_EXPIRED_PER_START,
  MAX_KEPT_SESSIONS,
  MAX_REMEMBERED_HASHES_CHARS,
  MAX_REMEMBERED_RUNBOOKS,
  MAX_SAVED_FILES_CHARS,
  MAX_SAVED_LOG_CHARS,
  MAX_SAVED_LOG_LINES,
  MAX_SAVED_PAYLOAD_CHARS,
  MAX_SAVED_REVIEWED_CHARS,
  MAX_SAVED_PLAN_CHARS,
  MAX_SAVED_REVIEWED_TEXT_CHARS,
  MAX_SESSION_AGE_MILLIS,
  fileHashesOf,
  type LatestSession,
  resumeOf,
  SAVED_SESSION_VERSION,
  SEQUENCE_RESERVE,
  type Saved,
  SavedCredential,
  SavedEarlierChanges,
  SavedEntered,
  type SavedEvent,
  type SavedKind,
  SavedMarkedDone,
  SavedRun,
  SavedValues,
  savedFilesOf,
  SavedOwned,
  savedOwnedOf,
  savedLogOf,
  SavedReview,
  SavedTicks,
  SavedOverview,
  savedReviewIn,
  savedReviewOf,
  savedTicksIn,
  savedTicksOf,
  type SavedSession,
  reviewedOf,
  SessionStore,
  sessionsUnreadable,
} from "./sessionStore.ts"

const RUNBOOK = "/rb/runbook.mdx"
const sessionId = Schema.decodeSync(SessionId)
const sessionName = Schema.decodeSync(SessionName)
const blockId = Schema.decodeSync(BlockId)
const contentHash = Schema.decodeSync(ContentHash)
const hashOf = (digit: string) => contentHash(`sha256:${digit.repeat(64)}`)

const idOf = (n: number) => sessionId(`00000000-0000-7000-8000-${String(n).padStart(12, "0")}`)
const ID = idOf(1)

const withStore = async <A, E>(
  program: Effect.Effect<A, E, SessionStore>,
  options: { readonly database?: MemorySessionDatabase; readonly cipher?: TestCipherOptions } = {},
) => {
  const warnings: string[] = []
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn")
      warnings.push(Array.isArray(message) ? message.join(" ") : String(message))
  })
  const result = await Effect.runPromise(
    program.pipe(
      Effect.provide(testSessionStore(options)),
      Effect.provide(Logger.layer([logger])),
      Effect.provide(TestClock.layer()),
    ),
  )
  return { result, warnings }
}

const resumable = (latest: LatestSession): Option.Option<SavedSession> =>
  latest._tag === "Resumable" ? Option.some(latest.session) : Option.none()

const keep = (createdAt = 0, firstSequence = 0, opener: Origin = "person") =>
  Effect.flatMap(SessionStore, (store) =>
    store.keep({
      id: ID,
      name: sessionName("brave-badger"),
      runbook: RUNBOOK,
      runbookHash: hashOf("a"),
      createdAt,
      firstSequence,
      opener,
    }),
  )

const values = (named: Record<string, string | null>): Saved => ({
  kind: "values",
  payload: { values: named },
})

const LOGGED_AT = DateTime.makeUnsafe(86_400_000)

const DONE: Saved = {
  kind: "run",
  payload: {
    _tag: "Done",
    outcome: "warning",
    outputs: [{ key: "secretUrl", value: "https://out-SECRET", sensitive: true }],
    env: { DEPLOY_TOKEN: "env-SECRET" },
    repository: { path: "/work/repo", remoteUrl: null, branch: "release/1.2" },
    log: { omitted: 3, lines: [{ stream: "stdout", text: "deployed", at: LOGGED_AT }] },
  },
}

const FAILED: Saved = {
  kind: "run",
  payload: {
    _tag: "Failed",
    error: new TaskFailed({ message: "exit 3", exitCode: 3 }),
    log: { omitted: 0, lines: [] },
  },
}

const LOGIN: Saved = {
  kind: "credential",
  payload: {
    provider: "cloud",
    source: "sso",
    identity: {
      principal: "arn:cloud::111:role/Admin",
      kind: "role",
      method: "sso",
      targets: { account: { id: "111", name: "acct-111" }, role: null },
      expiresAt: DateTime.makeUnsafe("2026-12-07T12:00:00Z"),
    },
    values: {
      CLOUD_TOKEN: { value: "tok-SECRET", secret: true, to: ["env"], file: false },
      CLOUD_CREDENTIALS: {
        value: "/state/cloud/credentials.json",
        secret: false,
        to: ["env", "output"],
        file: true,
      },
    },
  },
}

const inClear = (database: MemorySessionDatabase, text: string) =>
  database.events().some((row) => new TextDecoder("latin1").decode(row.payload).includes(text))

const row = (over: Partial<EventRow>): EventRow => ({
  session: ID,
  block: "form",
  kind: "values",
  version: SAVED_SESSION_VERSION,
  at: 0,
  runbookHash: hashOf("a"),
  fileHashes: {},
  payload: testCiphertext('{"values":{}}'),
  ...over,
})

describe("saving a session", () => {
  it("keeps each block's latest state of each kind, encrypted, with the hashes it was saved against", async () => {
    const database = memorySessionDatabase()
    const { result } = await withStore(
      Effect.gen(function* () {
        const saver = yield* keep(7)
        yield* saver.put(blockId("form"), values({ name: "vpc", token: "form-SECRET" }), {})
        yield* saver.put(blockId("deploy"), FAILED, { "deploy.sh": hashOf("b") })
        yield* saver.put(blockId("deploy"), DONE, { "deploy.sh": hashOf("c") })
        yield* saver.put(blockId("cloud"), LOGIN, {})
        yield* saver.put(blockId("form"), values({ name: "vpc-2", token: null }), {})
        return resumable(yield* (yield* SessionStore).latest(RUNBOOK))
      }),
      { database },
    )
    expect(
      database.events().map(({ block, kind, version, runbookHash, fileHashes }) => ({
        block,
        kind,
        version,
        runbookHash,
        fileHashes,
      })),
    ).toEqual([
      { block: "form", kind: "values", version: 2, runbookHash: hashOf("a"), fileHashes: {} },
      {
        block: "deploy",
        kind: "run",
        version: 2,
        runbookHash: hashOf("a"),
        fileHashes: { "deploy.sh": hashOf("c") },
      },
      { block: "cloud", kind: "credential", version: 2, runbookHash: hashOf("a"), fileHashes: {} },
    ])
    for (const secret of ["SECRET", "vpc", "deployed", "sso"])
      expect(inClear(database, secret)).toBe(false)
    expect(Option.map(result, ({ id, createdAt, events }) => ({ id, createdAt, events }))).toEqual(
      Option.some({
        id: ID,
        createdAt: 7,
        events: (
          [
            ["form", values({ name: "vpc-2", token: null })],
            ["deploy", DONE],
            ["cloud", LOGIN],
          ] as const
        ).map(([block, saved]): SavedEvent => ({
          block,
          kind: saved.kind,
          version: 2,
          runbookHash: hashOf("a"),
          fileHashes: block === "deploy" ? { "deploy.sh": hashOf("c") } : {},
          content: { _tag: "Read", saved },
        })),
      }),
    )
  })

  it("keeps the values entered in place of a task's outputs encrypted, and reads them back", async () => {
    const database = memorySessionDatabase()
    const entered: Saved = {
      kind: "entered",
      payload: {
        outputs: {
          mint: {
            token: { value: "typed-SECRET", sensitive: true },
            region: { value: "eu-typed", sensitive: false },
          },
        },
      },
    }
    const { result } = await withStore(
      Effect.gen(function* () {
        const saver = yield* keep(7)
        yield* saver.put(blockId("deploy"), entered, {})
        return resumable(yield* (yield* SessionStore).latest(RUNBOOK))
      }),
      { database },
    )
    expect(database.events().map(({ block, kind }) => ({ block, kind }))).toEqual([
      { block: "deploy", kind: "entered" },
    ])
    for (const secret of ["SECRET", "eu-typed", "mint", "region"])
      expect(inClear(database, secret)).toBe(false)
    expect(Option.map(result, ({ events }) => events.map(({ content }) => content))).toEqual(
      Option.some([{ _tag: "Read", saved: entered }]),
    )
  })

  it("saves the session's row untrusted, used now and reserving its sequences, then its trust, and when and where it closed", async () => {
    const database = memorySessionDatabase()
    const { result } = await withStore(
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000)
        const saver = yield* keep(5, 7)
        const kept = database.sessions()
        yield* saver.trust(hashOf("d"))
        yield* TestClock.setTime(2_000)
        yield* saver.close(12)
        return { kept, latest: resumable(yield* (yield* SessionStore).latest(RUNBOOK)) }
      }),
      { database },
    )
    expect(result.kept).toEqual([
      {
        id: ID,
        name: "brave-badger",
        runbook: RUNBOOK,
        createdAt: 5,
        usedAt: 1_000,
        trusted: Option.none(),
        nextSequence: 7 + SEQUENCE_RESERVE,
        finishedAt: Option.none(),
        launchedFrom: Option.none(),
      },
    ])
    expect(database.sessions()).toEqual([
      {
        id: ID,
        name: "brave-badger",
        runbook: RUNBOOK,
        createdAt: 5,
        usedAt: 2_000,
        trusted: Option.some(hashOf("d")),
        nextSequence: 12,
        finishedAt: Option.none(),
        launchedFrom: Option.none(),
      },
    ])
    expect(
      Option.map(result.latest, ({ usedAt, trusted, nextSequence }) => ({
        usedAt,
        trusted,
        nextSequence,
      })),
    ).toEqual(Option.some({ usedAt: 2_000, trusted: Option.some(hashOf("d")), nextSequence: 12 }))
  })

  it("saves no state where the system cannot encrypt, keeps what it saved before, and keeps the row", async () => {
    const database = memorySessionDatabase()
    await withStore(
      Effect.flatMap(keep(), (saver) => saver.put(blockId("form"), values({ a: "1" }), {})),
      { database },
    )
    const before = database.events()
    expect(before).toHaveLength(1)
    const { result, warnings } = await withStore(
      Effect.gen(function* () {
        const saver = yield* keep()
        const outcomes = [
          yield* saver.put(blockId("form"), values({ token: "form-SECRET" }), {}),
          yield* saver.put(blockId("cloud"), LOGIN, {}),
        ]
        yield* saver.trust(hashOf("d"))
        return { locked: saver.locked(), outcomes }
      }),
      { database, cipher: { available: false } },
    )
    expect(result).toEqual({ locked: true, outcomes: ["locked", "locked"] })
    expect(database.events()).toEqual(before)
    expect(database.sessions().map((session) => session.trusted)).toEqual([
      Option.some(hashOf("d")),
    ])
    expect(warnings).toEqual([
      "This system offers no encryption now, so sessions are saved without their values, runs or credentials.",
    ])
  })

  it("marks a forsaken block with a row that holds nothing, until a save can encrypt again", async () => {
    const database = memorySessionDatabase()
    await withStore(
      Effect.gen(function* () {
        const saver = yield* keep()
        yield* saver.put(blockId("form"), values({ a: "1" }), {})
        yield* saver.put(blockId("deploy"), DONE, {})
      }),
      { database },
    )
    const rows = () =>
      database.events().map(({ block, kind, payload }) => [block, kind, payload.length > 0])
    const latest = Effect.flatMap(SessionStore, (store) => store.latest(RUNBOOK))
    await withStore(
      Effect.flatMap(keep(), (saver) => saver.forsake("form", ["values", "run"])),
      { database, cipher: { available: false } },
    )
    expect(rows()).toEqual([
      ["deploy", "run", true],
      ["", "unsaved", false],
    ])
    const locked = await withStore(latest, { database, cipher: { available: false } })
    expect(Option.getOrUndefined(resumable(locked.result))?.unsaved).toBe(true)
    await withStore(keep(), { database, cipher: { available: false } })
    expect(rows()).toHaveLength(2)

    const open = await withStore(
      Effect.gen(function* () {
        const found = resumable(yield* latest)
        const saver = yield* keep()
        return { found, locked: saver.locked() }
      }),
      { database },
    )
    expect(Option.getOrUndefined(open.result.found)?.unsaved).toBe(true)
    expect(open.result.locked).toBe(false)
    expect(rows()).toEqual([["deploy", "run", true]])
  })

  it("keeps that mark when an agent opens the session, until a person does", async () => {
    const database = memorySessionDatabase()
    const blocks = () => database.events().map(({ block, kind }) => [block, kind])
    await withStore(
      Effect.flatMap(keep(), (saver) => saver.forsake("form", ["values"])),
      { database, cipher: { available: false } },
    )
    await withStore(keep(0, 0, "agent"), { database })
    expect(blocks()).toEqual([["", "unsaved"]])
    await withStore(keep(), { database })
    expect(blocks()).toEqual([])
  })

  it("saves a form's values at the most a form may hold (`LIMITS.maxValuesChars`)", async () => {
    const database = memorySessionDatabase()
    const most = values({ a: "" })
    const payload = {
      values: { a: "x".repeat(LIMITS.maxValuesChars - JSON.stringify(most.payload).length) },
    }
    expect(JSON.stringify(payload).length).toBe(LIMITS.maxValuesChars)
    const { warnings } = await withStore(
      Effect.gen(function* () {
        const saver = yield* keep()
        yield* saver.put(blockId("form"), { kind: "values", payload }, {})
      }),
      { database },
    )
    expect(warnings).toEqual([])
    expect(database.events()).toHaveLength(1)
  })

  it(`does not save a state over ${MAX_SAVED_PAYLOAD_CHARS} characters, and drops the one it replaced`, async () => {
    const database = memorySessionDatabase()
    const { warnings } = await withStore(
      Effect.gen(function* () {
        const saver = yield* keep()
        yield* saver.put(blockId("form"), values({ a: "1" }), {})
        yield* saver.put(blockId("form"), values({ a: "x".repeat(MAX_SAVED_PAYLOAD_CHARS) }), {})
      }),
      { database },
    )
    expect(database.events()).toEqual([])
    expect(warnings).toHaveLength(1)
  })

  it("fails each save a database refuses, for its caller to make again, and logs a read it refuses", async () => {
    const database = memorySessionDatabase()
    for (const call of ["putSession", "putEvent", "deleteEvent", "latest"] as const)
      database.failing.add(call)
    const { result, warnings } = await withStore(
      Effect.gen(function* () {
        const saver = yield* keep()
        const failed = yield* Effect.all([
          Effect.flip(saver.saveRow),
          Effect.flip(saver.put(blockId("form"), values({ a: "1" }), {})),
          Effect.flip(saver.drop(blockId("form"), "values")),
          Effect.flip(saver.review({ files: [] })),
          Effect.flip(saver.trust(hashOf("d"))),
          Effect.flip(saver.finish(1)),
          Effect.flip(saver.rename(sessionName("prod-deploy"))),
          Effect.flip(saver.close(1)),
        ])
        return { failed, latest: yield* (yield* SessionStore).latest(RUNBOOK) }
      }),
      { database },
    )
    expect(result.failed.map(({ _tag, action }) => `${_tag} ${action}`)).toEqual([
      "SessionDatabaseError putSession",
      "SessionDatabaseError putEvent",
      "SessionDatabaseError deleteEvent",
      "SessionDatabaseError putEvent",
      "SessionDatabaseError putSession",
      "SessionDatabaseError putSession",
      "SessionDatabaseError putSession",
      "SessionDatabaseError putSession",
    ])
    expect(result.latest).toEqual({ _tag: "None" })
    // The first is the row for unsaved changes, which opening with encryption takes away.
    expect(warnings).toEqual([
      "The session store could not deleteEvent: disk error",
      "The session store could not latest: disk error",
    ])
  })

  it("saves the session's row the database refused at first once asked again, and then a block's state", async () => {
    const database = memorySessionDatabase()
    database.failing.add("putSession")
    const { result } = await withStore(
      Effect.gen(function* () {
        const saver = yield* keep()
        database.failing.delete("putSession")
        const before = yield* Effect.flip(saver.put(blockId("form"), values({ a: "1" }), {}))
        yield* saver.saveRow
        yield* saver.put(blockId("form"), values({ a: "1" }), {})
        return before
      }),
      { database },
    )
    expect(result).toBeInstanceOf(SessionDatabaseError)
    expect(database.sessions().map(({ id }) => id)).toEqual([ID])
    expect(database.events().map(({ block, kind }) => ({ block, kind }))).toEqual([
      { block: "form", kind: "values" },
    ])
  })

  it("saves when the session finished again when the database refused it once", async () => {
    const database = memorySessionDatabase()
    await withStore(
      Effect.gen(function* () {
        const saver = yield* keep()
        database.failing.add("putSession")
        yield* Effect.exit(saver.finish(1_500))
        database.failing.delete("putSession")
        yield* Effect.exit(saver.finish(1_500))
      }),
      { database },
    )
    expect(database.sessions().map(({ finishedAt }) => finishedAt)).toEqual([Option.some(1_500)])
  })
})

describe("a runbook's remembered trust", () => {
  const runbookPath = Schema.decodeSync(RunbookPath)
  const HASHES: DocumentHash = {
    runbook: hashOf("a"),
    files: { [runbookPath("deploy.sh")]: hashOf("b") },
    combined: hashOf("c"),
  }
  const remembered = (runbook: string) =>
    Effect.flatMap(SessionStore, (store) => store.rememberedTrust(runbook))

  it("reads back the hashes remembered last, and forgets them with the trust each of the runbook's saved sessions holds", async () => {
    const database = memorySessionDatabase()
    const other = "/rb/other.mdx"
    const { result, warnings } = await withStore(
      Effect.gen(function* () {
        const store = yield* SessionStore
        const saver = yield* keep()
        yield* saver.trust(hashOf("c"))
        const before = yield* remembered(RUNBOOK)
        const first = yield* store.rememberTrust(RUNBOOK, { ...HASHES, combined: hashOf("9") })
        const second = yield* store.rememberTrust(RUNBOOK, HASHES)
        yield* store.rememberTrust(other, HASHES)
        const after = yield* remembered(RUNBOOK)
        yield* store.forgetTrust(RUNBOOK)
        const trusted = Option.flatMap(
          resumable(yield* store.latest(RUNBOOK)),
          (found) => found.trusted,
        )
        return {
          before,
          remembered: [first, second],
          after,
          forgotten: yield* remembered(RUNBOOK),
          other: yield* remembered(other),
          trusted,
        }
      }),
      { database },
    )
    expect(result).toEqual({
      before: Option.none(),
      remembered: [true, true],
      after: Option.some(HASHES),
      forgotten: Option.none(),
      other: Option.some(HASHES),
      trusted: Option.none(),
    })
    expect(warnings).toEqual([])
  })

  it(`remembers the ${MAX_REMEMBERED_RUNBOOKS} runbooks chosen last, and forgets the one chosen longest ago`, async () => {
    const database = memorySessionDatabase()
    await withStore(
      Effect.gen(function* () {
        const store = yield* SessionStore
        for (let n = 0; n <= MAX_REMEMBERED_RUNBOOKS; n += 1) {
          yield* TestClock.setTime(n * 1_000)
          yield* store.rememberTrust(`/rb/${n}.mdx`, HASHES)
        }
      }),
      { database },
    )
    const kept = database.rememberedTrust().map(({ runbook }) => runbook)
    expect(kept).toHaveLength(MAX_REMEMBERED_RUNBOOKS)
    expect(kept).not.toContain("/rb/0.mdx")
    expect(kept).toContain(`/rb/${MAX_REMEMBERED_RUNBOOKS}.mdx`)
  })

  it("trusts nothing for hashes it can't read, says so, and reads none while the database can't say", async () => {
    const database = memorySessionDatabase()
    const long = { [runbookPath("x".repeat(MAX_REMEMBERED_HASHES_CHARS))]: hashOf("b") }
    const rows = {
      "/rb/not-json.mdx": "{",
      "/rb/no-hash.mdx": JSON.stringify({ ...HASHES, combined: "sha256:nope" }),
      "/rb/long.mdx": JSON.stringify({ ...HASHES, files: long }),
    }
    for (const [runbook, hashes] of Object.entries(rows))
      database.putRememberedTrust({ runbook, hashes, at: 0 })
    const { result, warnings } = await withStore(
      Effect.gen(function* () {
        const read = yield* Effect.forEach(Object.keys(rows), remembered)
        database.failing.add("rememberedTrust")
        return [...read, yield* remembered(RUNBOOK)]
      }),
      { database },
    )
    expect(result).toEqual([Option.none(), Option.none(), Option.none(), Option.none()])
    expect(warnings).toEqual([
      ...Object.keys(rows).map(
        (runbook) =>
          `The trust remembered for ${runbook} could not be read, so it trusts nothing: opening the runbook asks again.`,
      ),
      "The session store could not rememberedTrust: disk error",
    ])
  })

  it(`remembers nothing over ${MAX_REMEMBERED_HASHES_CHARS} characters, or that the database refuses, and says so`, async () => {
    const database = memorySessionDatabase()
    const files = { [runbookPath("x".repeat(MAX_REMEMBERED_HASHES_CHARS))]: hashOf("b") }
    const { result, warnings } = await withStore(
      Effect.gen(function* () {
        const store = yield* SessionStore
        const long = yield* store.rememberTrust(RUNBOOK, { ...HASHES, files })
        database.failing.add("putRememberedTrust")
        const refused = yield* store.rememberTrust(RUNBOOK, HASHES)
        database.failing.add("forgetTrust")
        const forget = yield* Effect.flip(store.forgetTrust(RUNBOOK))
        return { long, refused, forget: `${forget._tag} ${forget.action}` }
      }),
      { database },
    )
    expect(result).toEqual({
      long: false,
      refused: false,
      forget: "SessionDatabaseError forgetTrust",
    })
    expect(database.rememberedTrust()).toEqual([])
    expect(warnings).toEqual([
      expect.stringMatching(
        new RegExp(
          `^The trust in ${RUNBOOK} was not remembered: its hashes' \\d+ characters are over the ${MAX_REMEMBERED_HASHES_CHARS} remembered trust may hold\\.$`,
        ),
      ),
      "The session store could not putRememberedTrust: disk error",
    ])
  })

  it("saves a session untrusted, and each later save of its row too, though the database refused that save", async () => {
    const database = memorySessionDatabase()
    const trustOf = () => database.sessions().map(({ trusted }) => trusted)
    const { result } = await withStore(
      Effect.gen(function* () {
        const saver = yield* keep()
        yield* saver.trust(hashOf("d"))
        const trusted = trustOf()
        yield* saver.untrust
        const untrusted = trustOf()
        yield* saver.trust(hashOf("d"))
        database.refuseSession(() => true)
        const refused = yield* Effect.flip(saver.untrust)
        yield* saver.close(12)
        return { trusted, untrusted, refused: refused._tag, closed: trustOf() }
      }),
      { database },
    )
    expect(result).toEqual({
      trusted: [Option.some(hashOf("d"))],
      untrusted: [Option.none()],
      refused: "SessionDatabaseError",
      closed: [Option.none()],
    })
  })
})

describe("a session's name", () => {
  it("saves a new name, and the next open resumes the session by it", async () => {
    const database = memorySessionDatabase()
    const { result } = await withStore(
      Effect.gen(function* () {
        const saver = yield* keep()
        yield* saver.rename(sessionName("prod-deploy"))
        yield* saver.close(3)
        return resumable(yield* (yield* SessionStore).latest(RUNBOOK))
      }),
      { database },
    )
    expect(database.sessions().map(({ name }) => name)).toEqual(["prod-deploy"])
    expect(Option.map(result, ({ name }) => name)).toEqual(Option.some(sessionName("prod-deploy")))
  })

  it("fails a new name the database refuses, keeping the saved one, so its later saves still go in", async () => {
    const database = memorySessionDatabase()
    const { result, warnings } = await withStore(
      Effect.gen(function* () {
        const store = yield* SessionStore
        yield* store.keep({
          id: idOf(2),
          name: sessionName("prod-deploy"),
          runbook: "/rb/other.mdx",
          runbookHash: hashOf("a"),
          createdAt: 0,
          firstSequence: 0,
          opener: "person",
        })
        const saver = yield* keep()
        const refused = yield* Effect.flip(saver.rename(sessionName("prod-deploy")))
        yield* saver.trust(hashOf("d"))
        return { refused, latest: resumable(yield* store.latest(RUNBOOK)) }
      }),
      { database },
    )
    expect(result.refused).toBeInstanceOf(SessionDatabaseError)
    expect(warnings).toEqual([])
    expect(Option.map(result.latest, ({ name, trusted }) => ({ name, trusted }))).toEqual(
      Option.some({ name: sessionName("brave-badger"), trusted: Option.some(hashOf("d")) }),
    )
  })

  it("keeps a rename made while the save of the trust waits, and the trust", async () => {
    const database = memorySessionDatabase()
    const saving = makeHold()
    await withStore(
      Effect.gen(function* () {
        const saver = yield* keep()
        database.holding.set("putSession", saving)
        const trusting = yield* Effect.forkChild(saver.trust(hashOf("d")))
        yield* Deferred.await(saving.reached)
        database.holding.delete("putSession")
        const renaming = yield* Effect.forkChild(saver.rename(sessionName("prod-deploy")), {
          startImmediately: true,
        })
        yield* Deferred.succeed(saving.release, undefined)
        yield* Fiber.join(trusting)
        yield* Fiber.join(renaming)
      }),
      { database },
    )
    expect(database.sessions().map(({ name, trusted }) => ({ name, trusted }))).toEqual([
      { name: "prod-deploy", trusted: Option.some(hashOf("d")) },
    ])
  })

  it("says which names saved sessions have, and none when the database can't say", async () => {
    const database = memorySessionDatabase()
    const { result, warnings } = await withStore(
      Effect.gen(function* () {
        const store = yield* SessionStore
        yield* keep()
        const taken = yield* store.namesTaken(["brave-badger", "calm-cedar"])
        database.failing.add("namesTaken")
        return { taken, unknown: yield* store.namesTaken(["brave-badger"]) }
      }),
      { database },
    )
    expect(result).toEqual({ taken: ["brave-badger"], unknown: [] })
    expect(warnings).toHaveLength(1)
  })
})

describe("the saved sessions", () => {
  const keepAs = (n: number, runbook = RUNBOOK, launchedFrom?: string) =>
    Effect.flatMap(SessionStore, (store) =>
      store.keep({
        id: idOf(n),
        name: sessionName(`session-${n}`),
        runbook,
        runbookHash: hashOf("a"),
        createdAt: n,
        firstSequence: 0,
        opener: "person",
        ...(launchedFrom === undefined ? {} : { launchedFrom: Option.some(launchedFrom) }),
      }),
    )

  it("finds the session a launch resumes: the latest launched from its folder, or the latest of all with none", async () => {
    const database = memorySessionDatabase()
    const { result } = await withStore(
      Effect.gen(function* () {
        const store = yield* SessionStore
        const idOfRow = Option.map(({ id }: { readonly id: SessionId }) => id)
        const ask = (folder?: string) =>
          Effect.map(store.lastLaunched(Option.fromUndefinedOr(folder)), idOfRow)
        const empty = yield* ask()
        yield* TestClock.setTime(1_000)
        yield* keepAs(1, RUNBOOK, "/work/infra")
        yield* TestClock.setTime(2_000)
        yield* keepAs(2, "/rb/other.mdx", "/work/infra")
        yield* TestClock.setTime(3_000)
        yield* keepAs(3, RUNBOOK, "/work/app")
        yield* TestClock.setTime(4_000)
        yield* keepAs(4)
        const found = {
          empty,
          infra: yield* ask("/work/infra"),
          app: yield* ask("/work/app"),
          nowhere: yield* ask("/work"),
          latest: yield* ask(),
          read: Option.map(yield* store.saved(idOf(2)), ({ launchedFrom }) => launchedFrom),
        }
        yield* store.keep({
          id: "../elsewhere" as SessionId,
          name: sessionName("elsewhere"),
          runbook: RUNBOOK,
          runbookHash: hashOf("a"),
          createdAt: 0,
          firstSequence: 0,
          opener: "person",
          launchedFrom: Option.some("/work/odd"),
        })
        return { ...found, odd: yield* ask("/work/odd") }
      }),
      { database },
    )
    expect(result).toEqual({
      empty: Option.none(),
      infra: Option.some(idOf(2)),
      app: Option.some(idOf(3)),
      nowhere: Option.none(),
      latest: Option.some(idOf(4)),
      read: Option.some(Option.some("/work/infra")),
      odd: Option.none(),
    })
    expect(
      database.sessions().map(({ launchedFrom }) => Option.getOrUndefined(launchedFrom)),
    ).toEqual(["/work/infra", "/work/infra", "/work/app", undefined, "/work/odd"])
  })

  it.each([
    ["v0.35.0", "01a2a397-4fff-7c46-872c-ab527aa3d50b"],
    ["v0.36.0-beta.1", "01a25d3f-ec00-75bd-a93d-127a8275e60b"],
  ])("lists and resumes one whose id is as %s makes them", async (_release, made) => {
    const { result } = await withStore(
      Effect.gen(function* () {
        const store = yield* SessionStore
        yield* store.keep({
          id: made as SessionId,
          name: sessionName("brave-badger"),
          runbook: RUNBOOK,
          runbookHash: hashOf("a"),
          createdAt: 0,
          firstSequence: 0,
          opener: "person",
        })
        const { rows } = yield* store.list(10)
        return {
          listed: rows.map(({ id }) => id),
          resumed: resumable(yield* store.latest(RUNBOOK)),
        }
      }),
    )
    expect(result).toMatchObject({ listed: [made], resumed: Option.some({ id: made }) })
  })

  it("lists one whose name no session may have by its id", async () => {
    const { result } = await withStore(
      Effect.gen(function* () {
        const store = yield* SessionStore
        yield* store.keep({
          id: ID,
          name: "Prod deploy" as SessionName,
          runbook: RUNBOOK,
          runbookHash: hashOf("a"),
          createdAt: 0,
          firstSequence: 0,
          opener: "person",
        })
        return yield* store.list(10)
      }),
    )
    expect(result.rows.map(({ name }) => name)).toEqual([sessionName(ID)])
  })

  it("lists every runbook's, the most recently used first, up to a limit, saying whether there are more", async () => {
    const database = memorySessionDatabase()
    const { result } = await withStore(
      Effect.gen(function* () {
        const store = yield* SessionStore
        yield* TestClock.setTime(1_000)
        yield* keepAs(1)
        yield* TestClock.setTime(2_000)
        yield* (yield* keepAs(2, "/rb/other.mdx")).finish(2_500)
        yield* TestClock.setTime(3_000)
        yield* keepAs(3)
        const page = yield* store.list(2)
        yield* store.keep({
          id: "../elsewhere" as SessionId,
          name: sessionName("elsewhere"),
          runbook: RUNBOOK,
          runbookHash: hashOf("a"),
          createdAt: 0,
          firstSequence: 0,
          opener: "person",
        })
        return { page, all: yield* store.list(10), two: yield* store.list(2) }
      }),
      { database },
    )
    expect(result.all).toEqual({
      rows: [
        {
          id: idOf(3),
          name: sessionName("session-3"),
          runbook: RUNBOOK,
          createdAt: 3,
          usedAt: 3_000,
          finishedAt: Option.none(),
        },
        {
          id: idOf(2),
          name: sessionName("session-2"),
          runbook: "/rb/other.mdx",
          createdAt: 2,
          usedAt: 2_000,
          finishedAt: Option.some(2_500),
        },
        {
          id: idOf(1),
          name: sessionName("session-1"),
          runbook: RUNBOOK,
          createdAt: 1,
          usedAt: 1_000,
          finishedAt: Option.none(),
        },
      ],
      more: false,
    })
    expect(result.page.rows.map(({ id }) => id)).toEqual([idOf(3), idOf(2)])
    expect(result.page.more).toBe(true)
    expect(result.two.rows.map(({ id }) => id)).toEqual([idOf(3), idOf(2)])
    expect(result.two.more).toBe(true)
  })

  it("finds one by its id, and reads a finished one to resume, which stays finished as it is kept again", async () => {
    const database = memorySessionDatabase()
    const { result } = await withStore(
      Effect.gen(function* () {
        const store = yield* SessionStore
        const saver = yield* keepAs(1)
        yield* saver.put(blockId("form"), values({ a: "1" }), {})
        yield* saver.finish(1_500)
        const found = yield* store.find(idOf(1))
        const saved = yield* store.saved(idOf(1))
        yield* store.keep({
          id: idOf(1),
          name: sessionName("session-1"),
          runbook: RUNBOOK,
          runbookHash: hashOf("a"),
          createdAt: 1,
          firstSequence: 0,
          opener: "person",
          finishedAt: Option.some(1_500),
        })
        return {
          found,
          saved,
          missing: { find: yield* store.find(idOf(9)), saved: yield* store.saved(idOf(9)) },
          latest: yield* store.latest(RUNBOOK),
        }
      }),
      { database },
    )
    expect(Option.map(result.found, ({ name, finishedAt }) => ({ name, finishedAt }))).toEqual(
      Option.some({ name: sessionName("session-1"), finishedAt: Option.some(1_500) }),
    )
    expect(
      Option.map(result.saved, ({ id, finishedAt, events }) => ({
        id,
        finishedAt,
        events: events.map(({ block }) => block),
      })),
    ).toEqual(
      Option.some({ id: idOf(1), finishedAt: Option.some(1_500), events: [blockId("form")] }),
    )
    expect(result.missing).toEqual({ find: Option.none(), saved: Option.none() })
    expect(result.latest).toEqual({ _tag: "Finished", at: 1_500, name: sessionName("session-1") })
  })

  it("fails to list, find or read one when the database can't say, rather than giving none", async () => {
    const database = memorySessionDatabase()
    const { result } = await withStore(
      Effect.gen(function* () {
        const store = yield* SessionStore
        yield* keepAs(1)
        database.failing.add("recent")
        database.failing.add("session")
        return yield* Effect.all([
          Effect.flip(store.list(10)),
          Effect.flip(store.find(idOf(1))),
          Effect.flip(store.saved(idOf(1))),
        ])
      }),
      { database },
    )
    expect(result.map(({ _tag, action }) => `${_tag} ${action}`)).toEqual([
      "SessionDatabaseError recent",
      "SessionDatabaseError session",
      "SessionDatabaseError session",
    ])
  })

  it("says what the database could not do, and why, as the error a command passes on", () => {
    const told = (cause: unknown) =>
      sessionsUnreadable(new SessionDatabaseError({ action: "list the sessions", cause }))
    expect(told(new Error("disk I/O error"))).toEqual(
      new SessionsUnreadable({
        message: "The session store could not list the sessions: disk I/O error",
      }),
    )
    expect(told("locked").message).toBe("The session store could not list the sessions: locked")
  })
})

describe("a finished session", () => {
  const keepAs = (n: number) =>
    Effect.flatMap(SessionStore, (store) =>
      store.keep({
        id: idOf(n),
        name: sessionName(`session-${n}`),
        runbook: RUNBOOK,
        runbookHash: hashOf("a"),
        createdAt: 0,
        firstSequence: 0,
        opener: "person",
      }),
    )
  const latest = Effect.flatMap(SessionStore, (store) => store.latest(RUNBOOK))

  it("saves when it finished, once, through its close, and its next open resumes nothing and is told when", async () => {
    const database = memorySessionDatabase()
    const { result } = await withStore(
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000)
        const saver = yield* keep()
        yield* saver.put(blockId("form"), values({ a: "1" }), {})
        yield* saver.finish(1_500)
        yield* saver.finish(1_800)
        yield* TestClock.setTime(2_000)
        yield* saver.close(12)
        return yield* latest
      }),
      { database },
    )
    expect(database.sessions().map(({ usedAt, finishedAt }) => ({ usedAt, finishedAt }))).toEqual([
      { usedAt: 2_000, finishedAt: Option.some(1_500) },
    ])
    expect(result).toEqual({ _tag: "Finished", at: 1_500, name: sessionName("brave-badger") })
  })

  it("leaves an unfinished session to resume, and only the most recently used one counts", async () => {
    const { result } = await withStore(
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000)
        const unfinished = yield* keepAs(1)
        const before = resumable(yield* latest)
        yield* TestClock.setTime(2_000)
        yield* (yield* keepAs(2)).finish(2_500)
        const afterFinish = yield* latest
        yield* TestClock.setTime(3_000)
        yield* unfinished.close(1)
        return { before, afterFinish, afterUse: resumable(yield* latest) }
      }),
    )
    expect(Option.map(result.before, ({ id }) => id)).toEqual(Option.some(idOf(1)))
    expect(result.afterFinish).toEqual({
      _tag: "Finished",
      at: 2_500,
      name: sessionName("session-2"),
    })
    expect(Option.map(result.afterUse, ({ id }) => id)).toEqual(Option.some(idOf(1)))
  })

  it("resumes a newer session, not Finished, when a finished one closes after it opened", async () => {
    const { result } = await withStore(
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000)
        const finished = yield* keepAs(1)
        yield* finished.finish(1_500)
        yield* TestClock.setTime(2_000)
        yield* keepAs(2)
        yield* TestClock.setTime(3_000)
        yield* finished.close(1)
        return yield* latest
      }),
    )
    expect(result._tag).toBe("Resumable")
    expect(Option.map(resumable(result), ({ id }) => id)).toEqual(Option.some(idOf(2)))
  })
})

describe("the saved-state budgets", () => {
  it("leave the plan, log, files and findings half of a saved state, and the reviewed files' paths and texts within it", () => {
    expect(
      MAX_SAVED_PLAN_CHARS + MAX_SAVED_LOG_CHARS + MAX_SAVED_FILES_CHARS + LIMITS.maxFindingsChars,
    ).toBeLessThanOrEqual(MAX_SAVED_PAYLOAD_CHARS / 2)
    expect(MAX_SAVED_REVIEWED_CHARS + MAX_SAVED_REVIEWED_TEXT_CHARS).toBeLessThanOrEqual(
      MAX_SAVED_PAYLOAD_CHARS,
    )
  })

  it("keep a run's log in 128 lines of the longest a log line may be, and in no fewer characters than are saved", () => {
    expect<number>(LIMITS.maxRunLogChars).toBe(128 * LIMITS.maxLogLineLength)
    expect(LIMITS.maxRunLogChars).toBeGreaterThanOrEqual(MAX_SAVED_LOG_CHARS)
  })
})

describe("the saved state's schemas", () => {
  const SCHEMAS: { readonly [kind in SavedKind]: Schema.Top } = {
    values: SavedValues,
    entered: SavedEntered,
    markedDone: SavedMarkedDone,
    run: SavedRun,
    owned: SavedOwned,
    credential: SavedCredential,
    review: SavedReview,
    ticks: SavedTicks,
    earlierChanges: SavedEarlierChanges,
    overview: SavedOverview,
  }
  const SHAPES: Readonly<Record<number, { readonly [kind in SavedKind]: string }>> = {
    2: {
      values: "5d5d13e1b2d2b79e",
      entered: "5d894f8721d4677c",
      markedDone: "1ff7f89240b7ae65",
      run: "b89b7a9e922d78fa",
      owned: "5f578dc48c3ebbc2",
      credential: "433cc53705507ce9",
      review: "b7afed120cf31e3f",
      ticks: "18b11b6ff0410685",
      earlierChanges: "daa343304781a09d",
      overview: "2dab718181cf804d",
    },
  }

  it("match the shapes listed for SAVED_SESSION_VERSION: a change to one is listed with a new version, or as an addition an older save reads the same", () => {
    expect(Object.hasOwn(SHAPES, SAVED_SESSION_VERSION)).toBe(true)
    expect(
      Object.fromEntries(Object.entries(SCHEMAS).map(([kind, schema]) => [kind, shapeOf(schema)])),
    ).toEqual(SHAPES[SAVED_SESSION_VERSION]!)
  })
})

describe("the rows version 2 saved", () => {
  interface Golden {
    readonly title: string
    readonly json: string
    readonly run?: SavedRun
  }

  const UNCHECKED = { disableChecks: true } as const
  const LONG = "x".repeat(20_000)
  const AT = '"at":"1970-01-02T00:00:00.000Z"'
  const DATES = new Set(["at", "expiresAt"])
  const parsed = (json: string): unknown =>
    JSON.parse(json, (key, value: unknown) =>
      DATES.has(key) && typeof value === "string" ? DateTime.makeUnsafe(value) : value,
    )
  const EXIT_CODES = [
    0, 1, 2, 126, 127, 128, 130, 137, 143, 255, 256, -1, -128, 2_147_483_647, -2_147_483_648,
    9_007_199_254_740_991, -9_007_199_254_740_991,
  ]
  const CREDENTIAL_KINDS = [
    "notConfigured",
    "unsupportedProtocolVersion",
    "invalidParams",
    "notSignedIn",
    "expired",
    "pinMismatch",
    "requirementNotMet",
    "accessDenied",
    "interactionRequired",
    "cancelled",
    "timedOut",
    "network",
    "tlsError",
    "toolMissing",
    "internal",
    "providerFailed",
    "unknown",
  ] as const
  const IDENTITY_KINDS = ["user", "guest", "servicePrincipal", "serviceAccount", "role"]
  const JSONS = [
    "null",
    '"text"',
    "0",
    "-1.5",
    "true",
    "false",
    "[]",
    "{}",
    '{"a":{"b":[1,{"c":null}]}}',
  ]
  const FOUND_IN = JSON.stringify(Array.from({ length: 10 }, (_, n) => String(n).padStart(32, "f")))
  const WARNINGS = JSON.stringify(
    Array.from({ length: 10 }, (_, n) => ({ message: `warning ${n}` })),
  )

  const state = (tag: string): Golden => ({ title: `${tag} alone`, json: `{"_tag":"${tag}"}` })
  const done = (title: string, extra: string): Golden => ({
    title: `Done with ${title}`,
    json: `{"_tag":"Done","outcome":"success","outputs":[],"env":{},"repository":null,"log":{"omitted":0,"lines":[]}${extra}}`,
  })
  const failed = (title: string, error: string, caught: TaskError): Golden => ({
    title: `Failed with ${title}`,
    json: `{"_tag":"Failed","error":${error},"log":{"omitted":0,"lines":[]}}`,
    run: { _tag: "Failed", error: caught, log: { omitted: 0, lines: [] } },
  })
  const files = (count: number) =>
    Array.from({ length: count }, (_, n) => `{"path":"/work/${n}","change":"created"}`).join(",")

  const GOLDEN: { readonly [kind in SavedKind]: ReadonlyArray<Golden> } = {
    values: [
      { title: "no values", json: '{"values":{}}' },
      {
        title: "each kind of value, an empty one and null",
        json: '{"values":{"":"","blank":"","null":null,"text":"two\\nlines, \\"quoted\\", a \\\\, \\u00e9, \\ud83d\\ude00 and 文","zero":0,"negative":-42,"fraction":0.5,"largest":9007199254740991,"smallest":-9007199254740991,"yes":true,"no":false,"none":[],"mixed":["a",1,true,[2],{"k":"v"}],"empty":{},"nested":{"a":{"b":[{"c":"d"}]}}}}',
      },
      {
        title: "arrays nested as deep as a value may be",
        json: `{"values":{"deep":${"[".repeat(32)}"x"${"]".repeat(32)}}}`,
      },
      {
        title: "objects nested as deep as a value may be",
        json: `{"values":{"deep":${'{"k":'.repeat(32)}"x"${"}".repeat(32)}}}`,
      },
      {
        title: "parts and unedited names, empty and long",
        json: `{"values":{"a":"1"},"parts":{"a":{"x":"1","y":"","z":"${LONG}"},"":{}},"unedited":["a","","${LONG}"]}`,
      },
      { title: "empty parts and unedited", json: '{"values":{},"parts":{},"unedited":[]}' },
      {
        title: "the values last submitted beside later ones",
        json: '{"values":{"a":"2"},"submitted":{"values":{"a":"1","b":null},"parts":{"a":{"x":"1"}},"unedited":["b"],"prefilled":["a"]}}',
      },
      {
        title: "the names of the prefilled links that hold a part",
        json: '{"values":{"a":"{{ .outputs.b.c }}"},"parts":{"a":{"outputs.b.c":"d"}},"prefilled":["a"]}',
      },
      {
        title: "a name and a value of 20,000 characters",
        json: `{"values":{"${LONG}":"${LONG}"}}`,
      },
      {
        title: "as many characters as a saved state may hold",
        json: `{"values":{"a":"${"x".repeat(1_048_576 - '{"values":{"a":""}}'.length)}"}}`,
      },
    ],
    entered: [
      { title: "no outputs", json: '{"outputs":{}}' },
      {
        title: "a block with none, and values sensitive, plain, empty and unnamed",
        json: '{"outputs":{"empty":{},"mint":{"token":{"value":"typed","sensitive":true},"region":{"value":"","sensitive":false},"":{"value":"x","sensitive":false}},"":{}}}',
      },
      {
        title: "names and a value of 20,000 characters",
        json: `{"outputs":{"${LONG}":{"${LONG}":{"value":"${LONG}","sensitive":true}}}}`,
      },
    ],
    markedDone: [{ title: "the mark", json: "{}" }],
    run: [
      state("Submitted"),
      state("ResetAfterSubmit"),
      state("Running"),
      state("Reset"),
      {
        title: "Reset with files of each change, the truncation and what it wrote",
        json: '{"_tag":"Reset","files":[{"path":"/a","change":"created"},{"path":"C:\\\\b","change":"modified"},{"path":"\\\\\\\\host\\\\c","change":"deleted"}],"filesTruncated":true,"written":{"output":"","digest":""}}',
      },
      { title: "Reset with files alone", json: '{"_tag":"Reset","files":[]}' },
      { title: "Reset with the truncation alone", json: '{"_tag":"Reset","filesTruncated":true}' },
      {
        title: "Reset with what it wrote alone, 20,000 characters of it",
        json: `{"_tag":"Reset","written":{"output":"${LONG}","digest":"${LONG}"}}`,
      },
      done("only what it needs", ""),
      ...EXIT_CODES.map((code) => done(`exit code ${code}`, `,"exitCode":${code}`)),
      ...JSONS.map((findings, n) =>
        done(
          `findings ${findings} and plan ${JSONS[(n + 1) % JSONS.length]}`,
          `,"findings":${findings},"plan":${JSONS[(n + 1) % JSONS.length]}`,
        ),
      ),
      {
        title: "Done with a warning, everything optional set, and each date",
        json: `{"_tag":"Done","outcome":"warning","exitCode":130,"outputs":[{"key":"secretUrl","value":"https://out-SECRET","sensitive":true},{"key":"","value":"","sensitive":false}],"env":{"DEPLOY_TOKEN":"env-SECRET","":""},"repository":{"path":"/work/repo","remoteUrl":"https://example.com/org/repo.git","branch":"release/1.2"},"log":{"omitted":9007199254740991,"lines":[{"stream":"stdout","text":"deployed",${AT}},{"stream":"stderr","text":"","at":"2026-12-07T12:00:00.000Z"},{"stream":"stdout","text":"last","at":"9999-12-31T23:59:59.999Z"}]},"findings":{"a":[1,null,"b"]},"plan":[{"step":1}],"files":[{"path":"/work/a.tf","change":"created"},{"path":"C:\\\\work\\\\b.tf","change":"modified"},{"path":"/work/c.tf","change":"deleted"}],"filesTruncated":true,"written":{"output":"o","digest":"d"}}`,
      },
      {
        title: "Done with a warning of something optional only",
        json: '{"_tag":"Done","outcome":"warning","optional":true,"outputs":[],"env":{},"repository":null,"log":{"omitted":0,"lines":[]}}',
      },
      {
        title: "Done with a repository of no remote and no branch",
        json: '{"_tag":"Done","outcome":"success","outputs":[],"env":{},"repository":{"path":"/r","remoteUrl":null},"log":{"omitted":0,"lines":[]}}',
      },
      {
        title: "Done with a repository of empty strings",
        json: '{"_tag":"Done","outcome":"success","outputs":[],"env":{},"repository":{"path":"","remoteUrl":"","branch":""},"log":{"omitted":0,"lines":[]}}',
      },
      {
        title: "Done with outputs, an environment and a repository of 20,000 characters",
        json: `{"_tag":"Done","outcome":"success","outputs":[{"key":"${LONG}","value":"${LONG}","sensitive":true}],"env":{"${LONG}":"${LONG}"},"repository":{"path":"${LONG}","remoteUrl":"${LONG}","branch":"${LONG}"},"log":{"omitted":0,"lines":[]},"written":{"output":"${LONG}","digest":"${LONG}"}}`,
      },
      done(
        "the longest findings and plan a saved state keeps",
        `,"findings":"${"f".repeat(65_536)}","plan":"${"p".repeat(262_144)}"`,
      ),
      done("the most files a run lists", `,"files":[${files(10_000)}]`),
      {
        title: "Done with 500 lines of log",
        json: `{"_tag":"Done","outcome":"success","outputs":[],"env":{},"repository":null,"log":{"omitted":0,"lines":[${Array.from({ length: 500 }, (_, n) => `{"stream":"${n % 2 === 0 ? "stdout" : "stderr"}","text":"line ${n}",${AT}}`).join(",")}]}}`,
      },
      {
        title: "Done with the longest log lines a saved log keeps",
        json: `{"_tag":"Done","outcome":"success","outputs":[],"env":{},"repository":null,"log":{"omitted":0,"lines":[${Array.from({ length: 4 }, () => `{"stream":"stdout","text":"${"l".repeat(16_384)}",${AT}}`).join(",")}]}}`,
      },
      failed(
        "a task that failed with no exit code",
        '{"_tag":"TaskFailed","message":""}',
        new TaskFailed({ message: "" }, UNCHECKED),
      ),
      failed(
        "a task whose failure is what its run found",
        '{"_tag":"TaskFailed","message":"m","verdict":true}',
        new TaskFailed({ message: "m", verdict: true }, UNCHECKED),
      ),
      ...EXIT_CODES.map((exitCode) =>
        failed(
          `a task that exited ${exitCode}`,
          `{"_tag":"TaskFailed","message":"exit ${exitCode}","exitCode":${exitCode}}`,
          new TaskFailed({ message: `exit ${exitCode}`, exitCode }, UNCHECKED),
        ),
      ),
      ...CREDENTIAL_KINDS.map((kind) =>
        failed(
          `a ${kind} credential`,
          `{"_tag":"TaskFailed","message":"m","credential":{"block":"cloud","kind":"${kind}"}}`,
          new TaskFailed(
            { message: "m", credential: { block: blockId("cloud"), kind } },
            UNCHECKED,
          ),
        ),
      ),
      failed(
        "a task that failed with a message, an exit code and a credential of 20,000 characters",
        `{"_tag":"TaskFailed","message":"${LONG}","exitCode":130,"credential":{"block":"${"b".repeat(20_000)}","kind":"expired"}}`,
        new TaskFailed(
          {
            message: LONG,
            exitCode: 130,
            credential: { block: blockId("b".repeat(20_000)), kind: "expired" },
          },
          UNCHECKED,
        ),
      ),
      failed(
        "a task blocked by none",
        '{"_tag":"TaskBlocked","by":[]}',
        new TaskBlocked({ by: [] }, UNCHECKED),
      ),
      failed(
        "a task blocked by two",
        '{"_tag":"TaskBlocked","by":["a","b_c"]}',
        new TaskBlocked({ by: [blockId("a"), blockId("b_c")] }, UNCHECKED),
      ),
      failed("a cancelled task", '{"_tag":"TaskCancelled"}', new TaskCancelled({}, UNCHECKED)),
      failed(
        "a task timed out at once",
        '{"_tag":"TaskTimedOut","afterMillis":0}',
        new TaskTimedOut({ afterMillis: 0 }, UNCHECKED),
      ),
      failed(
        "a task timed out after the most milliseconds",
        '{"_tag":"TaskTimedOut","afterMillis":9007199254740991}',
        new TaskTimedOut({ afterMillis: 9_007_199_254_740_991 }, UNCHECKED),
      ),
      ...(["runbook", "working", "generated", "repository"] as const).map((root) =>
        failed(
          `a path outside the ${root} root`,
          `{"_tag":"PathOutsideRoot","root":"${root}","path":"${LONG}","message":"${LONG}"}`,
          new PathOutsideRoot({ root, path: LONG, message: LONG }, UNCHECKED),
        ),
      ),
      failed(
        "a prop error with no place",
        '{"_tag":"PropError","prop":"","message":""}',
        new PropError({ prop: "", message: "" }, UNCHECKED),
      ),
      failed(
        "a prop error at the first place of an unnamed file",
        '{"_tag":"PropError","prop":"p","message":"m","at":{"file":"","line":1,"column":1}}',
        new PropError({ prop: "p", message: "m", at: { file: "", line: 1, column: 1 } }, UNCHECKED),
      ),
      failed(
        "a prop error at the last place of a file named in 20,000 characters",
        `{"_tag":"PropError","prop":"${LONG}","message":"${LONG}","at":{"file":"${LONG}","line":9007199254740991,"column":9007199254740991}}`,
        new PropError(
          {
            prop: LONG,
            message: LONG,
            at: { file: LONG, line: 9_007_199_254_740_991, column: 9_007_199_254_740_991 },
          },
          UNCHECKED,
        ),
      ),
      {
        title: "Failed with everything optional set",
        json: `{"_tag":"Failed","error":{"_tag":"TaskFailed","message":"exit 130","exitCode":130},"kept":[{"key":"k","value":"v","sensitive":false},{"key":"","value":"","sensitive":true}],"log":{"omitted":7,"lines":[{"stream":"stderr","text":"boom",${AT}}]},"findings":null,"plan":"p","files":[{"path":"/a","change":"modified"}],"filesTruncated":true,"written":{"output":"o","digest":"d"}}`,
        run: {
          _tag: "Failed",
          error: new TaskFailed({ message: "exit 130", exitCode: 130 }, UNCHECKED),
          kept: [
            { key: "k", value: "v", sensitive: false },
            { key: "", value: "", sensitive: true },
          ],
          log: { omitted: 7, lines: [{ stream: "stderr", text: "boom", at: LOGGED_AT }] },
          findings: null,
          plan: "p",
          files: [{ path: "/a", change: "modified" }],
          filesTruncated: true,
        },
      },
      {
        title: "Failed with nothing kept",
        json: '{"_tag":"Failed","error":{"_tag":"TaskCancelled"},"kept":[],"log":{"omitted":0,"lines":[]}}',
        run: {
          _tag: "Failed",
          error: new TaskCancelled({}, UNCHECKED),
          kept: [],
          log: { omitted: 0, lines: [] },
        },
      },
    ],
    owned: [
      { title: "nothing owned", json: '{"output":"","files":[]}' },
      {
        title: "files in their order, the zero hash, keeps of each side and a cut",
        json: `{"output":"/work/s1/generated","files":[["main.tf","${"a".repeat(64)}"],["sub/vars.tf","${"0".repeat(64)}"]],"kept":[["b.txt","${"c".repeat(64)}","${"d".repeat(64)}"],["gone.txt","absent","unreadable It could not be read."]],"cut":true}`,
      },
      {
        title: "an output, paths and sides of 20,000 characters",
        json: `{"output":"${LONG}","files":[["${LONG}","${"f".repeat(64)}"]],"kept":[["${LONG}","${LONG}","${LONG}"]]}`,
      },
    ],
    credential: [
      ...IDENTITY_KINDS.map((kind) => ({
        title: `a ${kind} identity with nothing else set`,
        json: `{"provider":"","source":"","identity":{"principal":"","kind":"${kind}","method":"","targets":{}},"values":{}}`,
      })),
      {
        title:
          "every optional field, a target found in ten places, ten warnings and each way a value is kept",
        json: `{"provider":"cloud","source":"sso","identity":{"principal":"arn:cloud::111:role/Admin","kind":"role","method":"sso","targets":{"account":{"id":"111","name":"acct-111","foundIn":${FOUND_IN},"default":true},"role":null,"region":{"id":"","name":"","foundIn":[]}},"noTarget":["region",""],"expiresAt":"2026-12-07T12:00:00.000Z","warnings":${WARNINGS}},"values":{"A":{"value":"v","secret":true,"to":["env","output"],"file":false},"B":{"value":"","secret":false,"to":[],"file":true},"C":{"value":"x","secret":false,"to":["output"],"file":false},"D":{"value":"y","secret":true,"to":["env"],"file":true},"E":{"value":"z","secret":false,"to":["output","env"],"file":false},"":{"value":"","secret":false,"to":[],"file":false}}}`,
      },
      {
        title: "names and values of 20,000 characters",
        json: `{"provider":"${LONG}","source":"${LONG}","identity":{"principal":"${LONG}","kind":"user","method":"${LONG}","targets":{"${LONG}":{"id":"${LONG}","name":"${LONG}"}},"noTarget":["${LONG}"],"warnings":[{"message":"${LONG}"}]},"values":{"${LONG}":{"value":"${LONG}","secret":true,"to":["env"],"file":false}}}`,
      },
    ],
    review: [
      { title: "no files", json: '{"files":[]}' },
      {
        title: "a path alone, with a hash, with a text, with both, and unnamed",
        json: `{"files":[{"path":"a.tf"},{"path":"/work/b.tf","hash":"${"0".repeat(64)}"},{"path":"c.tf","text":""},{"path":"d.tf","hash":"${"f".repeat(64)}","text":"line\\nline"},{"path":"","hash":"${"0123456789abcdef".repeat(4)}"}]}`,
      },
      {
        title: "a path of 20,000 characters and the longest text a saved state keeps",
        json: `{"files":[{"path":"${LONG}","hash":"${"a".repeat(64)}","text":"${"t".repeat(524_288)}"}]}`,
      },
      {
        title: "three thousand files",
        json: `{"files":[${Array.from({ length: 3000 }, (_, n) => `{"path":"/work/f${n}.tf","hash":"${"b".repeat(64)}"}`).join(",")}]}`,
      },
    ],
    ticks: [
      { title: "no ticks", json: '{"ticks":{}}' },
      {
        title: "an item ticked and an item unticked",
        json: '{"ticks":{"0123456789abcdef":true,"fedcba9876543210":false}}',
      },
      {
        title: "three thousand items",
        json: `{"ticks":{${Array.from({ length: 3000 }, (_, n) => `"${n.toString(16).padStart(16, "0")}":${n % 2 === 0}`).join(",")}}}`,
      },
    ],
    earlierChanges: [
      { title: "a folder with no files", json: '{"/work/repo":{"files":[]}}' },
      {
        title: "each kind of change",
        json: '{"/work/repo":{"files":[{"path":"a.tf","change":"created"},{"path":"b.tf","change":"modified"},{"path":"c.tf","change":"deleted"}]},"/work/other":{"files":[]}}',
      },
      {
        title: "a list that was cut, beside one that wasn't",
        json: '{"/work/repo":{"files":[{"path":"a.tf","change":"modified"}],"more":true},"/work/other":{"files":[]}}',
      },
    ],
    overview: [
      { title: "a title alone", json: '{"title":"Launch a new service"}' },
      {
        title: "progress with a next step, and the title",
        json: '{"title":"T","progress":{"done":4,"total":15,"cantRun":0,"next":"Staging manifests"}}',
      },
      { title: "progress alone", json: '{"progress":{"done":0,"total":6,"cantRun":4}}' },
    ],
  }

  const savedOf = (kind: SavedKind, { json, run }: Golden): Saved => {
    if (run !== undefined) return { kind: "run", payload: run }
    const payload = parsed(json) as Record<string, unknown>
    if (kind !== "run") return { kind, payload } as Saved
    const { written: _, ...owning } = payload
    return { kind, payload: owning } as Saved
  }

  const readBack = async (kind: SavedKind, rows: ReadonlyArray<Golden>) => {
    const database = memorySessionDatabase()
    await withStore(keep(), { database })
    rows.forEach(({ json }, n) =>
      database.put(row({ block: `row${n}`, kind, version: 2, payload: testCiphertext(json) })),
    )
    const { result } = await withStore(
      Effect.flatMap(SessionStore, (store) => Effect.map(store.latest(RUNBOOK), resumable)),
      { database },
    )
    const events = Option.isSome(result) ? result.value.events : []
    return rows.map((_, n) => events.find(({ block }) => block === `row${n}`)?.content)
  }

  for (const kind of Object.keys(GOLDEN) as ReadonlyArray<SavedKind>) {
    const rows = GOLDEN[kind]
    it(`still read every ${kind} state of a save at version 2, as the state its JSON holds`, async () => {
      const read = await readBack(kind, rows)
      expect(rows.map(({ title }, n) => [title, read[n]?._tag])).toEqual(
        rows.map(({ title }) => [title, "Read"]),
      )
      rows.forEach((golden, n) =>
        expect([golden.title, read[n]]).toEqual([
          golden.title,
          { _tag: "Read", saved: savedOf(kind, golden) },
        ]),
      )
    })
  }

  it("hold a row of every state a run saves and of every error a failed run keeps", () => {
    const tags = (union: {
      readonly members: ReadonlyArray<{
        readonly fields: { readonly _tag: { readonly ast: { readonly literal: unknown } } }
      }>
    }) => new Set(union.members.map(({ fields }) => String(fields._tag.ast.literal)))
    const runs = GOLDEN.run.map(
      ({ json }) => JSON.parse(json) as { _tag: string; error?: { _tag: string } },
    )
    expect(new Set(runs.map(({ _tag }) => _tag))).toEqual(tags(SavedRun))
    expect(new Set(runs.flatMap(({ error }) => (error === undefined ? [] : [error._tag])))).toEqual(
      tags(TaskError),
    )
  })
})

describe("a run's saved log", () => {
  const out = (text: string) => ({ stream: "stdout" as const, text, at: LOGGED_AT })

  it(`keeps the last ${MAX_SAVED_LOG_LINES} lines, and says how many came before`, () => {
    const lines = Array.from({ length: 600 }, (_, n) => out(`line ${n}`))
    const saved = savedLogOf(lines.slice(100), 700)
    expect(saved.omitted).toBe(700 - MAX_SAVED_LOG_LINES)
    expect(saved.lines).toEqual(lines.slice(-MAX_SAVED_LOG_LINES))
  })

  it(`keeps no more than ${MAX_SAVED_LOG_CHARS} characters, whole lines from the end`, () => {
    const wide = ["a", "b", "c", "d", "e"].map((c) => out(c.repeat(LIMITS.maxLogLineLength)))
    const saved = savedLogOf([...wide, out("f")], 6)
    expect(saved).toEqual({ omitted: 2, lines: [...wide.slice(2), out("f")] })
  })

  it("counts characters as JavaScript counts a string's length, in UTF-16 code units: an emoji is two", () => {
    const emoji = String.fromCodePoint(0x1f600)
    const wide = ["a", "b", "c", "d", "e"].map((c) =>
      out(`${emoji.repeat(LIMITS.maxLogLineLength / 2 - 1)}${c}${c}`),
    )
    expect(wide.map(({ text }) => text.length)).toEqual(wide.map(() => LIMITS.maxLogLineLength))
    expect(savedLogOf(wide, 5)).toEqual({ omitted: 1, lines: wide.slice(1) })
  })
})

describe("the files a run touched, saved", () => {
  const file = (path: string) => ({ path, change: "created" as const })

  it("are all the run listed, and say it touched more when it did", () => {
    const files = [file("/work/a.tf"), { path: "/work/b.tf", change: "deleted" as const }]
    expect(savedFilesOf(files, false)).toEqual({ files })
    expect(savedFilesOf(files, true)).toEqual({ files, filesTruncated: true })
    expect(savedFilesOf([], false)).toEqual({})
    expect(savedFilesOf([], true)).toEqual({ filesTruncated: true })
  })

  it(`keep the first that come to at most ${MAX_SAVED_FILES_CHARS} characters of JSON, and say there were more`, () => {
    const saved = JSON.stringify(file("/")).length + 1
    const quarter = (c: string) => file(`/${c.repeat(MAX_SAVED_FILES_CHARS / 4 - saved)}`)
    const four = ["a", "b", "c", "d"].map(quarter)
    expect(savedFilesOf(four, false)).toEqual({ files: four })
    expect(savedFilesOf([...four, file("/e")], false)).toEqual({
      files: four,
      filesTruncated: true,
    })
    // A Windows path's backslashes are two characters each in JSON.
    const windows = file(`C:${"\\".repeat(MAX_SAVED_FILES_CHARS / 2)}`)
    expect(savedFilesOf([windows], false)).toEqual({ filesTruncated: true })
  })

  it("count characters as JavaScript counts a string's length, in UTF-16 code units: an emoji is two", () => {
    // Four files of a quarter of the bound each, mostly emoji: counted as people count, a fifth would fit.
    const emoji = String.fromCodePoint(0x1f600)
    const saved = JSON.stringify(file("/")).length + 1
    const left = MAX_SAVED_FILES_CHARS / 4 - saved
    const pairs = Math.floor((left - 1) / 2)
    const quarter = (c: string) => file(`/${emoji.repeat(pairs)}${c.repeat(left - 2 * pairs)}`)
    const four = ["a", "b", "c", "d"].map(quarter)
    expect(JSON.stringify(four[0]).length + 1).toBe(MAX_SAVED_FILES_CHARS / 4)
    expect(savedFilesOf(four, false)).toEqual({ files: four })
    expect(savedFilesOf([...four, file("/e")], false)).toEqual({
      files: four,
      filesTruncated: true,
    })
  })
})

describe("the files a task that renders its output owns, saved", () => {
  const hash = (letter: string) => letter.repeat(64)

  it("are each file and the hash of what the block wrote, in its order, and each file the person kept with both its sides, which a resumed session reads back", () => {
    const owned = new Map([
      ["main.tf", hash("a")],
      ["sub/vars.tf", hash("b")],
    ])
    const kept = new Map([
      ["b.txt", { rendered: hash("c"), disk: hash("d") }],
      ["gone.txt", { rendered: "absent", disk: hash("e") }],
    ])
    const saved = savedOwnedOf("/work/s1/generated", owned, false, kept)
    expect(saved).toEqual({
      output: "/work/s1/generated",
      files: [
        ["main.tf", hash("a")],
        ["sub/vars.tf", hash("b")],
      ],
      kept: [
        ["b.txt", hash("c"), hash("d")],
        ["gone.txt", "absent", hash("e")],
      ],
    })
    expect(Schema.decodeUnknownSync(SavedOwned)(JSON.parse(JSON.stringify(saved)))).toEqual(saved)
    expect([
      savedOwnedOf("/o", owned, false, new Map()),
      savedOwnedOf("/o", new Map(), true, new Map()),
      savedOwnedOf("", new Map(), false, new Map(), true),
    ]).toEqual([
      { output: "/o", files: Array.from(owned) },
      { output: "/o", files: [], cut: true },
      { output: "", files: [], agentChange: true },
    ])
  })

  it("drop, read back, each entry that isn't a path and a SHA-256 hash or a keep of three texts, and read a state that isn't one as unreadable", async () => {
    const rows = [
      `{"output":"/o","files":[["a","x"],["b","${hash("b")}"],7,[3,"${hash("c")}"],["e","${hash("e")}"]],"kept":[["k","r","d"],["k2",1,"d"],"k3",["k4","r"],["k5","r","d"]],"cut":true}`,
      '"/o"',
      '{"output":5,"files":[]}',
      '{"output":"/o"}',
      '{"output":"/o","files":[],"cut":false}',
    ]
    const database = memorySessionDatabase()
    await withStore(keep(), { database })
    rows.forEach((json, n) =>
      database.put(row({ block: `row${n}`, kind: "owned", payload: testCiphertext(json) })),
    )
    const { result } = await withStore(
      Effect.flatMap(SessionStore, (store) => Effect.map(store.latest(RUNBOOK), resumable)),
      { database },
    )
    const events = Option.isSome(result) ? result.value.events : []
    expect<unknown>(
      rows.map((_, n) => events.find(({ block }) => block === `row${n}`)?.content),
    ).toEqual([
      {
        _tag: "Read",
        saved: {
          kind: "owned",
          payload: {
            output: "/o",
            files: [
              ["b", hash("b")],
              ["e", hash("e")],
            ],
            kept: [
              ["k", "r", "d"],
              ["k5", "r", "d"],
            ],
            cut: true,
          },
        },
      },
      ...rows.slice(1).map(() => ({ _tag: "Unreadable" })),
    ])
  })

  it(`hold every keep before any file, and as many of each as fit in the ${MAX_SAVED_PAYLOAD_CHARS} characters of a saved state, saying cut when they leave one out`, () => {
    const room =
      MAX_SAVED_PAYLOAD_CHARS -
      JSON.stringify({ output: "/o", files: [], kept: [], cut: true }).length
    const sized = (letter: string, chars: number, entry: (path: string) => unknown) =>
      letter.repeat(chars - JSON.stringify(entry("")).length - 1)
    const quarter = Math.floor(room / 4)
    const file = (letter: string) =>
      [sized(letter, quarter, (at) => [at, hash(letter)]), hash(letter)] as const
    const keptOf = (letter: string) =>
      [
        sized(letter, 2 * quarter, (at) => [at, hash(letter), hash(letter)]),
        { rendered: hash(letter), disk: hash(letter) },
      ] as const
    const four = new Map(["a", "b", "c", "d"].map(file))
    const five = new Map([...four, file("e")])
    const NONE = new Map<string, { rendered: string; disk: string }>()
    const cases = [
      savedOwnedOf("/o", four, false, NONE),
      savedOwnedOf("/o", five, false, NONE),
      savedOwnedOf("/o", four, false, new Map([keptOf("k")])),
      savedOwnedOf("/o", four, false, new Map(["k", "l", "m"].map(keptOf))),
      savedOwnedOf("/o", new Map(), false, new Map(["k", "l", "m"].map(keptOf))),
      savedOwnedOf("/o", four, false, NONE, true),
    ]
    expect(
      cases.map((saved) => [
        saved.files.map(([at]) => at[0]),
        (saved.kept ?? []).map(([at]) => at[0]),
        saved.cut,
        JSON.stringify(saved).length <= MAX_SAVED_PAYLOAD_CHARS,
      ]),
    ).toEqual([
      [["a", "b", "c", "d"], [], undefined, true],
      [["a", "b", "c", "d"], [], true, true],
      [["a", "b"], ["k"], true, true],
      [[], ["k", "l"], true, true],
      [[], ["k", "l"], true, true],
      [["a", "b", "c"], [], true, true],
    ])
  })

  it("hold as many seeded files as fit, saying cut when they leave one out", () => {
    const seeds = ["a", "b", "c"].map((letter) => letter.repeat(MAX_SAVED_PAYLOAD_CHARS / 3 - 100))
    const cases = [seeds.slice(0, 2), seeds, [...seeds, "d".repeat(500)]].map((seeded) =>
      savedOwnedOf("", new Map(), false, new Map(), false, seeded),
    )
    expect(
      cases.map((saved) => [
        saved.seeded?.map((file) => file[0]),
        saved.cut,
        JSON.stringify(saved).length <= MAX_SAVED_PAYLOAD_CHARS,
      ]),
    ).toEqual([
      [["a", "b"], undefined, true],
      [["a", "b", "c"], undefined, true],
      [["a", "b", "c"], true, true],
    ])
    expect(
      Schema.decodeUnknownSync(SavedOwned)({ output: "", files: [], seeded: ["/a", 7] }),
    ).toEqual({ output: "", files: [], seeded: ["/a"] })
  })
})

describe("the task-list ticks of a session, saved", () => {
  const key = (letter: string) => Schema.decodeSync(TickKey)(letter.repeat(16))
  const sessionOf = (events: ReadonlyArray<SavedEvent>): SavedSession => ({
    id: ID,
    runbook: RUNBOOK,
    name: sessionName("brave-badger"),
    createdAt: 0,
    usedAt: 0,
    finishedAt: Option.none(),
    launchedFrom: Option.none(),
    trusted: Option.none(),
    nextSequence: 0,
    events,
  })

  it("are the session's own: under no block, in place of the last, read back with each item's box, and a row of none dropped", async () => {
    const database = memorySessionDatabase()
    const first = new Map([[key("a"), true]])
    const second = new Map([
      [key("b"), true],
      [key("c"), false],
    ])
    const { result } = await withStore(
      Effect.gen(function* () {
        const saver = yield* keep()
        yield* saver.ticks(savedTicksOf(first))
        yield* saver.ticks(savedTicksOf(second))
        return resumable(yield* (yield* SessionStore).latest(RUNBOOK))
      }),
      { database },
    )
    expect(database.events().map(({ block, kind }) => [block, kind])).toEqual([["", "ticks"]])
    expect(Option.map(result, savedTicksIn)).toEqual(Option.some(second))
    await withStore(
      Effect.flatMap(keep(), (saver) => saver.ticks(savedTicksOf(new Map()))),
      { database },
    )
    expect(database.events()).toEqual([])
  })

  it("are none read back from a session that saved none, from a newer version, or under a block", () => {
    const event = (block: string, content: SavedEvent["content"]): SavedEvent => ({
      block,
      kind: "ticks",
      version: SAVED_SESSION_VERSION,
      runbookHash: hashOf("a"),
      fileHashes: {},
      content,
    })
    const saved: Saved = { kind: "ticks", payload: { ticks: { [key("a")]: true } } }
    expect(savedTicksIn(sessionOf([]))).toEqual(new Map())
    expect(savedTicksIn(sessionOf([event("", { _tag: "Newer" })]))).toEqual(new Map())
    expect(savedTicksIn(sessionOf([event("", { _tag: "Unreadable" })]))).toEqual(new Map())
    expect(savedTicksIn(sessionOf([event("form", { _tag: "Read", saved })]))).toEqual(new Map())
    expect(savedTicksIn(sessionOf([event("", { _tag: "Read", saved })]))).toEqual(
      new Map([[key("a"), true]]),
    )
  })

  it("reads from a row only the entries whose key is one", async () => {
    const database = memorySessionDatabase()
    await withStore(keep(), { database })
    database.put(
      row({
        block: "",
        kind: "ticks",
        version: 2,
        payload: testCiphertext(
          `{"ticks":{"not-a-key":true,"${"d".repeat(16)}":false,"${"E".repeat(16)}":true}}`,
        ),
      }),
    )
    const { result } = await withStore(
      Effect.flatMap(SessionStore, (store) => Effect.map(store.latest(RUNBOOK), resumable)),
      { database },
    )
    expect(Option.map(result, savedTicksIn)).toEqual(Option.some(new Map([[key("d"), false]])))
  })
})

describe("the generated files a person reviewed, saved", () => {
  const generatedHash = (letter: string) => Schema.decodeSync(GeneratedHash)(letter.repeat(64))

  it("are the session's own: under no block, encrypted, in place of the last, and read back", async () => {
    const database = memorySessionDatabase()
    const first = { files: [{ path: "main.tf", hash: generatedHash("a"), text: "first-SECRET" }] }
    const second = {
      files: [
        { path: "main.tf", hash: generatedHash("b"), text: "second-SECRET" },
        { path: "big.bin" },
      ],
    }
    const { result, warnings } = await withStore(
      Effect.gen(function* () {
        const saver = yield* keep()
        yield* saver.review(first)
        yield* saver.review(second)
        return resumable(yield* (yield* SessionStore).latest(RUNBOOK))
      }),
      { database },
    )
    expect(
      database.events().map(({ block, kind, fileHashes }) => [block, kind, fileHashes]),
    ).toEqual([["", "review", {}]])
    expect(inClear(database, "SECRET")).toBe(false)
    expect(Option.flatMap(result, savedReviewIn)).toEqual(Option.some(second))
    expect(warnings).toEqual([])
  })

  it("are none read back from a session that saved none, from a newer version, or under a block", () => {
    const event = (block: string, content: SavedEvent["content"]): SavedEvent => ({
      block,
      kind: "review",
      version: SAVED_SESSION_VERSION,
      runbookHash: hashOf("a"),
      fileHashes: {},
      content,
    })
    const session = (events: ReadonlyArray<SavedEvent>): SavedSession => ({
      id: ID,
      runbook: RUNBOOK,
      name: sessionName("brave-badger"),
      createdAt: 0,
      usedAt: 0,
      finishedAt: Option.none(),
      launchedFrom: Option.none(),
      trusted: Option.none(),
      nextSequence: 0,
      events,
    })
    const saved: Saved = { kind: "review", payload: { files: [{ path: "a.tf" }] } }
    expect(savedReviewIn(session([]))).toEqual(Option.none())
    expect(savedReviewIn(session([event("", { _tag: "Newer" })]))).toEqual(Option.none())
    expect(savedReviewIn(session([event("", { _tag: "Unreadable" })]))).toEqual(Option.none())
    expect(savedReviewIn(session([event("form", { _tag: "Read", saved })]))).toEqual(Option.none())
    expect(savedReviewIn(session([event("", { _tag: "Read", saved })]))).toEqual(
      Option.some(saved.payload),
    )
  })

  it("keep each file's hash and text, and one reviewed with no hash by its path", () => {
    const reviewed = new Map([
      ["a.tf", { hash: generatedHash("a"), text: "a\n" }],
      ["big.bin", {}],
      ["c.bin", { hash: generatedHash("c") }],
    ])
    const saved = savedReviewOf(reviewed)
    expect(saved).toEqual({
      files: [
        { path: "a.tf", hash: generatedHash("a"), text: "a\n" },
        { path: "big.bin" },
        { path: "c.bin", hash: generatedHash("c") },
      ],
    })
    expect(reviewedOf(saved)).toEqual(reviewed)
  })

  it(`keep the first files whose paths and hashes come to at most ${MAX_SAVED_REVIEWED_CHARS} characters of JSON`, () => {
    const quarter = (c: string) => c.repeat(MAX_SAVED_REVIEWED_CHARS / 4 - '{"path":""}'.length - 1)
    const four = new Map(["a", "b", "c", "d"].map((c) => [quarter(c), {}] as const))
    const paths = (reviewed: ReadonlyMap<string, object>) =>
      savedReviewOf(reviewed).files.map(({ path }) => path)
    expect(paths(four)).toEqual(Array.from(four.keys()))
    expect(paths(new Map([...four, ["e", {}]]))).toEqual(Array.from(four.keys()))
    const tight = ["a", "b", "c", "d"].map((c) =>
      c.repeat(MAX_SAVED_REVIEWED_CHARS / 4 - '{"path":""}'.length),
    )
    expect(paths(new Map(tight.map((path) => [path, {}] as const)))).toEqual(tight.slice(0, 3))
  })

  it(`keep their texts while those come to at most ${MAX_SAVED_REVIEWED_TEXT_CHARS} characters of JSON, a file past that without its text`, () => {
    const half = "x".repeat(MAX_SAVED_REVIEWED_TEXT_CHARS / 2 - 2 - ',"text":'.length)
    const texts = (reviewed: ReadonlyMap<string, { text?: string }>) =>
      savedReviewOf(reviewed).files.map(({ path, text }) => [path, text?.length])
    expect(
      texts(
        new Map([
          ["a", { text: half }],
          ["b", { text: half }],
          ["c", { text: "y" }],
        ]),
      ),
    ).toEqual([
      ["a", half.length],
      ["b", half.length],
      ["c", undefined],
    ])
    // A text counts as JSON: a newline is two characters there.
    const newlines = "\n".repeat(MAX_SAVED_REVIEWED_TEXT_CHARS / 2)
    expect(
      texts(
        new Map([
          ["n", { text: newlines }],
          ["d", { text: "y" }],
        ]),
      ),
    ).toEqual([
      ["n", undefined],
      ["d", 1],
    ])
  })

  it("fit in a saved state at both bounds", async () => {
    const database = memorySessionDatabase()
    const quarter = (c: string) =>
      c.repeat(MAX_SAVED_REVIEWED_CHARS / 4 - `{"path":"","hash":"${"a".repeat(64)}"}`.length - 1)
    const half = "x".repeat(MAX_SAVED_REVIEWED_TEXT_CHARS / 2 - 2 - ',"text":'.length)
    const reviewed = new Map(
      ["a", "b", "c", "d"].map(
        (c, i) =>
          [quarter(c), { hash: generatedHash(c), ...(i < 2 ? { text: half } : {}) }] as const,
      ),
    )
    const saved = savedReviewOf(reviewed)
    expect(saved.files.filter(({ text }) => text !== undefined)).toHaveLength(2)
    expect(saved.files).toHaveLength(4)
    const { warnings } = await withStore(
      Effect.flatMap(keep(), (saver) => saver.review(saved)),
      { database },
    )
    expect(warnings).toEqual([])
    expect(database.events()).toHaveLength(1)
  })
})

describe("reading a saved session", () => {
  it("reads a state a newer version saved as Newer without decrypting it, and one it cannot read as Unreadable", async () => {
    const database = memorySessionDatabase()
    await withStore(keep(), { database })
    const rows = [
      row({ block: "newer", version: SAVED_SESSION_VERSION + 1, payload: Uint8Array.of(1) }),
      row({ block: "otherKey", payload: testCiphertext('{"values":{}}', 2) }),
      row({ block: "notJson", payload: testCiphertext("{") }),
      row({ block: "notValues", payload: testCiphertext('{"values":[1]}') }),
      row({ block: "unknownKind", kind: "render" }),
      row({
        block: "tooLong",
        payload: testCiphertext(`{"values":{"a":"${"x".repeat(MAX_SAVED_PAYLOAD_CHARS)}"}}`),
      }),
      row({ block: "read", version: 0 }),
    ]
    for (const saved of rows) database.put(saved)
    const { result } = await withStore(
      Effect.flatMap(SessionStore, (store) => Effect.map(store.latest(RUNBOOK), resumable)),
      { database, cipher: { key: 1 } },
    )
    expect(
      Option.map(result, ({ events }) => events.map(({ block, content }) => [block, content._tag])),
    ).toEqual(
      Option.some([
        ["newer", "Newer"],
        ["otherKey", "Unreadable"],
        ["notJson", "Unreadable"],
        ["notValues", "Unreadable"],
        ["unknownKind", "Unreadable"],
        ["tooLong", "Unreadable"],
        ["read", "Read"],
      ]),
    )
  })

  it("reads a mark's empty payload as the mark, and any other payload of its kind as Unreadable", async () => {
    const database = memorySessionDatabase()
    await withStore(keep(), { database })
    const payloads = [
      ["empty", "{}"],
      ["spaced", " { } "],
      ["withKey", '{"x":1}'],
      ["array", "[]"],
      ["text", '"s"'],
      ["number", "5"],
      ["null", "null"],
    ] as const
    for (const [block, json] of payloads)
      database.put(row({ block, kind: "markedDone", payload: testCiphertext(json) }))
    const { result } = await withStore(
      Effect.flatMap(SessionStore, (store) => Effect.map(store.latest(RUNBOOK), resumable)),
      { database, cipher: { key: 1 } },
    )
    expect(
      Option.map(result, ({ events }) => events.map(({ block, content }) => [block, content._tag])),
    ).toEqual(
      Option.some([
        ["empty", "Read"],
        ["spaced", "Read"],
        ["withKey", "Unreadable"],
        ["array", "Unreadable"],
        ["text", "Unreadable"],
        ["number", "Unreadable"],
        ["null", "Unreadable"],
      ]),
    )
    expect(
      Option.map(result, ({ events }) =>
        events.flatMap(({ content }) => (content._tag === "Read" ? [content.saved] : [])),
      ),
    ).toEqual(
      Option.some([
        { kind: "markedDone", payload: {} },
        { kind: "markedDone", payload: {} },
      ]),
    )
  })

  it("finds no session for a row whose id the engine did not make", async () => {
    const database = memorySessionDatabase()
    const { result } = await withStore(
      Effect.gen(function* () {
        const store = yield* SessionStore
        yield* store.keep({
          id: "../../elsewhere" as SessionId,
          name: sessionName("elsewhere"),
          runbook: RUNBOOK,
          runbookHash: hashOf("a"),
          createdAt: 0,
          firstSequence: 0,
          opener: "person",
        })
        return yield* store.latest(RUNBOOK)
      }),
      { database },
    )
    expect(result).toEqual({ _tag: "None" })
  })
})

describe("retention", () => {
  const DAY = 24 * 60 * 60 * 1000
  const NOW = 1_000 * DAY

  const expiredAmong = async (used: ReadonlyArray<readonly [string, number]>) => {
    const database = memorySessionDatabase()
    const { result } = await withStore(
      Effect.gen(function* () {
        const store = yield* SessionStore
        for (const [n, [id, usedAt]] of used.entries()) {
          yield* TestClock.setTime(usedAt)
          yield* store.keep({
            id: id as SessionId,
            name: sessionName(`session-${n}`),
            runbook: RUNBOOK,
            runbookHash: hashOf("a"),
            createdAt: 0,
            firstSequence: 0,
            opener: "person",
          })
        }
        yield* TestClock.setTime(NOW)
        return yield* store.expired
      }),
      { database },
    )
    return { expired: result, kept: database.sessions().map((session) => session.id) }
  }

  it(`names each session unused for ${MAX_SESSION_AGE_MILLIS / DAY} days, least recently used first`, async () => {
    const { expired, kept } = await expiredAmong([
      [idOf(1), NOW - 91 * DAY],
      [idOf(2), NOW - 89 * DAY],
      [idOf(3), NOW - 200 * DAY],
    ])
    expect(expired).toEqual([idOf(3), idOf(1)])
    expect(kept).toEqual([idOf(1), idOf(2), idOf(3)])
  })

  it(`names each session beyond the ${MAX_KEPT_SESSIONS} most recently used, at most ${MAX_EXPIRED_PER_START} at a start`, async () => {
    const recent = Array.from(
      { length: MAX_KEPT_SESSIONS + MAX_EXPIRED_PER_START + 1 },
      (_, n) => [idOf(n + 1), NOW - DAY + n] as const,
    )
    const { expired } = await expiredAmong(recent)
    expect(expired).toEqual(recent.slice(0, MAX_EXPIRED_PER_START).map(([id]) => id))
  })

  it("drops a row whose id the engine did not make, without naming it: it has no folders", async () => {
    const { expired, kept } = await expiredAmong([
      ["../../elsewhere", 0],
      [idOf(2), 0],
    ])
    expect(expired).toEqual([idOf(2)])
    expect(kept).toEqual([idOf(2)])
  })
})

const RESUMED_RUNBOOK = [
  ['<Form id="form">', "```yaml", "- name: region", "  type: string", "```", "</Form>"].join("\n"),
  '<Run id="deploy" path="deploy.sh" />',
  '<Run id="check" command="true" />',
  '<CloudLogin id="cloud" />',
].join("\n\n")

const documentOf = async (runbook: string, script = "echo deploy") => {
  const parsed = await Effect.runPromise(
    Effect.gen(function* () {
      yield* (yield* FileSystem).mkdir("/rb")
      return yield* loadRunbook(RUNBOOK, TOY_REGISTRY, { appVersion: "0.31.0" })
    }).pipe(Effect.provide(makeTestFileSystem({ [RUNBOOK]: runbook, "/rb/deploy.sh": script }))),
  )
  if (parsed._tag !== "Parsed") throw new Error(JSON.stringify(parsed.errors))
  return parsed.document
}

const readEvent = (
  document: RunbookDocument,
  block: string,
  saved: Saved,
  version = SAVED_SESSION_VERSION,
): SavedEvent => ({
  block,
  kind: saved.kind,
  version,
  runbookHash: document.hash.runbook,
  fileHashes: block === "deploy" ? document.hash.files : {},
  content: { _tag: "Read", saved },
})

const savedSession = (
  events: ReadonlyArray<SavedEvent>,
  trusted: Option.Option<ContentHash> = Option.none(),
): SavedSession => ({
  id: ID,
  name: sessionName("brave-badger"),
  runbook: RUNBOOK,
  createdAt: 0,
  usedAt: 86_400_000,
  trusted,
  nextSequence: 0,
  finishedAt: Option.none(),
  launchedFrom: Option.none(),
  events,
})

const SUBMITTED: Saved = { kind: "run", payload: { _tag: "Submitted" } }
const MARKED_DONE: Saved = { kind: "markedDone", payload: {} }

describe("resuming a saved session", () => {
  it("takes back values, runs, submits, credentials and marks saved for the runbook as it is", async () => {
    const document = await documentOf(RESUMED_RUNBOOK)
    const resume = resumeOf(
      document,
      savedSession(
        [
          readEvent(document, "form", values({ region: "eu" })),
          readEvent(document, "form", SUBMITTED),
          readEvent(document, "deploy", DONE),
          readEvent(document, "check", FAILED),
          readEvent(document, "cloud", LOGIN),
          readEvent(document, "deploy", MARKED_DONE),
        ],
        Option.some(document.hash.combined),
      ),
    )
    expect(resume).toEqual({
      values: new Map([[blockId("form"), { values: { region: "eu" } }]]),
      entered: new Map(),
      markedDone: new Set([blockId("deploy")]),
      runs: new Map([
        [blockId("form"), SUBMITTED.payload],
        [blockId("deploy"), DONE.payload],
        [blockId("check"), FAILED.payload],
      ]),
      owned: new Map(),
      ownedAlone: new Map(),
      credentials: new Map([[blockId("cloud"), LOGIN.payload]]),
      ticks: new Map(),
      earlierChanges: new Map(),
      overview: {},
      resumed: { lastUsed: DateTime.makeUnsafe(86_400_000), problems: [] },
    })
  })

  it("keeps an older version's values and credentials and drops its runs", async () => {
    const document = await documentOf(RESUMED_RUNBOOK)
    const resume = resumeOf(
      document,
      savedSession([
        readEvent(document, "form", values({ region: "eu" }), 0),
        readEvent(document, "form", SUBMITTED, 0),
        readEvent(document, "deploy", DONE, 0),
        readEvent(document, "cloud", LOGIN, 0),
      ]),
    )
    expect(resume.values).toEqual(new Map([[blockId("form"), { values: { region: "eu" } }]]))
    expect(resume.credentials).toEqual(new Map([[blockId("cloud"), LOGIN.payload]]))
    expect(resume.runs).toEqual(new Map())
    expect(resume.resumed.problems).toEqual([
      { _tag: "OlderVersion", version: 0, blocks: [blockId("form"), blockId("deploy")] },
    ])
  })

  it("drops each run saved for another runbook text or another script, keeping values, and says trust was lost", async () => {
    const before = await documentOf(RESUMED_RUNBOOK)
    const events = [
      readEvent(before, "form", values({ region: "eu" })),
      readEvent(before, "deploy", DONE),
      readEvent(before, "check", FAILED),
    ]
    const trusted = Option.some(before.hash.combined)

    const scriptChanged = await documentOf(RESUMED_RUNBOOK, "echo changed")
    const afterScript = resumeOf(scriptChanged, savedSession(events, trusted))
    expect(Array.from(afterScript.runs.keys())).toEqual([blockId("check")])
    expect(afterScript.resumed.problems).toEqual([
      { _tag: "RunbookChanged", blocks: [blockId("deploy")] },
    ])

    const textChanged = await documentOf(`${RESUMED_RUNBOOK}\n\nA new line.`)
    const afterText = resumeOf(textChanged, savedSession(events, trusted))
    expect(afterText.runs).toEqual(new Map())
    expect(afterText.values).toEqual(new Map([[blockId("form"), { values: { region: "eu" } }]]))
    expect(afterText.resumed.problems).toEqual([
      { _tag: "RunbookChanged", blocks: [blockId("deploy"), blockId("check")] },
    ])

    const untouched = resumeOf(
      textChanged,
      savedSession([readEvent(textChanged, "form", values({}))], trusted),
    )
    expect(untouched.resumed.problems).toEqual([{ _tag: "RunbookChanged", blocks: [] }])

    const held = textChanged.hash.combined
    const nearly = Option.some(contentHash(`${held.slice(0, -1)}${held.endsWith("0") ? "1" : "0"}`))
    const formOnly = [readEvent(textChanged, "form", values({}))]
    expect(resumeOf(textChanged, savedSession(formOnly, nearly)).resumed.problems).toEqual([
      { _tag: "RunbookChanged", blocks: [] },
    ])
    expect(
      resumeOf(textChanged, savedSession(formOnly, Option.some(held))).resumed.problems,
    ).toEqual([])
  })

  it("keys a block's file hashes by each path it names, the further ones its files name too", () => {
    const run = TOY_REGISTRY.Run
    if (run === undefined || !("class" in run) || run.class !== "task")
      throw new Error("no toy Run")
    const toPath = Schema.decodeSync(RunbookPath)
    const registry = {
      ...TOY_REGISTRY,
      Bundle: { ...run, runbookFilesFrom: () => [toPath("shared")] },
    }
    const found = (folder: string, text: string): FileFact => ({
      _tag: "Found",
      hash: fileHash(Buffer.from(text)),
      texts: [
        { path: `${folder}/x`, text, bytes: Buffer.from(text), mode: PermissionBits.make(0o644) },
      ],
    })
    const parsed = parseRunbook(
      '<Bundle id="b" path="main" />',
      registry,
      { file: RUNBOOK, appVersion: "0.31.0" },
      new Map([
        [toPath("main"), found("main", "m")],
        [toPath("shared"), found("shared", "s")],
      ]),
    )
    if (parsed._tag !== "Parsed") throw new Error("refused")
    expect(Object.keys(fileHashesOf(parsed.document).get(blockId("b")) ?? {})).toEqual([
      "main",
      "shared",
    ])
  })

  it("takes back the run of the first of two blocks with one id, by its own files", async () => {
    const document = await documentOf(
      `${RESUMED_RUNBOOK}\n\n<Run id="deploy" command="echo again" />`,
    )
    expect(fileHashesOf(document).get(blockId("deploy"))).toEqual(document.hash.files)
    const resume = resumeOf(
      document,
      savedSession([readEvent(document, "deploy", DONE)], Option.some(document.hash.combined)),
    )
    expect(resume.runs).toEqual(new Map([[blockId("deploy"), DONE.payload]]))
  })

  it("takes a task's saved ownership, and an agent's mark from one it cannot read, which leaves the block readable", async () => {
    const document = await documentOf(RESUMED_RUNBOOK)
    const OWNED: Saved = {
      kind: "owned",
      payload: { output: "/o", files: [["main.tf", "a".repeat(64)]] },
    }
    const read = resumeOf(document, savedSession([readEvent(document, "deploy", OWNED)]))
    const saved = readEvent(document, "deploy", OWNED)
    const after = (change: Partial<SavedEvent>) =>
      resumeOf(
        document,
        savedSession([readEvent(document, "deploy", DONE), { ...saved, ...change }]),
      )
    const unreadable = after({ content: { _tag: "Unreadable" } })
    const newer = after({ version: 3, content: { _tag: "Newer" } })
    const older = after({ version: 1 })
    const marked = new Map([[blockId("deploy"), { output: "", files: [], agentChange: true }]])
    expect<unknown>([read.owned, unreadable.owned, newer.owned, older.owned]).toEqual([
      new Map([[blockId("deploy"), OWNED.payload]]),
      marked,
      marked,
      marked,
    ])
    expect(resumeOf(document, savedSession([readEvent(document, "deploy", DONE)])).owned.size).toBe(
      0,
    )
    expect([unreadable.runs, unreadable.resumed.problems]).toEqual([
      new Map([[blockId("deploy"), DONE.payload]]),
      [],
    ])
    expect(newer.resumed.problems).toEqual([
      { _tag: "NewerVersion", version: 3, blocks: [blockId("deploy")] },
    ])
  })

  it("takes nothing a newer version saved, nothing it cannot read, and nothing for a block the runbook lacks", async () => {
    const document = await documentOf(RESUMED_RUNBOOK)
    const resume = resumeOf(
      document,
      savedSession([
        { ...readEvent(document, "form", values({})), version: 3, content: { _tag: "Newer" } },
        { ...readEvent(document, "deploy", DONE), version: 2, content: { _tag: "Newer" } },
        { ...readEvent(document, "cloud", LOGIN), version: 2, content: { _tag: "Newer" } },
        { ...readEvent(document, "check", FAILED), content: { _tag: "Unreadable" } },
        readEvent(document, "gone", values({ region: "eu" })),
      ]),
    )
    expect([resume.values.size, resume.runs.size, resume.credentials.size]).toEqual([0, 0, 0])
    expect(resume.resumed.problems).toEqual([
      { _tag: "NewerVersion", version: 2, blocks: [blockId("deploy"), blockId("cloud")] },
      { _tag: "NewerVersion", version: 3, blocks: [blockId("form")] },
      { _tag: "Unreadable", blocks: [blockId("check")] },
    ])
  })
})
