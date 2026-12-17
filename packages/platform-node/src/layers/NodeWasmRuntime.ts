import { Worker } from "node:worker_threads"
import { Effect, Layer, Option, Schema, Semaphore } from "effect"
import { WasmRuntime } from "@runbooks/core/services/WasmRuntime"
import type {
  RenderBounds,
  RenderedText,
  WasmRuntimeShape,
} from "@runbooks/core/services/WasmRuntime"
import { WasmError } from "@runbooks/core/errors"
import { bugInRunbooks, neverRejects } from "@runbooks/core/errors/bug"
import { errorMessage } from "@runbooks/core/errors/message"
import { type BoilerplateWasm, RenderReply, type RenderRequest, WorkerStarted } from "./wasmLoad.ts"

export type { BoilerplateWasm } from "./wasmLoad.ts"

/** resourceLimits holds only the JS heap: Go's heap lives in the WASM memory. */
const WORKER_HEAP_MB = 256

const WORKER_WASM_BYTES = 1024 * 1024 * 1024

/** WASM memory never shrinks, so a worker that grew past this holds it until it is ended. */
const WORKER_RETIRE_BYTES = 256 * 1024 * 1024

const WORKER_START_MILLIS = 30_000

interface Running {
  readonly worker: Worker
  readonly started: Promise<Started>
}

type Started = WorkerStarted | { readonly _tag: "Ended"; readonly message: string }

const failedWorker = (error: unknown): string =>
  `The boilerplate WASM's worker failed: ${errorMessage(error)}`
const endedWorker = (code: number): string =>
  `The boilerplate WASM's worker ended (exit code ${code}).`
const UNREADABLE = "The boilerplate WASM's worker answered with a message it does not send."
const decodeStarted = Schema.decodeUnknownOption(WorkerStarted)
const decodeReply = Schema.decodeUnknownOption(RenderReply)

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
      const began = performance.now()
      const millis = () => Math.round(performance.now() - began)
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
            done()
            retire(running)
            return resume(
              bugInRunbooks(
                `the render worker sent a ${String((unhandled as { readonly _tag: unknown })._tag)} reply, which has no case here`,
              ),
            )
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
      // A WASM call holds its thread until it returns: only ending the thread stops it.
      return Effect.sync(() => {
        done()
        retire(running)
      })
    })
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
        neverRejects("the WASM worker's start", () => running.started).pipe(
          Effect.timeoutOption(WORKER_START_MILLIS),
          Effect.flatMap(
            Option.match({
              onNone: () => {
                retire(running)
                return Effect.fail(
                  new WasmError({
                    message: `The boilerplate WASM's worker did not load within ${WORKER_START_MILLIS / 1000} seconds, and was stopped. Change a value the template reads, or open the runbook again, to render with a new worker.`,
                    kind: "load",
                  }),
                )
              },
              onSome: (started) => Effect.succeed(started),
            }),
          ),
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

export const nodeWasmRuntime = (wasm: BoilerplateWasm) =>
  Layer.effect(
    WasmRuntime,
    Effect.gen(function* () {
      const inWorker = workerRenderer(wasm, yield* Semaphore.make(1))
      yield* Effect.addFinalizer(() => inWorker.end)
      return {
        renderTemplate: (templateStr, varsJSON) =>
          Effect.map(inWorker.render(templateStr, varsJSON), ({ text }) => text),
        renderPreview: inWorker.render,
      } satisfies WasmRuntimeShape
    }),
  )
