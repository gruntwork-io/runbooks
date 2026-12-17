import { describe, expect, it } from "bun:test"
import { Effect, Fiber, Layer, Option, Schema, Stream } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { tickedItemsIn } from "../document/ticks.ts"
import { type TickKey, type TreeNode } from "../document/tree.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { testPlaintext } from "../test-utils/TestSessionCipher.ts"
import {
  type MemorySessionDatabase,
  memorySessionDatabase,
} from "../test-utils/TestSessionDatabase.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { Engine } from "./engine.ts"
import { Caller, type EventEnvelope, type Origin, TickKey as TickKeyOf } from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const toKey = Schema.decodeSync(TickKeyOf)
const toBlock = Schema.decodeSync(BlockId)
const UNKNOWN = toKey("0123456789abcdef")

const SETUP = ["# Setup", "", "- [ ] Install tools", "- [x] Log in", "- plain item"].join("\n")
const DEPLOY = '<Run id="deploy" command="none" description="- [ ] Read the plan" />'
const RUNBOOK_TEXT = [SETUP, DEPLOY].join("\n\n")

const withEngine = <A, E>(
  runbook: string,
  program: Effect.Effect<A, E, Engine | Caller | FileSystem>,
  database: MemorySessionDatabase = memorySessionDatabase(),
  origin: Origin = "person",
): Promise<A> =>
  Effect.runPromise(
    program.pipe(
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
      Effect.provide(Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook }, ["/rb"]))),
      Effect.provideService(Caller, { origin }),
    ),
  )

const opened = Effect.gen(function* () {
  const engine = yield* Engine
  const files = yield* FileSystem
  const result = yield* engine.openSession({ path: RUNBOOK })
  if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join("\n"))
  const { session } = result.session
  return {
    view: result.session,
    session: engine.getSession({ session }),
    document: engine.getDocument({ session }),
    tick: (tick: TickKey, ticked: boolean) => engine.tickItem({ session, tick, ticked }),
    trust: engine.trustSession({ session, hash: result.session.trust.hash }),
    fill: (name: string) =>
      Effect.andThen(
        engine.setValues({ session, block: toBlock("config"), values: { name } }),
        engine.runBlock({ session, block: toBlock("config") }),
      ),
    save: (text: string) =>
      Effect.andThen(files.writeFile(RUNBOOK, text), engine.reloadRunbook(session, "read")),
    record: Effect.forkChild(
      Stream.runCollect(engine.events({ session })).pipe(
        Effect.map((events): ReadonlyArray<EventEnvelope> => Array.from(events)),
      ),
    ),
    close: engine.closeSession({ session }),
  }
})

const textOf = (node: TreeNode): string =>
  (typeof node["value"] === "string" ? node["value"] : "") +
  (node.children ?? []).map(textOf).join("")

const keyOf = (tree: TreeNode, text: string): TickKey => {
  const found = (node: TreeNode): ReadonlyArray<TickKey> => [
    ...(node.type === "listItem" && textOf(node).trim() === text && typeof node["tick"] === "string"
      ? [toKey(node["tick"])]
      : []),
    ...(node.children ?? []).flatMap(found),
  ]
  const [key] = found(tree)
  if (key === undefined) throw new Error(`No task-list item reads ${text}.`)
  return key
}

const changes = (events: ReadonlyArray<EventEnvelope>) =>
  events.flatMap(({ event }) => (event._tag === "TickChanged" ? [event] : []))

const savedTicks = (database: MemorySessionDatabase, session?: string) =>
  database
    .events()
    .filter((row) => row.kind === "ticks" && (session === undefined || row.session === session))
    .map(({ payload }) => JSON.parse(Option.getOrThrow(testPlaintext(payload))) as unknown)

