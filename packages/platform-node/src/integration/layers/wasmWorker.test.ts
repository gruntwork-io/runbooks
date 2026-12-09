/**
 * A single template's render in the boilerplate WASM's worker thread
 * (`nodeWasmRuntime`), against the vendored WASM itself: only the real
 * build holds its thread while it renders, so only it shows that ending the
 * thread stops a render. Each worker the runtime starts is the real one,
 * counted as it starts and ends.
 */
import { afterAll, describe, expect, it, mock } from "bun:test"
import * as threads from "node:worker_threads"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Cause, Effect, Exit, Fiber, FiberMap, Layer, ManagedRuntime, Option, Result } from "effect"
import { TestClock } from "effect/testing"
import { RenderError } from "@runbooks/core/errors"
import { LIMITS } from "@runbooks/core/protocol"
import { BoilerplateRenderer } from "@runbooks/core/services/BoilerplateRenderer"
import { WasmRuntime } from "@runbooks/core/services/WasmRuntime"
import { nodeWasmRuntime } from "../../layers/NodeWasmRuntime.ts"
import { NodeFileSystemLive } from "../../layers/NodeFileSystem.ts"
import { ChildProcessSpawnerLive } from "../../layers/ChildProcessSpawner.ts"
import { wasmBoilerplate } from "../../layers/WasmBoilerplate.ts"

const REPOSITORY = path.resolve(import.meta.dir, "../../../../..")
const VENDORED = path.join(REPOSITORY, "resources/wasm")
const FETCH = "Run `just fetch-boilerplate` before these tests."
const WORKER = path.resolve(import.meta.dir, "../../layers/wasmWorker.ts")

/**
 * Each worker started, in order: whether the runtime has ended it, and
 * whether it has ended. A test asks whether the runtime ended a worker,
 * which it records as it calls `terminate`: a thread's `exit` event can
 * come seconds late, or not at all, when every core is busy.
 */
const workers: Array<{ terminated: boolean; ended: boolean }> = []
class CountedWorker extends threads.Worker {
  readonly #counted: (typeof workers)[number]
  constructor(...args: ConstructorParameters<typeof threads.Worker>) {
    super(...args)
    const worker = { terminated: false, ended: false }
    this.once("exit", () => {
      worker.ended = true
    })
    this.#counted = worker
    workers.push(worker)
  }
  override terminate() {
    this.#counted.terminated = true
    return super.terminate()
  }
}
void mock.module("node:worker_threads", () => ({ ...threads, Worker: CountedWorker }))

/** The workers the runtimes have not ended: the shared runtime's alone, once a test has rendered in it. */
const unended = () => workers.filter((worker) => !worker.terminated && !worker.ended)

/** The renderer over the vendored WASM, in a runtime of its own; the CLI is never run here. */
const runtimeOver = (worker = WORKER) =>
  ManagedRuntime.make(
    wasmBoilerplate({ path: path.join(VENDORED, "no-cli"), whenMissing: FETCH }).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          NodeFileSystemLive,
          ChildProcessSpawnerLive,
          nodeWasmRuntime({ folder: VENDORED, whenMissing: FETCH, worker }),
        ),
      ),
    ),
  )

/**
 * The bounds TemplateInline renders its file within: the engine's time
 * for a render a block shows, and the most characters it shows.
 */
const PREVIEW = { timeLimitMillis: LIMITS.previewTimeLimitMillis, maxChars: 262_144 }

/**
 * What a render of `template` within `bounds` gave: its text, cut, and
 * the whole text's length; that it took too long; or its failure.
 */
const previewOf = (
  template: string,
  bounds: { readonly timeLimitMillis: number; readonly maxChars: number } = PREVIEW,
) =>
  Effect.gen(function* () {
    const renderer = yield* BoilerplateRenderer
    return yield* renderer.renderPreview(template, {}, bounds).pipe(
      Effect.map(({ text, length }) => ({ _tag: "Rendered" as const, text, length })),
      Effect.catch((error) =>
        Effect.succeed(
          error.tookTooLong === true
            ? ({ _tag: "TookTooLong" } as const)
            : ({ _tag: "Failed", message: error.message } as const),
        ),
      ),
    )
  })

