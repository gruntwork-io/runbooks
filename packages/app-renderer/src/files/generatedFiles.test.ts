import { describe, expect, it } from "bun:test"
import { Effect, Queue, Schema } from "effect"
import { BlockView, SessionId } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { dies, fails, fakeMain } from "../fakeMain.ts"
import { makeLiveStore } from "../live.ts"
import { type GeneratedRead, makeGeneratedStore, readGenerated } from "./generatedFiles.ts"
import { writesKey } from "./reread.ts"

// The window reading the session's generated files for the Files panel,
// against a main that answers `GetGeneratedFiles` as a test says. Each
// value is the JSON main sends.

const SESSION = Schema.decodeSync(SessionId)("3fa85f64-5717-4562-b3fc-2c963f66afa6")
const FOLDER = "/work/3fa85f64/generated"

const read = (paths: ReadonlyArray<string>) => ({
  folder: FOLDER,
  files: paths.map((path) => ({ path, size: 1, content: { _tag: "Text" as const, text: path } })),
})

const view = (block: string, fields: Record<string, unknown> = {}) =>
  Schema.decodeUnknownSync(BlockView)({
    block,
    tag: "Example",
    class: "task",
    status: { _tag: "Idle" },
    actions: ["run"],
    outputs: {},
    ...fields,
  })

const blocksOf = (...views: ReadonlyArray<BlockView>) =>
  new Map(views.map((one) => [one.block, one] as const))

/** Long enough for an ask the window sent to reach main. */
const settle = Effect.sleep("30 millis")

describe("what changes when a block may have written the generated folder", () => {
  it("is its files and the kind of its status, not a log line", () => {
    const idle = writesKey(blocksOf(view("gen")))
    const created = [{ path: `${FOLDER}/a.txt`, change: "created" }]
    expect(writesKey(blocksOf(view("gen", { files: created })))).not.toBe(idle)
    expect(writesKey(blocksOf(view("gen", { status: { _tag: "Running" } })))).not.toBe(idle)
    // The same block view read again after a log line.
    expect(writesKey(blocksOf(view("gen")))).toBe(idle)
  })
})

describe("one read of the generated folder", () => {
  const once = (answer: unknown) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(makeEngineClient(fakeMain(() => answer).bridge), (engine) =>
          readGenerated(engine, SESSION),
        ),
      ).pipe(Effect.timeout("2 seconds")),
    )

  it("gives what the engine read", async () => {
    expect(await once(read(["README.md"]))).toEqual({
      _tag: "Read",
      generated: read(["README.md"]),
    })
  })

  it.each([
    [
      { _tag: "UnknownSession", session: SESSION },
      "This runbook's session closed, so the panel can't show the generated files.",
    ],
    [
      { _tag: "Forbidden", command: "GetGeneratedFiles", origin: "person", reason: "personOnly" },
      "The engine doesn't take a read of the generated files from this window, so the panel can't show the generated files.",
    ],
    [
      {
        _tag: "GeneratedFolderUnreadable",
        folder: FOLDER,
        message: `The generated folder ${FOLDER}, or a folder in it, could not be listed.`,
      },
      `The generated folder ${FOLDER}, or a folder in it, could not be listed.`,
    ],
  ])("says why it has nothing when the engine refuses: %o", async (error, message) => {
    expect(await once(fails(error))).toEqual({ _tag: "Failed", message })
  })

  it("says the engine failed when it dies", async () => {
    const shown = await once(dies({ name: "Error", message: "boom" }))
    expect(shown._tag).toBe("Failed")
    expect(shown._tag === "Failed" ? shown.message : "").toStartWith(
      "The engine failed, so the panel can't show the generated files:",
    )
  })
})

describe("the window following the generated folder", () => {
  it("reads it as it starts, and again once a block's files change, one read at a time", async () => {
    const answers: Array<(value: unknown) => void> = []
    const main = fakeMain((tag) =>
      tag === "GetGeneratedFiles"
        ? new Promise((resolve) => {
            answers.push(resolve)
          })
        : undefined,
    )
    const asked = () => main.asked.filter(({ tag }) => tag === "GetGeneratedFiles")
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* makeEngineClient(main.bridge)
          const live = makeLiveStore()
          live.set({ blocks: blocksOf(view("gen")) })
          const store = makeGeneratedStore(engine, SESSION, live)
          const seen: GeneratedRead[] = []
          const changes = yield* Queue.unbounded<void>()
          store.subscribe(() => {
            seen.push(store.get())
            Queue.offerUnsafe(changes, undefined)
          })
          yield* Effect.acquireRelease(Effect.sync(store.start), (stop) => Effect.sync(stop))
          expect(store.get()).toEqual({ _tag: "Reading" })
          yield* settle
          expect(asked()).toEqual([{ tag: "GetGeneratedFiles", payload: { session: SESSION } }])

          // A log line read again changes nothing; a run's files do. Two
          // changes while the first read is out cost one read after it.
          live.set({ blocks: blocksOf(view("gen")) })
          live.set({ blocks: blocksOf(view("gen", { status: { _tag: "Running" } })) })
          live.set({
            blocks: blocksOf(
              view("gen", { files: [{ path: `${FOLDER}/README.md`, change: "created" }] }),
            ),
          })
          yield* settle
          expect(asked()).toHaveLength(1)
          answers[0]?.(read([]))
          yield* Queue.take(changes)
          expect(store.get()).toEqual({ _tag: "Read", generated: { folder: FOLDER, files: [] } })
          yield* settle
          expect(asked()).toHaveLength(2)
          answers[1]?.(read(["README.md"]))
          yield* Queue.take(changes)
          expect(
            seen.map((shown) => (shown._tag === "Read" ? shown.generated.files.length : -1)),
          ).toEqual([0, 1])
          yield* settle
          expect(asked()).toHaveLength(2)
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
  })

  it("stops reading once stopped, even with a change waiting, and keeps no answer that comes after", async () => {
    const answers: Array<(value: unknown) => void> = []
    const main = fakeMain((tag) =>
      tag === "GetGeneratedFiles"
        ? new Promise((resolve) => {
            answers.push(resolve)
          })
        : undefined,
    )
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* makeEngineClient(main.bridge)
          const live = makeLiveStore()
          const store = makeGeneratedStore(engine, SESSION, live)
          const stop = store.start()
          yield* settle
          // A change while the read is out, which would read once more.
          live.set({ blocks: blocksOf(view("gen", { files: [] })) })
          stop()
          answers[0]?.(read(["late.txt"]))
          live.set({ blocks: blocksOf(view("gen", { status: { _tag: "Running" } })) })
          yield* settle
          expect(store.get()).toEqual({ _tag: "Reading" })
          expect(main.asked.filter(({ tag }) => tag === "GetGeneratedFiles")).toHaveLength(1)
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
  })
})
