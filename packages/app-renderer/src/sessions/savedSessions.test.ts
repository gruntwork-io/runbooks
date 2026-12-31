import { describe, expect, it } from "bun:test"
import { DateTime, Effect, Exit, Fiber, Schema } from "effect"
import {
  type EngineClient,
  SavedSessionSummary,
  SessionId,
  SessionName,
} from "@runbooks/core/protocol"
import { type EngineBridge, makeEngineClient } from "../engine.ts"
import { dies, fails, fakeMain } from "../fakeMain.ts"
import {
  deleting,
  focusAfterDelete,
  groupByRunbook,
  resetting,
  resuming,
  scriptRunning,
  sessionMenuRecent,
} from "./savedSessions.ts"
import { withCanRun } from "../test-utils/canRun.ts"

const sessionName = Schema.decodeSync(SessionName)

const rowOf = (
  name: string,
  fields: { openedBy?: "person" | "agent"; runbookFound?: boolean } = {},
) => ({
  session: name as SessionId,
  runbookFound: true,
  ...fields,
})

describe("what a delete that stops halfway says", () => {
  const target = {
    name: sessionName("calm-cedar"),
    session: "00000000-0000-7000-8000-000000000001" as SessionId,
  }
  const saidFor = (answer: unknown, platform: "darwin" | "win32") =>
    Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(makeEngineClient(fakeMain(() => answer).bridge), (client) =>
          deleting(client, target, platform),
        ),
      ),
    ).then((said) => said?.message)
  const rowKept = { _tag: "RowKept" }
  const folderKept = {
    _tag: "FolderKept",
    path: "/data/sessions/state/s\u{202e}1",
    message: "EACCES: permission denied,\nunlink",
  }

  it("says the session couldn't be deleted when its row is kept", async () => {
    expect(await saidFor(rowKept, "darwin")).toBe(
      "calm-cedar's files are in the Trash, but the session couldn't be deleted, so it is still listed. Delete it again.",
    )
    expect(await saidFor(rowKept, "win32")).toBe(
      "calm-cedar's files are in the Recycle Bin, but the session couldn't be deleted, so it is still listed. Delete it again.",
    )
  })

  it("names the folder kept and why, with each character a reader doesn't see as its code point", async () => {
    expect(await saidFor(folderKept, "darwin")).toBe(
      "calm-cedar's files are in the Trash, but its folder /data/sessions/state/s[U+202E]1, which may hold sign-in files, couldn't be deleted: EACCES: permission denied,[U+000A]unlink. The session is still listed. Delete it again.",
    )
    expect(await saidFor(folderKept, "win32")).toStartWith(
      "calm-cedar's files are in the Recycle Bin, but its folder ",
    )
  })

  it("adds no second full stop after a reason that ends in one", async () => {
    expect(await saidFor({ ...folderKept, message: "The disk is full." }, "darwin")).toContain(
      "couldn't be deleted: The disk is full. The session is still listed.",
    )
  })
})

describe("a saved session whose file isn't a runbook", () => {
  const target: SavedSessionSummary = {
    session: "00000000-0000-7000-8000-000000000001" as SessionId,
    name: sessionName("calm-cedar"),
    path: "/work/notes/todo.txt",
    createdAt: DateTime.makeUnsafe(0),
    usedAt: DateTime.makeUnsafe(0),
    runbookFound: true,
  }
  const WORDS =
    "This isn't a runbook. A runbook is a .mdx or .md file, or a folder that has a runbook.mdx."
  const start = { line: 1, column: 1 }
  const refused = {
    _tag: "Invalid",
    errors: [
      {
        _tag: "ConfigError",
        code: "notARunbook",
        message: WORDS,
        location: { file: target.path, span: { start, end: start } },
      },
    ],
    warnings: [],
  }
  const saidOf = (ask: (client: EngineClient) => ReturnType<typeof resuming>) =>
    Effect.runPromise(
      Effect.scoped(Effect.flatMap(makeEngineClient(fakeMain(() => refused).bridge), ask)),
    )

  it("is refused in the core's words, with no retry, when the window switches to it", async () => {
    expect(await saidOf((client) => resuming(client, target, undefined))).toMatchObject({
      _tag: "Said",
      message: `Can't open todo.txt: ${WORDS}`,
      notOpened: {
        name: "todo.txt",
        from: target.path,
        reason: { _tag: "NotARunbook" },
        retry: "none",
      },
    })
  })

  it("is refused in the core's words when it is reset", async () => {
    expect(await saidOf((client) => resetting(client, target))).toEqual({
      _tag: "Said",
      message: `Can't open todo.txt: ${WORDS}`,
    })
  })
})

