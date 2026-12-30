import { describe, expect, it } from "bun:test"
import { Effect, Layer, Option, Schema, Stream } from "effect"
import {
  BlockId,
  defineTask,
  TaskFailed,
  type EarlierChanges,
  type TaskEvent,
  type UncommittedFile,
} from "@runbooks/blocks-core/contract"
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
import { statusOf } from "../test-utils/views.ts"
import { Engine } from "./engine.ts"
import { Caller } from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const RUNBOOK_TEXT = [
  '<Fetch id="a" dir="a" />',
  '<Fetch id="b" dir="b" />',
  '<Publish id="publish-a" repository="a" />',
  '<Publish id="publish-b" repository="b" />',
].join("\n\n")

const FILE: UncommittedFile = { path: "secret-plan.tf", change: "modified" }
const LISTED: EarlierChanges = { files: [FILE] }
const NONE: EarlierChanges = { files: [] }
const CUT: EarlierChanges = { files: [FILE], more: true }

interface Next {
  records?: EarlierChanges | undefined
  fails?: boolean
}

interface Given {
  readonly by: "ask" | "run"
  readonly folder?: string | undefined
  readonly earlierChanges?: EarlierChanges | undefined
}

const blocksFor = (next: Next, given: Given[]) => {
  const events = (): Stream.Stream<TaskEvent<never>, TaskFailed> => {
    const recorded: Stream.Stream<TaskEvent<never>> =
      next.records === undefined
        ? Stream.empty
        : Stream.make({ _tag: "EarlierChanges", ...next.records })
    return next.fails === true
      ? Stream.concat(recorded, Stream.fail(new TaskFailed({ message: "It failed." })))
      : recorded
  }
  const common = {
    since: "0.1.0",
    class: "task",
    children: { kind: "none" },
    effects: [],
    outputs: () => ({}),
    instruction: () => [],
  } as const
  return {
    Fetch: defineTask({
      ...common,
      name: "Fetch",
      props: Schema.Struct({ dir: Schema.String }),
      references: {},
      paths: (p) => ({ target: { root: "working", path: p.dir } }),
      repository: { path: "target" },
      run: events,
    }),
    Publish: defineTask({
      ...common,
      name: "Publish",
      props: Schema.Struct({ repository: BlockId }),
      references: { repository: "repository" },
      question: {
        choices: [{ key: "include", label: "Include", does: "commits them" }],
        ask: (_, { repository, earlierChanges }) =>
          Effect.sync(() => {
            const folder = Option.getOrUndefined(repository)?.path
            given.push({ by: "ask", folder, ...(earlierChanges && { earlierChanges }) })
            return Option.none()
          }),
      },
      run: (_, { earlierChanges }) => {
        given.push({ by: "run", ...(earlierChanges && { earlierChanges }) })
        return events()
      },
    }),
  }
}

const opened = (database: MemorySessionDatabase) => {
  const next: Next = {}
  const given: Given[] = []
  return <A, E>(use: (rb: Session) => Effect.Effect<A, E, Engine | Caller>): Promise<A> =>
    Effect.runPromise(
      Effect.gen(function* () {
        const engine = yield* Engine
        const result = yield* engine.openSession({ path: RUNBOOK })
        if (result._tag !== "Opened")
          throw new Error(result.errors.map((e) => e.message).join("\n"))
        const { session, trust } = result.session
        yield* engine.trustSession({ session, hash: trust.hash })
        const target = (block: string) => ({ session, block: blockId(block) })
        const run = (block: string, then: Next = {}) =>
          Effect.gen(function* () {
            next.records = then.records
            next.fails = then.fails ?? false
            yield* engine.runBlock(target(block))
            const ended = yield* engine.waitForBlock({ ...target(block), timeoutMillis: 5000 })
            return statusOf(ended.block)._tag
          })
        const value = yield* use({
          working: `/work/${session}`,
          given,
          run,
          reset: (block) => engine.resetBlock(target(block)),
          seen: Effect.all({
            view: engine.getSession({ session }),
            events: engine.readEvents({ session, timeoutMillis: 0 }),
          }),
        })
        yield* engine.closeSession({ session })
        return value
      }).pipe(
        Effect.provide(
          Engine.layer({
            registry: blocksFor(next, given),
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
        Effect.provide(
          Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: RUNBOOK_TEXT }, ["/rb"])),
        ),
        Effect.provideService(Caller, { origin: "person" }),
      ),
    )
}

interface Session {
  readonly working: string
  readonly given: ReadonlyArray<Given>
  readonly run: (block: string, then?: Next) => Effect.Effect<string, unknown, Engine | Caller>
  readonly reset: (block: string) => Effect.Effect<unknown, unknown, Engine | Caller>
  readonly seen: Effect.Effect<unknown, unknown, Engine | Caller>
}

const savedRow = (database: MemorySessionDatabase) =>
  database
    .events()
    .filter((row) => row.kind === "earlierChanges")
    .map(({ payload }) => JSON.parse(Option.getOrThrow(testPlaintext(payload))) as unknown)

