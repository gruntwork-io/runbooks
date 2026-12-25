import { describe, expect, it, spyOn } from "bun:test"
import { DateTime, Effect, Queue, Schema } from "effect"
import { BlockView, SessionId } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { dies, fails, fakeMain } from "../fakeMain.ts"
import { makeLiveStore } from "../live.ts"
import {
  countsOf,
  type GeneratedRead,
  makeGeneratedStore,
  readGenerated,
} from "./generatedFiles.ts"
import { writesKey } from "./reread.ts"
import { quickTimers } from "../test-utils/quickTimers.ts"
import { withCanRun } from "../test-utils/canRun.ts"
quickTimers()

const SESSION = Schema.decodeSync(SessionId)("3fa85f64-5717-7562-b3fc-2c963f66afa6")
const FOLDER = "/work/3fa85f64/generated"

const read = (paths: ReadonlyArray<string>) => ({
  folder: FOLDER,
  files: paths.map((path) => ({ path, size: 1, content: { _tag: "Text" as const, text: path } })),
})

const view = (block: string, fields: Record<string, unknown> = {}) =>
  Schema.decodeUnknownSync(BlockView)(
    withCanRun({
      block,
      tag: "Example",
      class: "task",
      status: { _tag: "Idle" },
      actions: ["run"],
      outputs: {},
      ...fields,
    }),
  )

const blocksOf = (...views: ReadonlyArray<BlockView>) =>
  new Map(views.map((one) => [one.block, one] as const))

const settle = Effect.sleep("30 millis")

