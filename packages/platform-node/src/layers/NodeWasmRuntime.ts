/**
 * Node-side live implementation of {@link WasmRuntime}, over the vendored
 * boilerplate WASM in the folder the entry point names (`BoilerplateWasm`):
 * the copy in resources/wasm (`just fetch-boilerplate`), from the same
 * release as the vendored CLI.
 *
 * A single template's render (`renderTemplate`), which a preview runs
 * without a click, renders in a worker thread of its own (wasmWorker.ts):
 * a WASM call holds its thread until it returns, so only ending the thread
 * can stop one, as the engine's time limit does. The bundle renders stay on
 * this thread, loaded on their first call.
 *
 * Concurrency: the boilerplate Go runtime is single-goroutine. Calls on this
 * thread go through a Promise chain, and the worker renders one at a time,
 * so no two calls re-enter the bridge at once.
 */
import { Worker } from "node:worker_threads"
import { Effect, Layer, Option, Schema, Semaphore } from "effect"
import { WasmRuntime } from "@runbooks/core/services/WasmRuntime"
import type {
  RenderBounds,
  RenderedText,
  WasmRuntimeShape,
  WasmRenderFilesResult,
} from "@runbooks/core/services/WasmRuntime"
import { WasmError } from "@runbooks/core/errors"
import { errorMessage } from "@runbooks/core/errors/message"
import {
  type BoilerplateExports,
  type BoilerplateWasm,
  loadWasm,
  RenderReply,
  type RenderRequest,
  WorkerStarted,
} from "./wasmLoad.ts"

export type { BoilerplateWasm } from "./wasmLoad.ts"

/**
 * The JS heap a render's worker may hold, in MB: past it, the thread ends,
 * and the render fails. The WASM's own memory, which Go's heap lives in, is
 * not the JS heap: `WORKER_WASM_BYTES` bounds it.
 */
const WORKER_HEAP_MB = 256

/**
 * The most a worker's WASM memory may grow to, in bytes, which Go's heap
 * lives in: past it, Go's program stops as it does when it runs out of
 * memory, and the render fails. Without it a template could take the 4 GiB
 * a WASM module may, and a default renders before trust.
 *
 * 1 GiB, not less: a form's value comes to at most 1 MiB, and renders in
 * at most 74 MiB, but the worker renders more than values. It renders a
 * preview's whole text, and cuts it after, and at run time a
 * TemplateInline's files and a Command's or Check's script, with no time
 * limit. A text of 153.6 million characters, a 100 KiB body over 1,500
 * items, takes 612 MiB, in 70 ms.
 */
const WORKER_WASM_BYTES = 1024 * 1024 * 1024

/**
 * The WASM memory, in bytes, past which a worker is ended once it renders:
 * Go never gives its heap back, so a worker that rendered a large text
 * would hold it while the app runs. The next render starts a fresh one.
 */
const WORKER_RETIRE_BYTES = 256 * 1024 * 1024

/** A worker, and what it said once it started: whether it loaded the WASM. */
interface Running {
  readonly worker: Worker
  readonly started: Promise<Started>
}

/** A worker's start, as `Running.started` gives it: the worker's own answer, or its end before one. */
type Started = WorkerStarted | { readonly _tag: "Ended"; readonly message: string }

const failedWorker = (error: unknown): string =>
  `The boilerplate WASM's worker failed: ${errorMessage(error)}`
const endedWorker = (code: number): string =>
  `The boilerplate WASM's worker ended (exit code ${code}).`
/** A message the worker does not send: its text is left out, as it may hold a rendered file. */
const UNREADABLE = "The boilerplate WASM's worker answered with a message it does not send."
const decodeStarted = Schema.decodeUnknownOption(WorkerStarted)
const decodeReply = Schema.decodeUnknownOption(RenderReply)

/**
 * Renders single templates in a worker thread over `wasm`: one worker at a
 * time, which renders one template at a time (`lock`). A render given a time
 * limit is timed from when the worker, loaded, has taken it: its wait for
 * the lock, behind another's render, and for a worker to load, is not
 * counted. One past its limit is interrupted. A render interrupted
 * while the worker loads leaves it loading for the next. One interrupted
 * while it renders ends the worker, and the next render starts a fresh one,
 * as does one after the worker ended on its own, could not load the WASM,
 * stopped Go's program, answered with something it does not send, or grew
 * its memory past `WORKER_RETIRE_BYTES`. `end` ends it.
 */
