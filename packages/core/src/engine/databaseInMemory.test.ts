import { describe, expect, it } from "bun:test"
import { Effect, Layer, Schema, Stream } from "effect"
import { BlockId, defineTask } from "@runbooks/blocks-core/contract"
import { FileSystem } from "../services/FileSystem.ts"
import type { DatabaseProblem } from "../services/SessionDatabase.ts"
import { runOnQuickClock } from "../test-utils/quickClock.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import type { TestCipherOptions } from "../test-utils/TestSessionCipher.ts"
import {
  type MemorySessionDatabase,
  memorySessionDatabase,
} from "../test-utils/TestSessionDatabase.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { statusOf } from "../test-utils/views.ts"
import { Engine } from "./engine.ts"
import { Caller } from "./protocol.ts"
import { UNENCRYPTED_NOT_SAVED } from "./sessionStore.ts"

const RUNBOOK = "/rb/runbook.mdx"
const FILE = "/data/sessions/db/sessions.db"
const blockId = Schema.decodeSync(BlockId)
const FORM = blockId("form")
const STEP = blockId("step")

const withEngine = <A, E>(
  program: Effect.Effect<A, E, Engine | Caller>,
  database: MemorySessionDatabase,
  cipher: TestCipherOptions = {},
): Promise<A> =>
  runOnQuickClock(
    program.pipe(
      Effect.provide(
        Engine.layer({
          registry: {
            ...TOY_REGISTRY,
            Run: defineTask({ ...TOY_REGISTRY.Run, run: () => Stream.empty }),
          },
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
      Effect.provide(testSessionStore({ database, cipher })),
      Effect.provide(
        Layer.succeed(
          FileSystem,
          testFileSystem(
            {
              [RUNBOOK]: [
                '<Form id="form">\n```yaml\n- name: region\n  type: string\n```\n</Form>',
                '<Run id="step" command="step" />',
              ].join("\n\n"),
            },
            ["/rb"],
          ),
        ),
      ),
      Effect.provideService(Caller, { origin: "person" }),
    ),
  )

const opened = Effect.gen(function* () {
  const engine = yield* Engine
  const result = yield* engine.openSession({ path: RUNBOOK })
  if (result._tag !== "Opened") return yield* Effect.die(new Error("The runbook did not open."))
  const { session, trust, notSaved } = result.session
  return {
    notSavedAtFirst: notSaved,
    notSaved: Effect.map(engine.getSession({ session }), (view) => view.notSaved),
    enter: (region: string) => engine.setValues({ session, block: FORM, values: { region } }),
    runStep: Effect.gen(function* () {
      yield* engine.trustSession({ session, hash: trust.hash })
      yield* engine.runBlock({ session, block: STEP })
      yield* engine.waitForBlock({ session, block: STEP, timeoutMillis: 5000 })
      return statusOf(yield* engine.getBlock({ session, block: STEP }))
    }),
  }
})

const notesOfUse = Effect.gen(function* () {
  const rb = yield* opened
  yield* rb.enter("eu-west-1")
  const entered = yield* rb.notSaved
  const ran = yield* rb.runStep
  return { notes: [rb.notSavedAtFirst, entered, yield* rb.notSaved], ran }
})

const inMemoryFor = (problem: DatabaseProblem): MemorySessionDatabase => {
  const database = memorySessionDatabase()
  database.keepInMemory({ file: FILE, problem })
  return database
}

const DONE = { _tag: "Done", outcome: "success" } as const

const PROBLEMS: ReadonlyArray<readonly [string, DatabaseProblem, ReadonlyArray<string>]> = [
  [
    "is damaged",
    { _tag: "Damaged", found: "file is not a database" },
    ["is damaged (file is not a database).", "move that file aside"],
  ],
  [
    "a newer Runbooks wrote",
    { _tag: "Newer", version: 99, reads: 3 },
    ["A newer version of Runbooks wrote", "start the newer version."],
  ],
  [
    "another program held at the start",
    { _tag: "Held" },
    ["Another program was using", "close that program"],
  ],
  [
    "can't be used for another reason",
    { _tag: "Unusable", why: "The folder can't be written." },
    ["Runbooks can't use", `${FILE}: The folder can't be written. What you do`],
  ],
]

describe("a session whose database is in memory", () => {
  for (const [which, problem, words] of PROBLEMS)
    it(`says from its first view on that it isn't saved, and why, for a database that ${which}`, async () => {
      const { notes, ran } = await withEngine(notesOfUse, inMemoryFor(problem))
      const [first] = notes
      expect(first?.message).toStartWith("This session is not being saved. ")
      for (const said of [FILE, "is kept until you quit Runbooks.", ...words])
        expect(first?.message).toContain(said)
      expect(first?.unencrypted).toBeUndefined()
      expect(ran).toEqual(DONE)
      expect(notes).toEqual([first, first, first])
    })

  it("says first that nothing can be encrypted, which loses what is done sooner", async () => {
    const { notes } = await withEngine(notesOfUse, inMemoryFor({ _tag: "Held" }), {
      available: false,
    })
    expect(notes).toEqual([UNENCRYPTED_NOT_SAVED, UNENCRYPTED_NOT_SAVED, UNENCRYPTED_NOT_SAVED])
  })

  it("says why a save was refused, and once one succeeds, why its database is in memory", async () => {
    const database = inMemoryFor({ _tag: "Held" })
    const { first, refused, after } = await withEngine(
      Effect.gen(function* () {
        const rb = yield* opened
        database.failing.add("putEvent")
        yield* rb.enter("eu-west-1")
        const whileRefused = yield* rb.notSaved
        database.failing.delete("putEvent")
        yield* rb.enter("eu-west-2")
        return { first: rb.notSavedAtFirst, refused: whileRefused, after: yield* rb.notSaved }
      }),
      database,
    )
    expect(refused?.message).toContain("could not putEvent")
    expect(first?.message).toContain(FILE)
    expect(after).toEqual(first)
  })
})

it("says nothing of a session whose database opened", async () => {
  const { notes, ran } = await withEngine(notesOfUse, memorySessionDatabase())
  expect(ran).toEqual(DONE)
  expect(notes).toEqual([undefined, undefined, undefined])
})