describe("what changes when a block may have written the generated folder", () => {
  it("is its files and the kind of its status, not a log line", () => {
    const idle = writesKey(blocksOf(view("gen")))
    const created = [{ path: `${FOLDER}/a.txt`, change: "created" }]
    expect(writesKey(blocksOf(view("gen", { files: created })))).not.toBe(idle)
    expect(writesKey(blocksOf(view("gen", { status: { _tag: "Running" } })))).not.toBe(idle)
    const line = { stream: "stdout", text: "made a.txt", at: DateTime.makeUnsafe(0) }
    const log = { run: "r-1", offset: 0, total: 1, lines: [line] }
    expect(writesKey(blocksOf(view("gen", { log })))).toBe(idle)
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

  it("counts a folder cut short as holding more", async () => {
    expect(countsOf(await once({ ...read(["a.txt"]), truncated: true }))).toEqual({
      files: 1,
      unreviewed: 0,
      more: true,
    })
    expect(countsOf(await once(read(["a.txt"])))).toEqual({ files: 1, unreviewed: 0 })
  })

  it("gives what the engine read", async () => {
    expect(await once(read(["README.md"]))).toEqual({
      _tag: "Read",
      generated: read(["README.md"]),
    })
  })

  it.each([
    [
      { _tag: "UnknownSession", session: SESSION },
      "This session is closed, so the panel can't show the generated files. Open it again with Switch Session.",
    ],
    [
      { _tag: "Forbidden", command: "GetGeneratedFiles", origin: "person", reason: "personOnly" },
      "Runbooks can't do that from this window, so the panel can't show the generated files. This is a fault in Runbooks: please report it. Details: GetGeneratedFiles",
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
      "Something in Runbooks failed, so the panel can't show the generated files.",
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

const EVERY = 37

const text = (path: string, body = path) => ({
  path,
  size: body.length,
  content: { _tag: "Text" as const, text: body },
})

const holding = (...files: ReadonlyArray<unknown>) => ({ folder: FOLDER, files })

const UNREADABLE = {
  _tag: "GeneratedFolderUnreadable",
  folder: FOLDER,
  message: `The generated folder ${FOLDER}, or a folder in it, could not be listed.`,
}

const timers = () => {
  const running = new Set<unknown>()
  let started = 0
  const set = globalThis.setInterval
  const clear = globalThis.clearInterval
  const setting = spyOn(globalThis, "setInterval").mockImplementation(((
    ...args: Parameters<typeof set>
  ) => {
    const timer = set(...args)
    if (args[1] === EVERY) {
      running.add(timer)
      started++
    }
    return timer
  }) as typeof set)
  const clearing = spyOn(globalThis, "clearInterval").mockImplementation(((
    timer: Parameters<typeof clear>[0],
  ) => {
    running.delete(timer)
    clear(timer)
  }) as typeof clear)
  return {
    running: () => running.size,
    started: () => started,
    restore: () => {
      setting.mockRestore()
      clearing.mockRestore()
    },
  }
}

interface Following {
  readonly store: ReturnType<typeof makeGeneratedStore>
  readonly live: ReturnType<typeof makeLiveStore>
  readonly halt: () => void
  readonly asked: () => number
}

const following = (
  answer: (tag: string) => unknown,
  everyMillis: number,
  body: (following: Following) => Effect.Effect<void>,
) => {
  const main = fakeMain(answer)
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const engine = yield* makeEngineClient(main.bridge)
        const live = makeLiveStore()
        const store = makeGeneratedStore(engine, SESSION, live, everyMillis)
        const halt = yield* Effect.acquireRelease(Effect.sync(store.start), (release) =>
          Effect.sync(release),
        )
        const asked = () => main.asked.filter(({ tag }) => tag === "GetGeneratedFiles").length
        yield* body({ store, live, halt, asked })
      }),
    ).pipe(Effect.timeout("4 seconds")),
  )
}

const until = (done: () => boolean) =>
  Effect.gen(function* () {
    while (!done()) yield* Effect.sleep("2 millis")
  })

const several = Effect.sleep("200 millis")

const filesShown = (shown: GeneratedRead) =>
  shown._tag === "Read" ? shown.generated.files.map(({ path }) => path) : undefined

const writes = (live: ReturnType<typeof makeLiveStore>, status: string) =>
  live.set({ blocks: blocksOf(view("gen", { status: { _tag: status } })) })

describe("the generated folder read on a timer", () => {
  it("is read again once it has held files, also while it holds none, and not once the store stops", async () => {
    const clock = timers()
    let answer = holding()
    try {
      await following(
        () => answer,
        EVERY,
        ({ store, live, halt, asked }) =>
          Effect.gen(function* () {
            yield* several
            expect([asked(), clock.started()]).toEqual([1, 0])

            answer = holding(text("a.txt"))
            writes(live, "Running")
            yield* until(() => asked() >= 4)
            expect([clock.running(), clock.started()]).toEqual([1, 1])

            answer = holding()
            yield* until(() => filesShown(store.get())?.length === 0)
            const empty = asked()
            yield* until(() => asked() >= empty + 3)
            expect([clock.running(), clock.started()]).toEqual([1, 1])

            answer = holding(text("b.txt"))
            yield* until(() => filesShown(store.get())?.[0] === "b.txt")
            halt()
            expect(clock.running()).toBe(0)
            const stopped = asked()
            yield* several
            expect(asked()).toBe(stopped)
          }),
      )
    } finally {
      clock.restore()
    }
  })

  const wrote = (path: string, change = "created") =>
    blocksOf(view("gen", { files: [{ path, change }] }))

  it.each(["created", "deleted"])(
    "is read again where a block's files say it had some, one %s, though it holds none, as a session opened again",
    async (change) => {
      let answer = holding()
      await following(
        () => answer,
        EVERY,
        ({ store, live, asked }) =>
          Effect.gen(function* () {
            yield* several
            expect(asked()).toBe(1)
            live.set({ blocks: wrote(`${FOLDER}/a.txt`, change) })
            yield* until(() => asked() >= 4)
            answer = holding(text("b.txt"))
            yield* until(() => filesShown(store.get())?.[0] === "b.txt")
          }),
      )
    },
  )

  it("is read again where the block's files are known before the first read", async () => {
    const main = fakeMain(() => holding())
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* makeEngineClient(main.bridge)
          const live = makeLiveStore()
          live.set({ blocks: wrote(`${FOLDER}/logs/run.log`) })
          const store = makeGeneratedStore(engine, SESSION, live, EVERY)
          yield* Effect.acquireRelease(Effect.sync(store.start), (stop) => Effect.sync(stop))
          yield* until(() => main.asked.length >= 3)
        }),
      ).pipe(Effect.timeout("4 seconds")),
    )
  })

  it("has no timer in a session that never had any, whatever its blocks wrote elsewhere", async () => {
    const clock = timers()
    try {
      await following(
        () => holding(),
        EVERY,
        ({ live, asked }) =>
          Effect.gen(function* () {
            yield* several
            live.set({ blocks: wrote("/work/3fa85f64/infra/main.tf") })
            yield* several
            live.set({ blocks: wrote(`${FOLDER}-other/a.txt`) })
            yield* several
            expect([asked(), clock.started()]).toEqual([3, 0])
          }),
      )
    } finally {
      clock.restore()
    }
  })

  it("is read again after a read that failed, saying what it showed before", async () => {
    let answer: unknown = holding(
      { ...text("a.txt"), review: { _tag: "Added" as const } },
      text("c.txt"),
    )
    await following(
      () => answer,
      EVERY,
      ({ store, asked }) =>
        Effect.gen(function* () {
          yield* until(() => store.get()._tag === "Read")
          answer = fails(UNREADABLE)
          yield* until(() => store.get()._tag === "Failed")
          const failed = store.get()
          expect(failed).toEqual({
            _tag: "Failed",
            message: UNREADABLE.message,
            had: { files: 2, unreviewed: 1 },
          })
          const before = asked()
          yield* until(() => asked() >= before + 3)
          expect(store.get()).toBe(failed)
          answer = holding(text("b.txt"))
          yield* until(() => store.get()._tag === "Read")
          expect(filesShown(store.get())).toEqual(["b.txt"])
        }),
    )
  })

  it("is read again after a first read that failed, which had no files to say of", async () => {
    let answer: unknown = fails(UNREADABLE)
    await following(
      () => answer,
      EVERY,
      ({ store, asked }) =>
        Effect.gen(function* () {
          yield* until(() => asked() >= 3)
          expect(store.get()).toEqual({ _tag: "Failed", message: UNREADABLE.message })
          answer = holding(text("a.txt"))
          yield* until(() => filesShown(store.get())?.length === 1)
        }),
    )
  })

  it("says it showed files through one failure after another, until a read finds none, and goes on reading", async () => {
    const clock = timers()
    let answer: unknown = holding(text("a.txt"))
    try {
      await following(
        () => answer,
        EVERY,
        ({ store, asked }) =>
          Effect.gen(function* () {
            yield* until(() => store.get()._tag === "Read")
            for (const message of [UNREADABLE.message, "Another reason."]) {
              answer = fails({ ...UNREADABLE, message })
              yield* until(() => {
                const shown = store.get()
                return shown._tag === "Failed" && shown.message === message
              })
              expect(store.get()).toEqual({
                _tag: "Failed",
                message,
                had: { files: 1, unreviewed: 0 },
              })
            }
            answer = holding()
            yield* until(() => filesShown(store.get())?.length === 0)
            expect(clock.running()).toBe(1)

            answer = fails(UNREADABLE)
            const before = asked()
            yield* until(() => asked() >= before + 3)
            expect(store.get()).toEqual({ _tag: "Failed", message: UNREADABLE.message })
          }),
      )
    } finally {
      clock.restore()
    }
  })

  it("has one timer when it is stopped and started again with files shown", async () => {
    const clock = timers()
    try {
      await following(
        () => holding(text("a.txt")),
        EVERY,
        ({ store, halt, asked }) =>
          Effect.gen(function* () {
            yield* until(() => clock.running() === 1)
            halt()
            expect(clock.running()).toBe(0)
            const stop = store.start()
            expect(clock.running()).toBe(1)
            const before = asked()
            yield* until(() => asked() >= before + 3)
            expect(clock.running()).toBe(1)
            stop()
            expect(clock.running()).toBe(0)
          }),
      )
    } finally {
      clock.restore()
    }
  })

  it("has one read out at a time, however long it takes", async () => {
    const answers: Array<(value: unknown) => void> = []
    await following(
      () =>
        new Promise((resolve) => {
          answers.push(resolve)
        }),
      EVERY,
      ({ asked }) =>
        Effect.gen(function* () {
          yield* until(() => answers.length === 1)
          answers[0]?.(holding(text("a.txt")))
          yield* until(() => answers.length === 2)
          yield* several
          expect(asked()).toBe(2)
          answers[1]?.(holding(text("a.txt")))
          yield* until(() => answers.length === 3)
          yield* several
          expect(asked()).toBe(3)
        }),
    )
  })

  it("keeps the newer answer when the timer's earlier read answers after it", async () => {
    const answers: Array<(value: unknown) => void> = []
    const marked = { ...text("a.txt"), review: { _tag: "Added" as const } }
    await following(
      (tag) =>
        tag === "ReviewGeneratedFiles"
          ? null
          : new Promise((resolve) => {
              answers.push(resolve)
            }),
      EVERY,
      ({ store }) =>
        Effect.gen(function* () {
          yield* until(() => answers.length === 1)
          answers[0]?.(holding(marked))
          yield* until(() => answers.length === 2)
          store.review([{ path: "a.txt" }])
          yield* until(() => answers.length === 3)
          answers[2]?.(holding(text("new.txt")))
          yield* until(() => filesShown(store.get())?.[0] === "new.txt")
          answers[1]?.(holding(text("old.txt")))
          yield* settle
          expect(filesShown(store.get())).toEqual(["new.txt"])
        }),
    )
  })
})

