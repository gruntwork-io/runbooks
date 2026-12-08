/**
 * A preview's markdown read in a worker thread of its own
 * (`nodePreviewParser`), from the worker's source: only a real thread
 * shows that ending it stops a parse while this thread runs on. Each
 * worker the layer starts is counted as it starts and as the layer ends it.
 */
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
import {
  MOST_WAITING_PREVIEWS,
  nodePreviewParser,
  PREVIEW_DEADLINE_MILLIS,
  PREVIEW_START_MILLIS,
} from "../../layers/NodePreviewParser.ts"

const REPOSITORY = path.resolve(import.meta.dir, "../../../../..")
const WORKER = path.resolve(import.meta.dir, "../../layers/previewParserWorker.ts")

/** The engine's bound on a preview's tree, as JSON. */
const MOST_TREE_CHARS = 24 * LIMITS.maxPreviewMarkdownChars

/**
 * How long past its deadline a refused preview may take: its worker's
 * start, which is not counted against the text, and this thread's wait for
 * its answer. A worker starts from its source in under 100 ms here.
 */
const MARGIN_MILLIS = 2_000

/**
 * Each worker started, in order: whether the layer has ended it. The layer
 * records the end as it calls `terminate`: a thread's `exit` event can come
 * seconds late, or not at all, when every core is busy.
 */
const workers: Array<{ terminated: boolean }> = []
class CountedWorker extends threads.Worker {
  readonly #counted: (typeof workers)[number]
  constructor(...args: ConstructorParameters<typeof threads.Worker>) {
    super(...args)
    this.#counted = { terminated: false }
    workers.push(this.#counted)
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

/** A worker script of the test's own, in its folder, that does what `lines` say. */
const script = (name: string, lines: ReadonlyArray<string>): string => {
  const file = path.join(folder, `${name}.ts`)
  fs.writeFileSync(file, [...lines, ""].join("\n"))
  return file
}

/** What came of `text`'s preview: its tree, why it was refused, or that reading it failed. */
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

/** What came of `text`'s preview read in process, on this thread. */
const inProcess = (text: string) =>
  Result.match(previewTree(text, MOST_TREE_CHARS), {
    onSuccess: (tree) => ({ _tag: "Tree" as const, tree }),
    onFailure: ({ reason }) => ({ _tag: "Refused" as const, reason }),
  })

/**
 * Texts under the most a preview takes, which the count of their parts
 * does not refuse, that take seconds to read in process: under Node 24,
 * `]` x 65,536 took 15 s, and lines with no marker after a list item 19 s.
 */
const SLOW = {
  "] x 65,536": "]".repeat(LIMITS.maxPreviewMarkdownChars),
  "lazy lines after a list item": `- a\n${"b\n".repeat((LIMITS.maxPreviewMarkdownChars - 4) / 2)}`,
}

describe("a preview's markdown, read in a worker thread of its own", () => {
  for (const [shape, text] of Object.entries(SLOW))
    it(`refuses ${shape} as too slow at its deadline, while this thread runs on, and ends its worker`, async () => {
      expect(text.length).toBe(LIMITS.maxPreviewMarkdownChars)
      const before = workers.length
      let ticks = 0
      const timer = setInterval(() => ticks++, 10)
      const started = performance.now()
      const outcome = await shared.runPromise(previewOf(text))
      const took = performance.now() - started
      clearInterval(timer)
      expect(outcome).toEqual({ _tag: "Refused", reason: "tooSlow" })
      expect(took).toBeGreaterThanOrEqual(PREVIEW_DEADLINE_MILLIS)
      expect(took).toBeLessThan(PREVIEW_DEADLINE_MILLIS + MARGIN_MILLIS)
      // A 10 ms timer, had the parse held this thread, would not have ticked at all.
      expect(ticks).toBeGreaterThan(PREVIEW_DEADLINE_MILLIS / 10 / 4)
      // Only ending its thread stops the parse.
      expect(workers.slice(before)).toEqual([{ terminated: true }])
    }, 20_000)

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
    for (const text of texts) {
      const expected = inProcess(text)
      expect(await shared.runPromise(previewOf(text))).toEqual(expected)
    }
    // Each of the three refusals the count, the nesting and the tree's size give is among them.
    expect(texts.map((text) => inProcess(text)._tag)).toEqual([
      "Tree",
      "Tree",
      "Tree",
      "Refused",
      "Refused",
      "Refused",
    ])
    expect(workers.slice(before)).toEqual(texts.map(() => ({ terminated: true })))
  }, 20_000)

  it("reads one text at a time: the next waits for it, and past the most that wait, one fails at once", async () => {
    const [slow, waited, past] = await shared.runPromise(
      Effect.gen(function* () {
        const before = workers.length
        const reading = yield* Effect.forkChild(previewOf(SLOW["] x 65,536"]))
        while (workers.length === before) yield* Effect.sleep("10 millis")
        const waiting = yield* Effect.forkChild(
          Effect.all(
            Array.from({ length: MOST_WAITING_PREVIEWS }, (_, at) => previewOf(`# ${at}`)),
            { concurrency: "unbounded" },
          ),
        )
        yield* Effect.sleep("100 millis")
        // The slow text is read and the most that may are waiting: no worker started for them.
        expect(workers.length).toBe(before + 1)
        const started = performance.now()
        const oneTooMany = yield* previewOf("# one too many")
        expect(performance.now() - started).toBeLessThan(PREVIEW_DEADLINE_MILLIS / 4)
        return [yield* Fiber.join(reading), yield* Fiber.join(waiting), oneTooMany] as const
      }),
    )
    expect(slow).toEqual({ _tag: "Refused", reason: "tooSlow" })
    expect(waited).toEqual(
      Array.from({ length: MOST_WAITING_PREVIEWS }, (_, at) => inProcess(`# ${at}`)),
    )
    expect(past).toEqual({ _tag: "Failed" })
  }, 20_000)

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
  }, 20_000)

  it("counts a text's time from when its worker has it, not while the worker starts", async () => {
    const slowStart = script("slowStart", [
      `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${PREVIEW_DEADLINE_MILLIS + 500})`,
      `await import(${JSON.stringify(WORKER)})`,
    ])
    const runtime = ManagedRuntime.make(nodePreviewParser(slowStart))
    try {
      expect(await runtime.runPromise(previewOf("# Summary"))).toEqual(inProcess("# Summary"))
    } finally {
      await runtime.dispose()
    }
  }, 20_000)
})

describe("a preview whose worker fails", () => {
  /** What came of a preview read by the worker at `worker`, and whether each worker it started was ended. */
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
        // The clock moves on until the preview ends: its wait may start after any one move.
        return yield* Effect.raceFirst(
          Fiber.join(reading),
          Effect.forever(Effect.andThen(TestClock.adjust(PREVIEW_START_MILLIS), Effect.yieldNow)),
        )
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(exit).toEqual(Exit.succeed({ _tag: "Failed" }))
    expect(ended).toBe(true)
  }, 20_000)
})