const workerRenderer = (wasm: BoilerplateWasm, lock: Semaphore.Semaphore) => {
  let current: Running | undefined
  const retire = (running: Running) => {
    if (current === running) current = undefined
    void running.worker.terminate()
  }
  const start = (): Running => {
    const worker = new Worker(wasm.worker, {
      workerData: {
        folder: wasm.folder,
        whenMissing: wasm.whenMissing,
        maxMemoryBytes: WORKER_WASM_BYTES,
      },
      resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB },
    })
    // A thread that idles holds no process open; one a render waits on, by
    // the render's listener on it, does.
    worker.unref()
    const started = new Promise<Started>((resolve) => {
      const settle = (answer: Started) => {
        worker.off("message", onMessage)
        worker.off("error", onError)
        worker.off("exit", onExit)
        resolve(answer)
      }
      const onMessage = (message: unknown) =>
        settle(
          Option.getOrElse(decodeStarted(message), (): Started => ({
            _tag: "Ended",
            message: UNREADABLE,
          })),
        )
      const onError = (error: Error) => settle({ _tag: "Ended", message: failedWorker(error) })
      const onExit = (code: number) => settle({ _tag: "Ended", message: endedWorker(code) })
      worker.once("message", onMessage)
      worker.on("error", onError)
      worker.on("exit", onExit)
    })
    const running: Running = { worker, started }
    worker.once("exit", () => {
      if (current === running) current = undefined
    })
    return running
  }
  const renderIn = (running: Running, request: RenderRequest) =>
    Effect.callback<RenderedText, WasmError>((resume) => {
      const { worker } = running
      const done = () => {
        worker.off("message", onMessage)
        worker.off("error", onError)
        worker.off("exit", onExit)
      }
      // Timed from when the worker, loaded, takes it, as its time limit is.
      const began = performance.now()
      const millis = () => Math.round(performance.now() - began)
      // One render at a time, and a worker whose render was given up is
      // ended: any answer is this render's.
      const onMessage = (message: unknown) => {
        const decoded = decodeReply(message)
        if (Option.isNone(decoded)) return ended(UNREADABLE)
        const reply = decoded.value
        switch (reply._tag) {
          case "Rendered":
            done()
            if (reply.memoryBytes > WORKER_RETIRE_BYTES) retire(running)
            return resume(
              Effect.succeed({ text: reply.text, length: reply.length, millis: millis() }),
            )
          case "Failed":
            done()
            return resume(
              Effect.fail(
                new WasmError({ message: reply.message, kind: "internal", millis: millis() }),
              ),
            )
          case "Stopped":
            return ended(reply.message)
          default: {
            const unhandled: never = reply
            throw new Error(`Unhandled render reply ${JSON.stringify(unhandled)}`)
          }
        }
      }
      const ended = (message: string) => {
        done()
        retire(running)
        resume(Effect.fail(new WasmError({ message, kind: "internal", millis: millis() })))
      }
      const onError = (error: Error) => ended(failedWorker(error))
      const onExit = (code: number) => ended(endedWorker(code))
      worker.on("message", onMessage)
      worker.on("error", onError)
      worker.on("exit", onExit)
      worker.postMessage(request)
      // Interrupted while Go renders: only ending the thread stops it.
      return Effect.sync(() => {
        done()
        retire(running)
      })
    })
  /** `rendering` stopped once it has taken `millis`, as one that took too long. */
  const within = (
    rendering: Effect.Effect<RenderedText, WasmError>,
    millis: number | undefined,
  ): Effect.Effect<RenderedText, WasmError> =>
    millis === undefined
      ? rendering
      : rendering.pipe(
          Effect.timeoutOption(millis),
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(
                  new WasmError({
                    message: `The template took over ${millis} ms to render, and was stopped.`,
                    kind: "tookTooLong",
                    millis,
                  }),
                ),
              onSome: (text) => Effect.succeed(text),
            }),
          ),
        )
  /** `template`'s render, within `bounds` when given: a preview's. */
  const render = (
    template: string,
    varsJSON: string,
    bounds?: RenderBounds,
  ): Effect.Effect<RenderedText, WasmError> =>
    Effect.try({
      try: () => (current ??= start()),
      catch: (error) => new WasmError({ message: failedWorker(error), kind: "load", cause: error }),
    }).pipe(
      Effect.flatMap((running) =>
        Effect.promise(() => running.started).pipe(
          Effect.flatMap((started) => {
            if (started._tag === "Loaded")
              return within(
                renderIn(
                  running,
                  bounds === undefined
                    ? { template, varsJSON }
                    : { template, varsJSON, maxChars: bounds.maxChars },
                ),
                bounds?.timeLimitMillis,
              )
            // The next render starts a worker that loads again: the folder may have been fetched since.
            retire(running)
            return Effect.fail(
              new WasmError({
                message: started.message,
                kind: started._tag === "LoadFailed" ? "load" : "internal",
              }),
            )
          }),
        ),
      ),
      lock.withPermits(1),
    )
  const end = Effect.sync(() => {
    if (current !== undefined) retire(current)
  })
  return { render, end }
}

/**
 * Promise chain serializer. The Go runtime serializes JS calls internally,
 * but explicit serialization here makes ordering and cancellation tractable
 * from the JS side.
 */