describe("the session menu's recent sessions", () => {
  const savedAs = (
    name: string,
    fields: { openedBy?: "person" | "agent"; runbookFound?: boolean } = {},
  ): SavedSessionSummary => ({
    session: name as SessionId,
    name: sessionName(name),
    path: "/work/deploy/runbook.mdx",
    createdAt: DateTime.makeUnsafe(0),
    usedAt: DateTime.makeUnsafe(0),
    runbookFound: true,
    ...fields,
  })
  const shown = "shown" as SessionId
  const names = (sessions: ReadonlyArray<SavedSessionSummary>) =>
    sessionMenuRecent(sessions, shown).map(({ name }) => name)

  it("are the first three in the engine's order that can be chosen", () => {
    expect(
      names([
        savedAs("shown", { openedBy: "person" }),
        savedAs("agents", { openedBy: "agent" }),
        savedAs("gone", { runbookFound: false }),
        savedAs("behind", { openedBy: "person", runbookFound: false }),
        savedAs("b"),
        savedAs("a"),
        savedAs("c"),
      ]),
    ).toEqual(["behind", "b", "a"].map((name) => sessionName(name)))
  })

  it("leave out the one on screen though the list has it closed", () => {
    expect(names([savedAs("shown")])).toEqual([])
  })

  it("are found past the ten the start screen lists", () => {
    const gone = Array.from({ length: 11 }, (_, at) =>
      savedAs(`gone-${at}`, { runbookFound: false }),
    )
    expect(names([...gone, savedAs("found")])).toEqual([sessionName("found")])
  })
})

describe("where the focus goes after a delete", () => {
  const after = (rows: ReadonlyArray<ReturnType<typeof rowOf>>, deleted: string) => {
    const to = focusAfterDelete(rows, deleted as SessionId, "shown" as SessionId)
    return to === undefined ? "filter" : `${to.session} ${to.part}`
  }
  const [a, b, c, d] = [rowOf("a"), rowOf("b"), rowOf("c"), rowOf("d")]

  it.each([
    ["the row that takes its place, across headings", [a, b, c], "a", "b row"],
    ["the row before the last one", [a, b, c], "c", "b row"],
    ["the filter once the list is empty", [a], "a", "filter"],
    ["a row's bin when it can't be chosen", [a, rowOf("b", { runbookFound: false })], "a", "b bin"],
    [
      "the row past the session on screen",
      [a, rowOf("shown", { openedBy: "person" }), c],
      "a",
      "c row",
    ],
    [
      "a session open behind, though its runbook file is gone",
      [a, rowOf("b", { openedBy: "person", runbookFound: false }), c],
      "a",
      "b row",
    ],
    [
      "the row before when only an agent's is left",
      [a, b, rowOf("c", { openedBy: "agent" })],
      "b",
      "a row",
    ],
    [
      "an earlier row past several that take neither",
      [a, rowOf("b", { openedBy: "agent" }), c, rowOf("shown", { openedBy: "person" })],
      "c",
      "a row",
    ],
    ["the filter when no row takes either", [rowOf("a", { openedBy: "agent" }), b], "b", "filter"],
    ["the filter for a row that isn't listed", [a, b], "d", "filter"],
  ])("is %s", (_, rows, deleted, expected) => {
    expect(after(rows, deleted)).toBe(expected)
  })

  it("leaves the list it was given as it was", () => {
    const rows = [a, b, c, d]
    after(rows, "c")
    expect(rows).toEqual([a, b, c, d])
  })
})

const at = "2026-11-29T10:00:00.000Z"
const saved = (session: string, name: string, path: string) =>
  Schema.decodeUnknownSync(Schema.toCodecJson(SavedSessionSummary))({
    session,
    name,
    path,
    createdAt: at,
    usedAt: at,
    runbookFound: true,
  })

const LISTED = [
  saved("00000000-0000-7000-8000-000000000001", "calm-cedar", "/work/network/runbook.mdx"),
  saved("00000000-0000-7000-8000-000000000002", "brave-badger", "/work/deploy/runbook.mdx"),
  saved("00000000-0000-7000-8000-000000000003", "quiet-otter", "/work/network/runbook.mdx"),
  saved("00000000-0000-7000-8000-000000000004", "swift-heron", "/work/Moved/runbook.mdx"),
]