describe("the keys the document gives a task list's items", () => {
  it("puts a key on each task-list item of the runbook's text and of a block's description, and none on a plain item", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened
        const { tree, blocks } = yield* rb.document
        const keys = [...tickedItemsIn(tree)]
        expect(keys.map(([, checked]) => checked)).toEqual([false, true])
        expect(JSON.stringify(tree).match(/"type":"listItem"/g)).toHaveLength(3)
        const described = blocks[0]?.descriptionTree
        expect(described === undefined ? [] : [...tickedItemsIn(described)]).toHaveLength(1)
        expect(
          new Set([...keys.map(([key]) => key), ...tickedItemsIn(described!).keys()]).size,
        ).toBe(3)
      }),
    )
  })

  it("keys the items of two blocks without an id apart by the block's tag and place, and the same after the runbook is read again", async () => {
    const text = [
      '<Run command="none" description="- [ ] Read the plan" />',
      '<Run command="none" description="- [ ] Read the plan" />',
    ].join("\n\n")
    await withEngine(
      text,
      Effect.gen(function* () {
        const rb = yield* opened
        const keyIn = (
          blocks: ReadonlyArray<{ readonly descriptionTree?: TreeNode }>,
          at: number,
        ) => keyOf(blocks[at]!.descriptionTree!, "Read the plan")
        const first = (yield* rb.document).blocks
        expect(keyIn(first, 0)).not.toBe(keyIn(first, 1))
        yield* rb.save(`${text}\n`)
        const again = (yield* rb.document).blocks
        expect([keyIn(again, 0), keyIn(again, 1)]).toEqual([keyIn(first, 0), keyIn(first, 1)])
      }),
    )
  })
})

describe("ticking an item (TickItem)", () => {
  it("ticks an item the runbook writes unticked, and unticks one it writes ticked, each with its TickChanged, and lists only the items whose box differs from the runbook's", async () => {
    const result = await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened
        const recording = yield* rb.record
        const { tree } = yield* rb.document
        const install = keyOf(tree, "Install tools")
        const login = keyOf(tree, "Log in")
        const before = yield* rb.session
        yield* rb.tick(install, true)
        yield* rb.tick(login, false)
        const both = yield* rb.session
        yield* rb.tick(install, false)
        const one = yield* rb.session
        yield* rb.tick(login, true)
        const none = yield* rb.session
        yield* rb.close
        return { install, login, before, both, one, none, events: yield* Fiber.join(recording) }
      }),
    )
    expect(result.before.ticks).toBeUndefined()
    expect(result.both.ticks).toEqual({ [result.install]: true, [result.login]: false })
    expect(result.one.ticks).toEqual({ [result.login]: false })
    expect(result.none.ticks).toBeUndefined()
    expect(changes(result.events)).toEqual([
      { _tag: "TickChanged", tick: result.install, ticked: true },
      { _tag: "TickChanged", tick: result.login, ticked: false },
      { _tag: "TickChanged", tick: result.install, ticked: false },
      { _tag: "TickChanged", tick: result.login, ticked: true },
    ])
  })
})

describe("what TickItem refuses or ignores", () => {
  it("refuses an agent as personOnly, and leaves the session, its events and its saved state as they were", async () => {
    const database = memorySessionDatabase()
    const result = await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened
        const recording = yield* rb.record
        const install = keyOf((yield* rb.document).tree, "Install tools")
        const refused = yield* Effect.flip(
          Effect.provideService(rb.tick(install, true), Caller, { origin: "agent" }),
        )
        const view = yield* rb.session
        yield* rb.close
        return { refused, view, events: yield* Fiber.join(recording) }
      }),
      database,
    )
    expect(result.refused).toMatchObject({
      _tag: "Forbidden",
      command: "TickItem",
      origin: "agent",
      reason: "personOnly",
    })
    expect(result.view.ticks).toBeUndefined()
    expect(changes(result.events)).toEqual([])
    expect(savedTicks(database)).toEqual([])
  })

  it("ignores a key no item has: no event, no tick in the view, nothing saved", async () => {
    const database = memorySessionDatabase()
    const result = await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened
        const recording = yield* rb.record
        yield* rb.tick(UNKNOWN, true)
        const view = yield* rb.session
        yield* rb.close
        return { view, events: yield* Fiber.join(recording) }
      }),
      database,
    )
    expect(result.view.ticks).toBeUndefined()
    expect(changes(result.events)).toEqual([])
    expect(savedTicks(database)).toEqual([])
  })

  it("says what an item is when it is ticked as it already is, and keeps nothing for it", async () => {
    const database = memorySessionDatabase()
    const result = await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened
        const recording = yield* rb.record
        const login = keyOf((yield* rb.document).tree, "Log in")
        yield* rb.tick(login, true)
        const view = yield* rb.session
        yield* rb.close
        return { login, view, events: yield* Fiber.join(recording) }
      }),
      database,
    )
    expect(result.view.ticks).toBeUndefined()
    expect(changes(result.events)).toEqual([
      { _tag: "TickChanged", tick: result.login, ticked: true },
    ])
    expect(savedTicks(database)).toEqual([])
  })
})