let serialChain: Promise<unknown> = Promise.resolve()
function serialize<T>(work: () => Promise<T>): Promise<T> {
  const next = serialChain.then(work, work)
  // Don't propagate failure into the chain — one failed call shouldn't poison
  // every subsequent one. `.catch(noop)` on the chain itself, while
  // letting the caller see the original rejection on `next`.
  serialChain = next.catch(() => undefined)
  return next
}

/**
 * Detect a JS Error with the WASM bridge's `.kind` property. The bridge
 * attaches "structural" for whole-batch failures and one of the per-file
 * kinds otherwise; the structural ones are what we surface as WasmError.
 */
function isStructuralError(value: unknown): value is Error & { kind: string } {
  return (
    value instanceof Error &&
    typeof (value as { kind?: unknown }).kind === "string" &&
    (value as unknown as { kind: string }).kind === "structural"
  )
}

/**
 * Invoke a bridge function through the shared load + serialize path, mapping
 * the three error shapes (structural, internal, load/init) to WasmError.
 * `onResult` converts the raw string to the desired return type.
 * `onInternalError` produces the WasmError for a non-structural Error return
 * (each method has a different message format or semantics).
 */
function callBridge<T>(
  load: () => Promise<BoilerplateExports>,
  invoke: (exports: BoilerplateExports) => string | Error,
  onResult: (out: string) => T,
  onInternalError: (out: Error) => WasmError,
): Effect.Effect<T, WasmError> {
  return Effect.tryPromise({
    try: async () => {
      const exports = await load()
      const out = await serialize(async () => invoke(exports))
      if (isStructuralError(out)) {
        throw new WasmError({ message: out.message, kind: "structural", cause: out })
      }
      if (out instanceof Error) {
        throw onInternalError(out)
      }
      return onResult(out)
    },
    catch: (err) =>
      err instanceof WasmError
        ? err
        : new WasmError({
            message: errorMessage(err),
            kind: "load",
            cause: err,
          }),
  })
}

/**
 * The WASM runtime over the vendored module in `wasm.folder`, loaded on its
 * first call. A failed load is tried again on the next call: the folder may
 * have been fetched since.
 */
export const nodeWasmRuntime = (wasm: BoilerplateWasm) =>
  Layer.effect(
    WasmRuntime,
    Effect.gen(function* () {
      const inWorker = workerRenderer(wasm, yield* Semaphore.make(1))
      yield* Effect.addFinalizer(() => inWorker.end)
      let loading: Promise<BoilerplateExports> | undefined
      let loaded = false
      const load = (): Promise<BoilerplateExports> => {
        loading ??= loadWasm(wasm).then(
          (exports) => {
            loaded = true
            return exports
          },
          (err: unknown) => {
            loading = undefined
            throw err
          },
        )
        return loading
      }
      return {
        renderFiles: (bundleJSON, paths, varsJSON) => {
          const pathsJSON = JSON.stringify(paths)
          return callBridge(
            load,
            (exp) => exp.boilerplateRenderFiles(bundleJSON, pathsJSON, varsJSON),
            (out) => JSON.parse(out) as WasmRenderFilesResult,
            (out) =>
              new WasmError({
                message: `boilerplateRenderFiles returned Error without structural kind: ${out.message}`,
                kind: "internal",
                cause: out,
              }),
          )
        },

        prepareBundle: (bundleJSON) =>
          callBridge(
            load,
            (exp) => exp.boilerplatePrepareBundle(bundleJSON),
            (out) => out,
            (out) =>
              new WasmError({
                message: `boilerplatePrepareBundle returned Error without structural kind: ${out.message}`,
                kind: "internal",
                cause: out,
              }),
          ),

        renderFilesWithHandle: (handle, paths, varsJSON) => {
          const pathsJSON = JSON.stringify(paths)
          return callBridge(
            load,
            (exp) => exp.boilerplateRenderFilesWithHandle(handle, pathsJSON, varsJSON),
            (out) => JSON.parse(out) as WasmRenderFilesResult,
            (out) =>
              new WasmError({
                message: `boilerplateRenderFilesWithHandle returned Error without structural kind: ${out.message}`,
                kind: "internal",
                cause: out,
              }),
          )
        },

        releaseBundle: (handle) =>
          Effect.tryPromise({
            try: async () => {
              // Release is idempotent and `void`-returning. If the runtime
              // isn't loaded we silently skip — there's nothing to release.
              if (!loaded) return
              const exports = await load().catch(() => null)
              if (!exports) return
              await serialize(async () => {
                exports.boilerplateReleaseBundle(handle)
              })
            },
            catch: () => undefined,
          }).pipe(Effect.ignore),

        renderTemplate: (templateStr, varsJSON) =>
          Effect.map(inWorker.render(templateStr, varsJSON), ({ text }) => text),
        renderPreview: inWorker.render,

        // The bundle renders' runtime, on this thread: the worker's is its own.
        isReady: Effect.sync(() => loaded),
      } satisfies WasmRuntimeShape
    }),
  )