const shape = (groups: ReturnType<typeof groupByRunbook>) =>
  groups.map(({ path, sessions }) => [path, sessions.map(({ name }) => name)])

describe("the Sessions dialog's groups", () => {
  it("groups by runbook in the order the engine lists, the shown runbook's first", () => {
    expect(shape(groupByRunbook(LISTED, "", "/work/deploy/runbook.mdx"))).toEqual([
      ["/work/deploy/runbook.mdx", [sessionName("brave-badger")]],
      ["/work/network/runbook.mdx", [sessionName("calm-cedar"), sessionName("quiet-otter")]],
      ["/work/Moved/runbook.mdx", [sessionName("swift-heron")]],
    ])
    expect(shape(groupByRunbook(LISTED, "", undefined))).toEqual([
      ["/work/network/runbook.mdx", [sessionName("calm-cedar"), sessionName("quiet-otter")]],
      ["/work/deploy/runbook.mdx", [sessionName("brave-badger")]],
      ["/work/Moved/runbook.mdx", [sessionName("swift-heron")]],
    ])
  })

  it("keeps the sessions whose name or runbook has the filter in it, ignoring case and spaces around it", () => {
    expect(shape(groupByRunbook(LISTED, "  moved ", undefined))).toEqual([
      ["/work/Moved/runbook.mdx", [sessionName("swift-heron")]],
    ])
    expect(shape(groupByRunbook(LISTED, "OTTER", "/work/deploy/runbook.mdx"))).toEqual([
      ["/work/network/runbook.mdx", [sessionName("quiet-otter")]],
    ])
    expect(groupByRunbook(LISTED, "nothing", undefined)).toEqual([])
  })
})

describe("scriptRunning", () => {
  const SESSION = Schema.decodeSync(SessionId)("0199a5c2-7e3b-7c4d-9a1f-3b2c4d5e6f70")

  const IDLE = { _tag: "Idle" }
  const DONE = { _tag: "Done", outcome: "success" }

  const view = (statuses: ReadonlyArray<Record<string, unknown>>) => ({
    session: SESSION,
    name: "brave-badger",
    path: "/work/deploy/runbook.mdx",
    trust: { trusted: true, hash: `sha256:${"0".repeat(64)}` },
    blocks: statuses.map((status, n) =>
      withCanRun({
        block: `b${n}`,
        tag: "Example",
        class: "task",
        status,
        actions: [],
        outputs: {},
      }),
    ),
    shown: [],
    warnings: [],
  })

  const checking = (bridge: EngineBridge, use: (client: EngineClient) => Effect.Effect<unknown>) =>
    Effect.runPromise(Effect.scoped(Effect.flatMap(makeEngineClient(bridge), use)))

  const checkedWith = (answer: unknown) =>
    checking(fakeMain((tag) => (tag === "GetSession" ? answer : undefined)).bridge, (client) =>
      scriptRunning(client, SESSION),
    )

  it("says 0 when no block of the session is running", async () => {
    expect(await checkedWith(view([]))).toBe(0)
    expect(await checkedWith(view([IDLE, DONE]))).toBe(0)
  })

  it("says 0 when the session has already closed", async () => {
    expect(await checkedWith(fails({ _tag: "UnknownSession", session: SESSION }))).toBe(0)
  })

  it("says 1 when one block is running", async () => {
    expect(await checkedWith(view([IDLE, { _tag: "Running" }]))).toBe(1)
  })

  it("says unknown when the engine can't be asked, refuses, or fails", async () => {
    const refusing = {
      send: () => {
        throw new RangeError("A message to the engine is too long.")
      },
      onMessage: () => () => {},
    }
    expect(await checking(refusing, (client) => scriptRunning(client, SESSION))).toBe("unknown")
    expect(
      await checkedWith(
        fails({ _tag: "Forbidden", command: "GetSession", origin: "person", reason: "personOnly" }),
      ),
    ).toBe("unknown")
    expect(await checkedWith(dies({ name: "Error", message: "The engine broke." }))).toBe("unknown")
  })

  it("is interrupted, not unknown, when the window stops asking", async () => {
    const exit = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* makeEngineClient(fakeMain(() => undefined).bridge)
          const fiber = yield* Effect.forkChild(scriptRunning(client, SESSION))
          yield* Effect.sleep("20 millis")
          yield* Fiber.interrupt(fiber)
          return yield* Fiber.await(fiber)
        }),
      ),
    )
    expect(Exit.isFailure(exit) && Exit.hasInterrupts(exit)).toBe(true)
  })
})