const HASH = "a".repeat(64)

const LINES = { additions: 1, deletions: 0, changed: [{ from: 1, to: 1 }], removedBefore: [] }

const BASE = holding(
  { ...text("a.txt"), hash: HASH, review: { _tag: "Modified", lines: LINES } },
  { path: "b.bin", size: 2, content: { _tag: "Unreadable", reason: "It could not be read." } },
)

const changing = (at: number, fields: Record<string, unknown>) =>
  holding(...BASE.files.map((file, i) => (i === at ? { ...(file as object), ...fields } : file)))

describe("an answer beside the one shown", () => {
  const afterReading = (next: unknown, from: unknown = BASE) => {
    let answer: unknown = from
    let same = false
    return following(
      () => answer,
      60_000,
      ({ store, asked }) =>
        Effect.gen(function* () {
          yield* until(() => store.get()._tag === "Read")
          const first = store.get()
          answer = next
          store.refresh()
          yield* until(() => asked() === 2)
          yield* settle
          same = store.get() === first
        }),
    ).then(() => same)
  }

  it("is the same one when it says the same, and another one when only a file's name changed", async () => {
    expect(await afterReading(structuredClone(BASE))).toBe(true)
    const named = (path: string) => holding({ ...(BASE.files[0] as object), path })
    expect(await afterReading(named("b.txt"), named("a.txt"))).toBe(false)
  })

  it.each([
    [
      "a file's text",
      changing(0, { content: { _tag: "Text", text: "other" }, hash: "b".repeat(64) }),
    ],
    ["a file's size", changing(0, { size: 9 })],
    ["a file's content", changing(0, { content: { _tag: "Binary" } })],
    ["why a file can't be read", changing(1, { content: { _tag: "Unreadable", reason: "No." } })],
    ["a review gone", changing(0, { review: undefined })],
    [
      "a review's lines",
      changing(0, { review: { _tag: "Modified", lines: { ...LINES, additions: 2 } } }),
    ],
    ["a new file", holding(...BASE.files, text("c.txt"))],
    ["a deleted file", holding(BASE.files[0])],
    ["a folder cut short", { ...BASE, truncated: true }],
    ["another folder", { ...BASE, folder: "/elsewhere" }],
  ])("is another one for %s", async (_what, next) => {
    expect(await afterReading(next)).toBe(false)
  })

  it("shows a file that couldn't be read for one turn, then its text", async () => {
    let answer: unknown = holding(text("a.txt"))
    await following(
      () => answer,
      EVERY,
      ({ store }) =>
        Effect.gen(function* () {
          const content = () => {
            const shown = store.get()
            return shown._tag === "Read" ? shown.generated.files[0]?.content : undefined
          }
          yield* until(() => content() !== undefined)
          answer = holding({
            path: "a.txt",
            size: 0,
            content: { _tag: "Unreadable", reason: "It is no longer there." },
          })
          yield* until(() => content()?._tag === "Unreadable")
          answer = holding(text("a.txt", "new"))
          yield* until(() => content()?._tag === "Text")
          expect(content()).toEqual({ _tag: "Text", text: "new" })
        }),
    )
  })
})

