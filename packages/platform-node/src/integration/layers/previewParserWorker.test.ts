import { afterAll, describe, expect, it, mock } from "bun:test"
import * as threads from "node:worker_threads"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Exit, Fiber, ManagedRuntime, Result } from "effect"
import { TestClock } from "effect/testing"
import { previewTree } from "@runbooks/core/document/markdown"
import { MAX_INLINE_MARKS } from "@runbooks/core/document/markdownWork"
import { MAX_NESTING } from "@runbooks/core/document/mdx"
import { LIMITS } from "@runbooks/core/protocol"
import { PreviewParser } from "@runbooks/core/services/PreviewParser"
import { settle } from "@runbooks/core/test-utils/settle"
import {
  MOST_WAITING_PREVIEWS,
  nodePreviewParser,
  PREVIEW_DEADLINE_MILLIS,
  PREVIEW_START_MILLIS,
} from "../../layers/NodePreviewParser.ts"

const REPOSITORY = path.resolve(import.meta.dir, "../../../../..")
const WORKER = path.resolve(import.meta.dir, "../../layers/previewParserWorker.ts")

const MOST_TREE_CHARS = LIMITS.maxPreviewTreeChars

const TICK_MILLIS = 10

/** A thread's `exit` event can come seconds late, or never, when every core is busy, so `terminate` is recorded. */
const workers: Array<{ terminated: boolean }> = []
/** Resolves once the newest worker says it has its text. */
let hasText = Promise.resolve()
class CountedWorker extends threads.Worker {
  readonly #counted: (typeof workers)[number]
  constructor(...args: ConstructorParameters<typeof threads.Worker>) {
    super(...args)
    this.#counted = { terminated: false }
    workers.push(this.#counted)
    hasText = new Promise((resolve) => {
      this.once("message", () => resolve())
    })
  }
  override terminate() {
    this.#counted.terminated = true
    return super.terminate()
  }
}
void mock.module("node:worker_threads", () => ({ ...threads, Worker: CountedWorker }))

const shared = ManagedRuntime.make(nodePreviewParser(WORKER))
const folder = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "runbooks-preview-worker-"))
afterAll(async () => {
  await shared.dispose()
  fs.rmSync(folder, { recursive: true, force: true })
})

const script = (name: string, lines: ReadonlyArray<string>): string => {
  const file = path.join(folder, `${name}.ts`)
  fs.writeFileSync(file, [...lines, ""].join("\n"))
  return file
}

const previewOf = (text: string) =>
  Effect.gen(function* () {
    const parser = yield* PreviewParser
    return yield* parser.parse(text, MOST_TREE_CHARS)
  }).pipe(
    Effect.map((tree) => ({ _tag: "Tree" as const, tree })),
    Effect.catchTags({
      MarkdownNotPreviewed: ({ reason }) => Effect.succeed({ _tag: "Refused" as const, reason }),
      PreviewFailed: () => Effect.succeed({ _tag: "Failed" as const }),
    }),
  )

const untilOneStartsAfter = (before: number) =>
  Effect.gen(function* () {
    while (workers.length === before) yield* Effect.yieldNow
  })

/** The preview of `text`, once a worker has it and its deadline runs on the caller's clock. */
const beingRead = (text: string) =>
  Effect.gen(function* () {
    const before = workers.length
    const preview = yield* Effect.forkChild(previewOf(text))
    yield* untilOneStartsAfter(before)
    yield* Effect.promise(() => hasText)
    yield* settle
    return preview
  })

const inProcess = (text: string) =>
  Result.match(previewTree(text, MOST_TREE_CHARS), {
    onSuccess: (tree) => ({ _tag: "Tree" as const, tree }),
    onFailure: ({ reason }) => ({ _tag: "Refused" as const, reason }),
  })

/** Under Node 24, `]` x 65,536 took 15 s to read in process, and lines with no marker after a list item 19 s. */
const SLOW = {
  "] x 65,536": "]".repeat(LIMITS.maxPreviewMarkdownChars),
  "lazy lines after a list item": `- a\n${"b\n".repeat((LIMITS.maxPreviewMarkdownChars - 4) / 2)}`,
}