describe("saving ticks", () => {
  const tickedFirst = (database: MemorySessionDatabase) =>
    withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened
        const { tree, blocks } = yield* rb.document
        const keys = {
          install: keyOf(tree, "Install tools"),
          login: keyOf(tree, "Log in"),
          plan: keyOf(blocks[0]!.descriptionTree!, "Read the plan"),
        }
        yield* rb.tick(keys.install, true)
        yield* rb.tick(keys.login, false)
        yield* rb.tick(keys.plan, true)
        yield* rb.close
        return { session: rb.view.session, keys }
      }),
      database,
    )

  it("saves the ticks of a session as one row, and a session that is opened again has them, in its view and not in its document", async () => {
    const database = memorySessionDatabase()
    const first = await tickedFirst(database)
    const { keys } = first
    expect(savedTicks(database)).toEqual([
      { ticks: { [keys.install]: true, [keys.login]: false, [keys.plan]: true } },
    ])
    const again = await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened
        return { view: rb.view, document: yield* rb.document }
      }),
      database,
    )
    expect(again.view.session).toBe(first.session)
    expect(again.view.ticks).toEqual({
      [keys.install]: true,
      [keys.login]: false,
      [keys.plan]: true,
    })
    expect([...tickedItemsIn(again.document.tree)]).toEqual([
      [keys.install, false],
      [keys.login, true],
    ])
  })

  it("drops the saved row when the last item is ticked back to what the runbook writes, and a session opened after has none", async () => {
    const database = memorySessionDatabase()
    const { keys } = await tickedFirst(database)
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.tick(keys.install, false)
        yield* rb.tick(keys.login, true)
        yield* rb.tick(keys.plan, false)
        expect((yield* rb.session).ticks).toBeUndefined()
        yield* rb.close
      }),
      database,
    )
    expect(savedTicks(database)).toEqual([])
    const view = await withEngine(
      RUNBOOK_TEXT,
      Effect.map(opened, (rb) => rb.view),
      database,
    )
    expect(view.ticks).toBeUndefined()
  })

  it("starts over with no tick when the session is reset, keeps the earlier session's saved ticks, and opens the new one next", async () => {
    const database = memorySessionDatabase()
    const { keys } = await tickedFirst(database)
    const result = await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* opened
        const before = yield* rb.session
        const reset = yield* engine.resetSession({ session: rb.view.session })
        if (reset._tag !== "Opened") throw new Error("the runbook did not reset")
        yield* engine.closeSession({ session: reset.session.session })
        return { before, after: reset.session }
      }),
      database,
    )
    expect(result.before.ticks).toEqual({
      [keys.install]: true,
      [keys.login]: false,
      [keys.plan]: true,
    })
    expect(result.after.ticks).toBeUndefined()
    expect(result.after.session).not.toBe(result.before.session)
    expect(savedTicks(database, result.after.session)).toEqual([])
    expect(savedTicks(database, result.before.session)).toHaveLength(1)
    const view = await withEngine(
      RUNBOOK_TEXT,
      Effect.map(opened, (rb) => rb.view),
      database,
    )
    expect(view.session).toBe(result.after.session)
    expect(view.ticks).toBeUndefined()
  })
})

describe("ticks and a session's progress", () => {
  const WITH_BLOCKS = [SETUP, '<Run id="deploy" command="none" />'].join("\n\n")

  it("changes no block's status or mark, finishes no session, and logs no event of a block, however many items are ticked", async () => {
    const result = await withEngine(
      WITH_BLOCKS,
      Effect.gen(function* () {
        const rb = yield* opened
        const recording = yield* rb.record
        const { tree } = yield* rb.document
        const before = yield* rb.session
        for (const [key, checked] of tickedItemsIn(tree)) yield* rb.tick(key, !checked)
        const after = yield* rb.session
        yield* rb.close
        return { before, after, events: yield* Fiber.join(recording) }
      }),
    )
    expect(Object.keys(result.after.ticks ?? {})).toHaveLength(2)
    expect(result.after.blocks).toEqual(result.before.blocks)
    expect(result.after.finished).toBeUndefined()
    const tags = result.events.map(({ event }) => event._tag)
    const afterTick = tags.slice(tags.indexOf("TickChanged"))
    expect(afterTick.filter((tag) => tag === "TickChanged")).toHaveLength(2)
    for (const tag of ["BlockStatusChanged", "MarkedDoneChanged", "SessionFinished"])
      expect(afterTick).not.toContain(tag)
  })
})