describe("a read answered while a review is out", () => {
  it("brings back no mark of a file reviewed, but marks one that changed since", async () => {
    const marked = (hash: string) => ({
      ...text("a.txt"),
      hash,
      review: { _tag: "Added" as const },
    })
    let answer = holding(marked(HASH))
    let reviewed: ((value: unknown) => void) | undefined
    await following(
      (tag) =>
        tag === "ReviewGeneratedFiles"
          ? new Promise((resolve) => {
              reviewed = resolve
            })
          : answer,
      EVERY,
      ({ store, asked }) =>
        Effect.gen(function* () {
          const mark = () => {
            const shown = store.get()
            return shown._tag === "Read" ? shown.generated.files[0]?.review : undefined
          }
          yield* until(() => mark() !== undefined)
          store.review([{ path: "a.txt", hash: HASH }])
          const before = asked()
          yield* until(() => asked() >= before + 3)
          expect(mark()).toBeUndefined()

          answer = holding(marked("b".repeat(64)))
          yield* until(() => mark() !== undefined)

          answer = holding(marked(HASH))
          yield* until(() => mark() === undefined)
          reviewed?.(null)
          yield* until(() => mark() !== undefined)
        }),
    )
  })

  it("keeps the files of each of two reviews unmarked until its own answer", async () => {
    const added = (path: string) => ({ ...text(path), review: { _tag: "Added" as const } })
    const answers: Array<(value: unknown) => void> = []
    await following(
      (tag) =>
        tag === "ReviewGeneratedFiles"
          ? new Promise((resolve) => {
              answers.push(resolve)
            })
          : holding(added("a.txt"), added("b.txt")),
      EVERY,
      ({ store, asked }) =>
        Effect.gen(function* () {
          const marked = () => {
            const shown = store.get()
            return shown._tag === "Read"
              ? shown.generated.files.flatMap(({ path, review }) => (review ? [path] : []))
              : undefined
          }
          yield* until(() => marked()?.length === 2)
          store.review([{ path: "a.txt" }])
          store.review([{ path: "b.txt" }])
          yield* until(() => answers.length === 2)
          const before = asked()
          yield* until(() => asked() >= before + 2)
          expect(marked()).toEqual([])
          answers[1]?.(null)
          yield* until(() => marked()?.length !== 0)
          expect(marked()).toEqual(["b.txt"])
          answers[0]?.(fails({ _tag: "UnknownSession", session: SESSION }))
          yield* until(() => marked()?.length === 2)
        }),
    )
  })

  it("takes no answer of a read asked before the review, which comes after the review's own", async () => {
    const marked = { ...text("a.txt"), review: { _tag: "Added" as const } }
    const answers: Array<(value: unknown) => void> = []
    await following(
      (tag) =>
        tag === "ReviewGeneratedFiles"
          ? null
          : new Promise((resolve) => {
              answers.push(resolve)
            }),
      EVERY,
      ({ store }) =>
        Effect.gen(function* () {
          yield* until(() => answers.length === 1)
          answers[0]?.(holding(marked))
          yield* until(() => answers.length === 2)
          store.review([{ path: "a.txt" }])
          const reviewed = store.get()
          yield* until(() => answers.length === 3)
          answers[1]?.(holding(marked))
          yield* settle
          expect(store.get()).toBe(reviewed)
          answers[2]?.(holding(text("a.txt", "new")))
          yield* until(() => store.get() !== reviewed)
          expect(store.get()).toEqual({
            _tag: "Read",
            generated: holding(text("a.txt", "new")),
          } as GeneratedRead)
        }),
    )
  })
})