/** The strict render of `template` with `variables`, as a run's is. */
const renderWith = (template: string, variables: Record<string, unknown> = {}) =>
  Effect.gen(function* () {
    const renderer = yield* BoilerplateRenderer
    return yield* renderer.renderFileStrict(template, variables)
  })

/** A million characters: past a preview's bound, and quick to render. */
const MILLION = '{{ repeat 1000000 "x" }}'

/** Ten billion characters, asked for ten million at a time: past what Go's heap can hold in the WASM's memory. */
const OUT_OF_MEMORY = '{{ range until 1000000 }}{{ repeat 10000000 "x" }}{{ end }}'

/**
 * The time limit OUT_OF_MEMORY's render is given: far past the 0.3 to 0.5 s
 * it takes on a laptop, 1.0 to 1.7 s at background priority, and the over
 * 2 s a CI runner took, so it fails for its memory, not its time.
 */
const OUT_OF_MEMORY_LIMIT_MILLIS = 12_000

/** Four hundred million iterations: far past the engine's limit on any machine. */
const ENDLESS = "{{ range until 20000 }}{{ range until 20000 }}x{{ end }}{{ end }}"

const shared = runtimeOver()
afterAll(() => shared.dispose())

describe("a template's render, in a worker thread of its own", () => {
  it("is cut at the engine's limit while this thread runs on, and the next render renders in a fresh worker", async () => {
    expect(await shared.runPromise(renderWith("{{ .a }}", { a: "loaded" }))).toBe("loaded")
    const running = unended()
    expect(running).toHaveLength(1)
    const before = workers.length
    let ticks = 0
    const timer = setInterval(() => ticks++, 10)
    const started = performance.now()
    const view = await shared.runPromise(previewOf(ENDLESS))
    const took = performance.now() - started
    clearInterval(timer)
    expect(view).toEqual({ _tag: "TookTooLong" })
    expect(took).toBeGreaterThanOrEqual(LIMITS.previewTimeLimitMillis)
    expect(took).toBeLessThan(LIMITS.previewTimeLimitMillis + 1_000)
    // A 10 ms timer, had the render held this thread, would not have ticked at all.
    expect(ticks).toBeGreaterThan(LIMITS.previewTimeLimitMillis / 10 / 2)
    // The cut render's worker is ended: only that stops Go's render.
    expect(running[0]?.terminated).toBe(true)
    expect(await shared.runPromise(renderWith("{{ .a }}", { a: "next" }))).toBe("next")
    expect(workers.length).toBe(before + 1)
  }, 20_000)

  // Each block keeps only its latest read, so one waits behind at most one
  // render of each other block: a render queued behind an endless one is
  // not cut for that wait.
  it("times a render from when it has the worker, so one queued behind a render cut at its limit renders", async () => {
    // A worker that has loaded, whatever the tests before left.
    await shared.runPromise(renderWith("warm"))
    const before = workers.length
    const views = await shared.runPromise(
      Effect.all([previewOf(ENDLESS), previewOf('still {{ "renders" }}')], {
        concurrency: "unbounded",
      }),
    )
    expect(views).toEqual([
      { _tag: "TookTooLong" },
      { _tag: "Rendered", text: "still renders", length: 13 },
    ])
    // The cut render's worker ended, and the queued one rendered in a fresh one.
    expect(workers.length).toBe(before + 1)
  }, 20_000)

  it("times a render from when its worker has loaded, not while the worker loads", async () => {
    const folder = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "runbooks-slow-worker-"))
    const slow = path.join(folder, "slowWorker.ts")
    // A worker that takes longer than the limit to load: it blocks its thread, then loads as the real one.
    fs.writeFileSync(
      slow,
      [
        `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${LIMITS.previewTimeLimitMillis + 500})`,
        `await import(${JSON.stringify(WORKER)})`,
        "",
      ].join("\n"),
    )
    const runtime = runtimeOver(slow)
    try {
      const view = await runtime.runPromise(previewOf('still {{ "renders" }}'))
      expect(view).toEqual({ _tag: "Rendered", text: "still renders", length: 13 })
    } finally {
      await runtime.dispose()
      fs.rmSync(folder, { recursive: true, force: true })
    }
  }, 20_000)

  // Go's os/user reads the user and group ids as its program starts, and Node and Bun define
  // them on POSIX alone: with none, Go panics before the WASM registers its render.
  it("renders in a worker whose process has none of the POSIX ids, as on Windows", async () => {
    const folder = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "runbooks-windows-"))
    const windows = path.join(folder, "windowsWorker.ts")
    fs.writeFileSync(
      windows,
      [
        'for (const id of ["getuid", "getgid", "geteuid", "getegid", "getgroups"])',
        "  Reflect.deleteProperty(process, id)",
        `await import(${JSON.stringify(WORKER)})`,
        "",
      ].join("\n"),
    )
    const runtime = runtimeOver(windows)
    try {
      const view = await runtime.runPromise(previewOf('{{ "renders" }} without ids'))
      expect(view).toEqual({ _tag: "Rendered", text: "renders without ids", length: 19 })
    } finally {
      await runtime.dispose()
      fs.rmSync(folder, { recursive: true, force: true })
    }
  }, 20_000)

  // The whole text stays in the worker: only what a block shows crosses to this thread.
  it("posts back at most the characters asked for, with the whole text's length", async () => {
    const worker = new threads.Worker(WORKER, {
      workerData: { folder: VENDORED, whenMissing: FETCH, maxMemoryBytes: 1024 * 1024 * 1024 },
    })
    try {
      const next = () =>
        new Promise<unknown>((resolve, reject) => {
          worker.once("message", resolve)
          worker.once("error", reject)
        })
      expect(await next()).toEqual({ _tag: "Loaded" })
      const reply = next()
      worker.postMessage({ template: MILLION, varsJSON: "{}", maxChars: 10 })
      expect(await reply).toEqual({
        _tag: "Rendered",
        text: "x".repeat(10),
        length: 1_000_000,
        memoryBytes: expect.any(Number),
      })
      // Never half of a character past U+FFFF: one across the cut is left out whole.
      const astral = next()
      worker.postMessage({ template: `${"x".repeat(9)}\u{1f600}`, varsJSON: "{}", maxChars: 10 })
      expect(await astral).toEqual({
        _tag: "Rendered",
        text: "x".repeat(9),
        length: 11,
        memoryBytes: expect.any(Number),
      })
    } finally {
      await worker.terminate()
    }
  }, 20_000)

  it("says how long each bounded render had the worker: not its wait behind another, and its limit for one stopped there", async () => {
    const bounds = { timeLimitMillis: 400, maxChars: 10 }
    const [stopped, queued, working] = await shared.runPromise(
      Effect.gen(function* () {
        const renderer = yield* BoilerplateRenderer
        const [cut, waited] = yield* Effect.all(
          [
            Effect.flip(renderer.renderPreview(ENDLESS, {}, bounds)),
            renderer.renderPreview('{{ "quick" }}', {}, bounds),
          ],
          { concurrency: "unbounded" },
        )
        const started = performance.now()
        const long = yield* renderer.renderPreview(
          "{{ range until 300000 }}x{{ end }}",
          {},
          { ...bounds, timeLimitMillis: LIMITS.previewTimeLimitMillis },
        )
        return [cut, waited, { ...long, wall: performance.now() - started }] as const
      }),
    )
    expect(stopped).toMatchObject({ tookTooLong: true, millis: 400 })
    expect(queued.text).toBe("quick")
    // It waited 400 ms behind the endless one, and a fresh worker's load: none of it counted.
    expect(queued.millis).toBeLessThan(200)
    // One that renders for a while says so, within the time it took.
    expect(working.millis).toBeGreaterThan(0)
    expect(working.millis).toBeLessThanOrEqual(Math.ceil(working.wall))
  }, 20_000)

  it("gives a render its text cut at the bound it asks for, and the whole text's length", async () => {
    const [bounded, shown] = await shared.runPromise(
      Effect.all([previewOf(MILLION, { ...PREVIEW, maxChars: 10 }), previewOf(MILLION)]),
    )
    expect(bounded).toEqual({ _tag: "Rendered", text: "x".repeat(10), length: 1_000_000 })
    expect(shown).toEqual({
      _tag: "Rendered",
      text: "x".repeat(PREVIEW.maxChars),
      length: 1_000_000,
    })
  }, 20_000)

  // Go stops on running out of memory, and its call then returns no text.
  // A slow CI runner took past the preview's two seconds to get there, so
  // this render has OUT_OF_MEMORY_LIMIT_MILLIS, through the renderer's bounds.
  it("fails a render that runs the WASM out of memory, and renders the next in a fresh worker", async () => {
    expect(await shared.runPromise(renderWith("{{ .a }}", { a: "warm" }))).toBe("warm")
    const before = workers.length
    const view = await shared.runPromise(
      previewOf(OUT_OF_MEMORY, { ...PREVIEW, timeLimitMillis: OUT_OF_MEMORY_LIMIT_MILLIS }),
    )
    expect(view).toEqual({
      _tag: "Failed",
      message: expect.stringContaining("as Go does when it runs out of memory"),
    })
    // The runtime ends the worker as it fails the render, and does not wait for its end.
    expect(workers.at(-1)?.terminated).toBe(true)
    expect(await shared.runPromise(renderWith("{{ .a }}", { a: "next" }))).toBe("next")
    expect(workers.length).toBe(before + 1)
  }, 20_000)

  // A TemplateInline's file, or a preview's whole text, may be far longer
  // than a value, which comes to at most 1 MiB and renders in under 80 MiB.
  it("renders a text that grows the WASM's memory past 512 MiB, within a worker's 1 GiB", async () => {
    await shared.runPromise(renderWith("warm"))
    const before = workers.length
    const rendered = await shared.runPromise(
      Effect.gen(function* () {
        const renderer = yield* BoilerplateRenderer
        // A 100 KiB body over 1,500 items: 612 MiB on a laptop, in 70 ms,
        // given far longer, so a slow runner can fail it only for its memory.
        return yield* renderer.renderPreview(
          `{{ range until 1500 }}${"x".repeat(100 * 1024)}{{ end }}`,
          {},
          { timeLimitMillis: 10_000, maxChars: 10 },
        )
      }),
    )
    expect(rendered).toEqual({
      text: "x".repeat(10),
      length: 1_500 * 100 * 1024,
      millis: expect.any(Number),
    })
    // Past the 256 MB a worker is kept to: the next render starts a fresh one.
    expect(await shared.runPromise(renderWith("{{ .a }}", { a: "next" }))).toBe("next")
    expect(workers.length).toBe(before + 1)
  }, 20_000)

  it("stops a render that would grow the WASM's memory past a worker's 1 GiB, as Go does out of memory", async () => {
    // 1.5 GB of text: under the 4 GiB a WASM module may take, past a worker's bound.
    const failed = await shared.runPromise(
      Effect.flip(renderWith('{{ len (repeat 1500000000 "x") }}')),
    )
    expect(failed.message).toContain("as Go does when it runs out of memory")
    expect(await shared.runPromise(renderWith("{{ .a }}", { a: "next" }))).toBe("next")
  }, 20_000)

  // A worker that answers a render as one that stopped did before this
  // reply was decoded (Rendered, with no text), and one that starts with a
  // message no worker sends.
  it.each([
    [
      "a render",
      [
        'parentPort.on("message", () => parentPort.postMessage({ _tag: "Rendered", memoryBytes: 0 }))',
        'parentPort.postMessage({ _tag: "Loaded" })',
      ],
    ],
    ["its start", ['parentPort.postMessage({ _tag: "Ready" })']],
  ])(
    "fails a render whose worker answers %s with a message it does not send, and ends that worker",
    async (_answered, lines) => {
      const folder = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "runbooks-odd-worker-"))
      const odd = path.join(folder, "oddWorker.ts")
      fs.writeFileSync(
        odd,
        ['import { parentPort } from "node:worker_threads"', ...lines, ""].join("\n"),
      )
      const runtime = runtimeOver(odd)
      try {
        const failed = await runtime.runPromise(Effect.flip(renderWith("{{ .a }}", { a: "b" })))
        expect(failed).toBeInstanceOf(RenderError)
        expect(failed.message).toBe(
          "The boilerplate WASM's worker answered with a message it does not send.",
        )
        expect(workers.at(-1)?.terminated).toBe(true)
      } finally {
        await runtime.dispose()
        fs.rmSync(folder, { recursive: true, force: true })
      }
    },
    20_000,
  )

  it("stops a render when a newer one starts in its place, as the engine's previews do", async () => {
    // A loaded worker, so the older render is rendering when the newer one starts.
    await shared.runPromise(renderWith("warm"))
    const running = unended()
    expect(running).toHaveLength(1)
    const [olderExit, newer] = await shared.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const renders = yield* FiberMap.make<number>()
          const older = yield* FiberMap.run(renders, 0, renderWith(ENDLESS))
          yield* Effect.sleep("500 millis")
          const latest = yield* FiberMap.run(renders, 0, renderWith("{{ .a }}", { a: "newer" }))
          return [yield* Fiber.await(older), yield* Fiber.join(latest)] as const
        }),
      ),
    )
    expect(Exit.isFailure(olderExit) && Cause.hasInterruptsOnly(olderExit.cause)).toBe(true)
    expect(newer).toBe("newer")
    // The older render's worker is ended: only that stops Go's render.
    expect(running[0]?.terminated).toBe(true)
  }, 20_000)

  it("does not use again a worker whose memory grew past its bound, and uses one that did not", async () => {
    await shared.runPromise(renderWith("warm"))
    const before = workers.length
    const [used, ...others] = unended()
    expect(others).toHaveLength(0)
    const million = await shared.runPromise(renderWith("{{ range until 1000000 }}x{{ end }}"))
    expect(million.length).toBe(1_000_000)
    expect(await shared.runPromise(renderWith("same"))).toBe("same")
    expect(workers.length).toBe(before)
    // Ten million characters grow Go's heap past 256 MB.
    const tenMillion = await shared.runPromise(renderWith("{{ range until 10000000 }}x{{ end }}"))
    expect(tenMillion.length).toBe(10_000_000)
    expect(await shared.runPromise(renderWith("fresh"))).toBe("fresh")
    expect(workers.length).toBe(before + 1)
    expect(used?.terminated).toBe(true)
  }, 20_000)

  it("leaves a worker loading when the render waiting on it is interrupted", async () => {
    const runtime = runtimeOver()
    try {
      const before = workers.length
      expect(
        await runtime.runPromise(
          Effect.timeoutOption(renderWith("{{ .a }}", { a: "b" }), "20 millis"),
        ),
      ).toEqual(Option.none())
      expect(await runtime.runPromise(renderWith("{{ .a }}", { a: "b" }))).toBe("b")
      expect(workers.length).toBe(before + 1)
    } finally {
      await runtime.dispose()
    }
  }, 20_000)

  it("ends its worker when the runtime ends", async () => {
    const runtime = runtimeOver()
    await runtime.runPromise(renderWith("idle"))
    const worker = workers.at(-1)
    expect(worker?.terminated).toBe(false)
    await runtime.dispose()
    expect(worker?.terminated).toBe(true)
  }, 20_000)

  it.each([
    ["a script that is not there", path.join(REPOSITORY, "no-such-worker.js")],
    ["a name that is no path, which Worker refuses at once", "no-such-worker.js"],
  ])(
    "fails a render, naming the script, when its worker cannot start: %s",
    async (_, worker) => {
      const runtime = runtimeOver(worker)
      try {
        const result = await runtime.runPromise(
          Effect.result(
            Effect.gen(function* () {
              const wasm = yield* WasmRuntime
              return yield* wasm.renderTemplate("x", "{}")
            }),
          ),
        )
        expect(Result.isFailure(result)).toBe(true)
        if (Result.isFailure(result)) {
          expect(result.failure.message).toContain("The boilerplate WASM's worker failed")
          expect(result.failure.message).toContain("no-such-worker.js")
        }
      } finally {
        await runtime.dispose()
      }
    },
    20_000,
  )

  it("fails a render, and ends its worker, when the worker has not started in 30 seconds, and says how to render with a new one", async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-wasm-start-"))
    // A worker that runs and never says it loaded the WASM.
    const never = path.join(folder, "never-starts.js")
    fs.writeFileSync(never, "setInterval(() => {}, 60_000)\n")
    const runtime = runtimeOver(never)
    try {
      const before = workers.length
      const { result, afterNext } = await runtime.runPromise(
        Effect.gen(function* () {
          const wasm = yield* WasmRuntime
          const render = yield* Effect.forkChild(Effect.result(wasm.renderTemplate("x", "{}")))
          yield* Effect.yieldNow
          yield* TestClock.adjust(29_999)
          expect(render.pollUnsafe()).toBeUndefined()
          yield* TestClock.adjust(1)
          yield* Effect.yieldNow
          // Not joined while it waits: a render that never ends would hang the test.
          const failed = render.pollUnsafe() === undefined ? undefined : yield* Fiber.join(render)
          yield* Effect.forkChild(Effect.result(wasm.renderTemplate("y", "{}")))
          yield* Effect.yieldNow
          return {
            result: failed,
            afterNext: {
              workers: workers.length - before,
              newestEnded: workers.at(-1)?.terminated,
            },
          }
        }).pipe(Effect.provide(TestClock.layer())),
      )
      expect(result).toBeDefined()
      if (result === undefined) return
      expect(Result.isFailure(result) ? result.failure.kind : "rendered").toBe("load")
      if (Result.isFailure(result)) expect(result.failure.message).toContain("30 seconds")
      expect(workers[before]?.terminated).toBe(true)
      // The next render waits on a worker of its own: what the message tells a person to do.
      expect(afterNext).toEqual({ workers: 2, newestEnded: false })
      if (Result.isFailure(result))
        expect(result.failure.message).toContain("open the runbook again")
    } finally {
      await runtime.dispose()
      fs.rmSync(folder, { recursive: true, force: true })
    }
  }, 20_000)

  it("holds its process open while a render waits on the worker, and not while the worker idles", async () => {
    // A process that renders once and never ends the runtime: it prints the
    // render, then ends on its own.
    const script = `
      import { Effect, ManagedRuntime } from "effect"
      import { WasmRuntime } from ${JSON.stringify(path.join(REPOSITORY, "packages/core/src/services/WasmRuntime.ts"))}
      import { nodeWasmRuntime } from ${JSON.stringify(path.join(REPOSITORY, "packages/platform-node/src/layers/NodeWasmRuntime.ts"))}
      const runtime = ManagedRuntime.make(nodeWasmRuntime(${JSON.stringify({ folder: VENDORED, whenMissing: FETCH, worker: WORKER })}))
      const text = await runtime.runPromise(Effect.gen(function* () {
        const wasm = yield* WasmRuntime
        return yield* wasm.renderTemplate("{{ .a }}", '{"a":"rendered"}')
      }))
      console.log(text)
    `
    const child = Bun.spawn([process.execPath, "-e", script], {
      cwd: REPOSITORY,
      stdout: "pipe",
      stderr: "pipe",
    })
    const ended = await Promise.race([child.exited, Bun.sleep(30_000).then(() => "still running")])
    if (ended === "still running") child.kill()
    expect(ended).toBe(0)
    expect((await new Response(child.stdout).text()).trim()).toBe("rendered")
  }, 40_000)
})