describe("the ticks a session lists", () => {
  const EDITED = RUNBOOK_TEXT.replace("Install tools", "Install more tools")

  it("lists a tick only while its item is in the runbook, keeps it saved while it is not, and lists it again, and lets it be ticked back, once the item is, an attempt to tick it meanwhile leaving it as it was", async () => {
    const database = memorySessionDatabase()
    const result = await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened
        const install = keyOf((yield* rb.document).tree, "Install tools")
        yield* rb.tick(install, true)
        const ticked = yield* rb.session
        yield* rb.save(EDITED)
        const edited = yield* rb.session
        yield* rb.tick(install, false)
        const stillEdited = yield* rb.session
        yield* rb.save(RUNBOOK_TEXT)
        const restored = yield* rb.session
        yield* rb.tick(install, false)
        const unticked = yield* rb.session
        yield* rb.close
        return { install, ticked, edited, stillEdited, restored, unticked }
      }),
      database,
    )
    expect(result.ticked.ticks).toEqual({ [result.install]: true })
    expect(result.edited.ticks).toBeUndefined()
    expect(result.stillEdited.ticks).toBeUndefined()
    expect(result.restored.ticks).toEqual({ [result.install]: true })
    expect(result.unticked.ticks).toBeUndefined()
  })

  it("saves a tick of an item the runbook doesn't have now, so a session opened with the item's text back lists it", async () => {
    const database = memorySessionDatabase()
    const install = await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened
        const key = keyOf((yield* rb.document).tree, "Install tools")
        yield* rb.tick(key, true)
        yield* rb.close
        return key
      }),
      database,
    )
    const edited = await withEngine(
      EDITED,
      Effect.gen(function* () {
        const rb = yield* opened
        const view = yield* rb.session
        yield* rb.close
        return view
      }),
      database,
    )
    expect(edited.ticks).toBeUndefined()
    expect(savedTicks(database)).toEqual([{ ticks: { [install]: true } }])
    const restored = await withEngine(
      RUNBOOK_TEXT,
      Effect.map(opened, (rb) => rb.view),
      database,
    )
    expect(restored.ticks).toEqual({ [install]: true })
  })
})

describe("the ticks of what a block draws filled", () => {
  const FORM = [
    '<Form id="config">',
    "```yaml",
    "- name: name",
    "  type: string",
    "  default: Ada",
    "```",
    "</Form>",
  ].join("\n")
  const GREET =
    '<Run id="greet" command="none" inputsId="config" description="- [ ] Greet {{ .inputs.name }}" />'
  const keyShown = (view: {
    readonly shown: ReadonlyArray<{ readonly descriptionTree?: TreeNode }>
  }) =>
    keyOf(
      view.shown.find((one) => one.descriptionTree !== undefined)!.descriptionTree!,
      "Greet Ada",
    )

  it("lists a tick of an item a block draws now, stops listing it when the block draws another, and lists it again, with a TickChanged, when the block draws it again", async () => {
    const result = await withEngine(
      [FORM, GREET].join("\n\n"),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        const recording = yield* rb.record
        const greeted = keyShown(yield* rb.session)
        yield* rb.tick(greeted, true)
        const drawn = yield* rb.session
        yield* rb.fill("Grace")
        const other = yield* rb.session
        yield* rb.fill("Ada")
        const again = yield* rb.session
        yield* rb.tick(greeted, false)
        const unticked = yield* rb.session
        yield* rb.close
        return { greeted, drawn, other, again, unticked, events: yield* Fiber.join(recording) }
      }),
    )
    expect(result.drawn.ticks).toEqual({ [result.greeted]: true })
    expect(result.other.ticks).toBeUndefined()
    expect(result.again.ticks).toEqual({ [result.greeted]: true })
    expect(result.unticked.ticks).toBeUndefined()
    expect(changes(result.events)).toEqual([
      { _tag: "TickChanged", tick: result.greeted, ticked: true },
      { _tag: "TickChanged", tick: result.greeted, ticked: true },
      { _tag: "TickChanged", tick: result.greeted, ticked: false },
    ])
  })

  it("says nothing of a tick for an item a block draws the first time when no tick is saved for it", async () => {
    const result = await withEngine(
      [FORM, GREET].join("\n\n"),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        const recording = yield* rb.record
        yield* rb.fill("Grace")
        yield* rb.fill("Ada")
        yield* rb.close
        return yield* Fiber.join(recording)
      }),
    )
    expect(changes(result)).toEqual([])
  })
})