/** Real time this thread's timer is watched for while a worker reads: the whole deadline for one text. */
const WATCHED_MILLIS = {
  "] x 65,536": PREVIEW_DEADLINE_MILLIS,
  "lazy lines after a list item": 200,
}

describe("a preview's markdown, read in a worker thread of its own", () => {
  for (const shape of ["] x 65,536", "lazy lines after a list item"] as const)
    it(`refuses ${shape} as too slow at its deadline, while this thread runs on, and ends its worker`, async () => {
      const text = SLOW[shape]
      expect(text.length).toBe(LIMITS.maxPreviewMarkdownChars)
      const before = workers.length
      let ticks = 0
      const { justBefore, outcome } = await shared.runPromise(
        Effect.gen(function* () {
          const preview = yield* beingRead(text)
          const timer = setInterval(() => ticks++, TICK_MILLIS)
          yield* TestClock.adjust(PREVIEW_DEADLINE_MILLIS - 1)
          yield* Effect.promise(() => Bun.sleep(WATCHED_MILLIS[shape]))
          clearInterval(timer)
          const early = preview.pollUnsafe()
          yield* TestClock.adjust(1)
          return { justBefore: early, outcome: yield* Fiber.join(preview) }
        }).pipe(Effect.provide(TestClock.layer())),
      )
      expect(justBefore).toBeUndefined()
      expect(outcome).toEqual({ _tag: "Refused", reason: "tooSlow" })
      expect(ticks).toBeGreaterThan(WATCHED_MILLIS[shape] / TICK_MILLIS / 4)
      expect(workers.slice(before)).toEqual([{ terminated: true }])
    })

  it("gives a text the tree, or the refusal, the parser in process gives, and ends each worker once it answers", async () => {
    const readme = fs.readFileSync(path.join(REPOSITORY, "README.md"), "utf8")
    const docs = fs.readFileSync(
      path.join(REPOSITORY, "docs/src/content/docs/authoring/testing.mdx"),
      "utf8",
    )
    const texts = [
      readme,
      docs,
      "# Summary\n\n- Adds the VPC module <b>now</b>\n\n| a | b |\n| - | - |\n| 1 | 2 |",
      "*a ".repeat(MAX_INLINE_MARKS + 1),
      `${"> ".repeat(MAX_NESTING)}x`,
      ">a\n\n".repeat(LIMITS.maxPreviewMarkdownChars / 4),
    ]
    const before = workers.length
    const parsed = texts.map((text) => ({ text, expected: inProcess(text) }))
    for (const { text, expected } of parsed) {
      // The clock stands still: how long a text takes is not what this compares.
      const read = previewOf(text).pipe(Effect.provide(TestClock.layer()))
      expect(await shared.runPromise(read)).toEqual(expected)
    }
    expect(parsed.map(({ expected }) => expected._tag)).toEqual([
      "Tree",
      "Tree",
      "Tree",
      "Refused",
      "Refused",
      "Refused",
    ])
    expect(workers.slice(before)).toEqual(texts.map(() => ({ terminated: true })))
  })

  it("reads one text at a time: the next waits for it, and past the most that wait, one fails at once", async () => {
    const [slow, waited, past] = await shared.runPromise(
      Effect.gen(function* () {
        const before = workers.length
        const reading = yield* beingRead(SLOW["] x 65,536"])
        const waiting = yield* Effect.forkChild(
          Effect.all(
            Array.from({ length: MOST_WAITING_PREVIEWS }, (_, at) => previewOf(`# ${at}`)),
            { concurrency: "unbounded" },
          ),
        )
        yield* settle
        expect(workers.length).toBe(before + 1)
        const oneTooMany = yield* previewOf("# one too many")
        yield* TestClock.adjust(PREVIEW_DEADLINE_MILLIS)
        return [yield* Fiber.join(reading), yield* Fiber.join(waiting), oneTooMany] as const
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(slow).toEqual({ _tag: "Refused", reason: "tooSlow" })
    expect(waited).toEqual(
      Array.from({ length: MOST_WAITING_PREVIEWS }, (_, at) => inProcess(`# ${at}`)),
    )
    expect(past).toEqual({ _tag: "Failed" })
  })

  it("ends the worker of a preview the caller stops, and reads the next in a fresh one", async () => {
    const before = workers.length
    const stoppedAfter = await shared.runPromise(
      Effect.gen(function* () {
        const reading = yield* Effect.forkChild(previewOf(SLOW["] x 65,536"]))
        while (workers.length === before) yield* Effect.sleep("10 millis")
        yield* Effect.sleep("200 millis")
        const started = performance.now()
        yield* Fiber.interrupt(reading)
        return performance.now() - started
      }),
    )
    expect(workers.slice(before)).toEqual([{ terminated: true }])
    expect(stoppedAfter).toBeLessThan(PREVIEW_DEADLINE_MILLIS / 4)
    expect(await shared.runPromise(previewOf("# next"))).toEqual(inProcess("# next"))
  })

  it("counts a text's time from when its worker has it, not while the worker starts", async () => {
    const may = path.join(folder, "may-start")
    const slowStart = script("slowStart", [
      'import fs from "node:fs"',
      `while (!fs.existsSync(${JSON.stringify(may)}))`,
      "  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)",
      `await import(${JSON.stringify(WORKER)})`,
    ])
    const runtime = ManagedRuntime.make(nodePreviewParser(slowStart))
    try {
      const outcome = await runtime.runPromise(
        Effect.gen(function* () {
          const before = workers.length
          const preview = yield* Effect.forkChild(previewOf("# Summary"))
          yield* untilOneStartsAfter(before)
          yield* settle
          yield* TestClock.adjust(PREVIEW_DEADLINE_MILLIS + 500)
          fs.writeFileSync(may, "")
          return yield* Fiber.join(preview)
        }).pipe(Effect.provide(TestClock.layer())),
      )
      expect(outcome).toEqual(inProcess("# Summary"))
    } finally {
      await runtime.dispose()
    }
  })
})

describe("a preview whose worker fails", () => {
  const failedWith = async (worker: string, effect = previewOf("# Summary")) => {
    const runtime = ManagedRuntime.make(nodePreviewParser(worker))
    const before = workers.length
    try {
      const exit = await runtime.runPromiseExit(effect)
      return { exit, ended: workers.slice(before).every(({ terminated }) => terminated) }
    } finally {
      await runtime.dispose()
    }
  }

  // Three unheard failures, at PREVIEW_START_MILLIS each, would end too close to the common limit to fail.
  it("fails the preview, with no defect, when the worker can't start, ends, says what it does not send, or sends too large a tree", async () => {
    const cases = {
      missing: path.join(folder, "missing.ts"),
      exits: script("exits", ["process.exit(3)"]),
      throws: script("throws", ['throw new Error("not this time")']),
      unreadable: script("unreadable", [
        'import { parentPort } from "node:worker_threads"',
        'parentPort.postMessage({ _tag: "Reading" })',
        'parentPort.postMessage({ _tag: "Rendered" })',
        'parentPort.on("message", () => {})',
      ]),
      tooLarge: script("tooLarge", [
        'import { parentPort, workerData } from "node:worker_threads"',
        'parentPort.postMessage({ _tag: "Reading" })',
        'parentPort.postMessage({ _tag: "Previewed", tree: JSON.stringify({ type: "root", value: "x".repeat(workerData.mostTreeChars) }) })',
        'parentPort.on("message", () => {})',
      ]),
    }
    for (const [name, worker] of Object.entries(cases)) {
      const { exit, ended } = await failedWith(worker)
      expect({ name, exit }).toEqual({ name, exit: Exit.succeed({ _tag: "Failed" }) })
      expect({ name, ended }).toEqual({ name, ended: true })
    }
  }, 20_000)

  it("fails the preview and ends a worker that does not start in time", async () => {
    const silent = script("silent", ["setInterval(() => {}, 1_000)"])
    const { exit, ended } = await failedWith(
      silent,
      Effect.gen(function* () {
        const reading = yield* Effect.forkChild(previewOf("# Summary"))
        return yield* Effect.raceFirst(
          Fiber.join(reading),
          Effect.forever(Effect.andThen(TestClock.adjust(PREVIEW_START_MILLIS), Effect.yieldNow)),
        )
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(exit).toEqual(Exit.succeed({ _tag: "Failed" }))
    expect(ended).toBe(true)
    expect(PREVIEW_START_MILLIS).toBe(10_000)
  })
})