describe("the files a session records for a repository folder", () => {
  it("gives a block that names the repository nothing while the folder has no entry, and saves no row", async () => {
    const database = memorySessionDatabase()
    const { working, given } = await opened(database)((rb) =>
      Effect.gen(function* () {
        yield* rb.run("a")
        yield* rb.run("publish-a")
        return rb
      }),
    )
    expect(given).toStrictEqual([{ by: "ask", folder: `${working}/a` }, { by: "run" }])
    expect(savedRow(database)).toEqual([])
  })

  it("has the entries it had when it is opened again, the empty ones too, and gives them to ask and run", async () => {
    const database = memorySessionDatabase()
    const working = await opened(database)((rb) =>
      Effect.gen(function* () {
        yield* rb.run("a", { records: LISTED })
        yield* rb.run("b", { records: NONE })
        return rb.working
      }),
    )
    expect(savedRow(database)).toEqual([{ [`${working}/a`]: LISTED, [`${working}/b`]: NONE }])
    const given = await opened(database)((rb) =>
      Effect.gen(function* () {
        yield* rb.run("publish-a")
        yield* rb.run("publish-b")
        return rb.given
      }),
    )
    expect(given).toStrictEqual([
      { by: "ask", folder: `${working}/a`, earlierChanges: LISTED },
      { by: "run", earlierChanges: LISTED },
      { by: "ask", folder: `${working}/b`, earlierChanges: NONE },
      { by: "run", earlierChanges: NONE },
    ])
  })

  it("keeps the mark that there were more, for ask and run, also when the session is opened again", async () => {
    const database = memorySessionDatabase()
    const first = await opened(database)((rb) =>
      Effect.gen(function* () {
        yield* rb.run("a", { records: CUT })
        yield* rb.run("publish-a")
        return rb
      }),
    )
    const toldBoth = [
      { by: "ask", folder: `${first.working}/a`, earlierChanges: CUT },
      { by: "run", earlierChanges: CUT },
    ] as const
    expect(first.given).toStrictEqual(toldBoth)
    expect(savedRow(database)).toEqual([{ [`${first.working}/a`]: CUT }])
    const again = await opened(database)((rb) =>
      Effect.gen(function* () {
        yield* rb.run("publish-a")
        return rb.given
      }),
    )
    expect(again).toStrictEqual(toldBoth)
  })

  it.each<[string, (rb: Session) => Effect.Effect<unknown, unknown, Engine | Caller>]>([
    ["a failed run", (rb) => rb.run("a", { fails: true })],
    ["a reset", (rb) => rb.reset("a")],
    ["a run again", (rb) => rb.run("a")],
  ])("keeps a folder's files over %s of the block that gave it", async (_, then) => {
    const database = memorySessionDatabase()
    const working = await opened(database)((rb) =>
      Effect.gen(function* () {
        yield* rb.run("a", { records: LISTED })
        yield* then(rb)
        return rb.working
      }),
    )
    expect(savedRow(database)).toEqual([{ [`${working}/a`]: LISTED }])
  })

  it("is set by a block that names the repository, in place of what the folder had", async () => {
    const database = memorySessionDatabase()
    const { working, given } = await opened(database)((rb) =>
      Effect.gen(function* () {
        yield* rb.run("a", { records: LISTED })
        yield* rb.run("publish-a", { records: NONE })
        yield* rb.run("publish-a")
        return rb
      }),
    )
    expect(given.at(-1)).toStrictEqual({ by: "run", earlierChanges: NONE })
    expect(savedRow(database)).toEqual([{ [`${working}/a`]: NONE }])
  })

  it("is in no view and no event a client reads", async () => {
    const database = memorySessionDatabase()
    const seen = await opened(database)((rb) =>
      Effect.gen(function* () {
        yield* rb.run("a", { records: LISTED })
        yield* rb.run("publish-a", { records: LISTED })
        return yield* rb.seen
      }),
    )
    expect(JSON.stringify(savedRow(database))).toContain(FILE.path)
    expect(JSON.stringify(seen)).not.toContain(FILE.path)
  })
})

describe("a session saved with no row of earlier changes", () => {
  it("has an entry with no files for each folder a finished run gave, and none for a folder it never took, and keeps them past that run's reset", async () => {
    const database = memorySessionDatabase()
    const working = await opened(database)((rb) =>
      Effect.gen(function* () {
        expect(yield* rb.run("a")).toBe("Done")
        expect(yield* rb.run("b", { fails: true })).toBe("Failed")
        return rb.working
      }),
    )
    expect(savedRow(database)).toEqual([])
    await opened(database)((rb) => rb.reset("a"))
    expect(savedRow(database)).toEqual([{ [`${working}/a`]: NONE }])
    const given = await opened(database)((rb) =>
      Effect.gen(function* () {
        yield* rb.run("a")
        yield* rb.run("publish-a")
        return rb.given
      }),
    )
    expect(given.at(-1)).toStrictEqual({ by: "run", earlierChanges: NONE })
  })
})
