/**
 * Loading the vendored boilerplate WASM, in the thread that calls it: the
 * main thread for the bundle renders (`nodeWasmRuntime`), and a worker of
 * its own for a single template's render (wasmWorker.ts). The folder must
 * contain:
 *   - wasm_exec.js                (Go's WASM runtime glue, sets globalThis.Go)
 *   - boilerplate-full.wasm.br    (brotli-compressed full build)
 */
import { promises as fs } from "node:fs"
import path from "node:path"
import { promisify } from "node:util"
import { brotliDecompress } from "node:zlib"
import { Schema } from "effect"
import { errorMessage } from "@runbooks/core/errors/message"

const decompress = promisify(brotliDecompress)

/**
 * The vendored boilerplate WASM, as the entry point that names it gives it,
 * beside the vendored CLI (`BoilerplateCli`): the two must be one release,
 * or a preview and a Generate render differently.
 */
export interface BoilerplateWasm {
  /** The folder that holds wasm_exec.js and boilerplate-full.wasm.br. */
  readonly folder: string
  /** What the person can do when it isn't there, or can't load: a sentence, as `BoilerplateCli.whenMissing`. */
  readonly whenMissing: string
  /**
   * The worker thread's script that renders a single template
   * (wasmWorker.ts): the source under Bun, the built file in the app
   * (app-out/main/wasmWorker.js).
   */
  readonly worker: string
}

/**
 * The JS-side type of the globals the WASM module exports. These are set on
 * globalThis by the Go runtime's main() after we call go.run(instance), and
 * remain valid for the lifetime of the runtime.
 */
export interface BoilerplateExports {
  boilerplateRenderFiles(bundleJSON: string, pathsJSON: string, varsJSON: string): string | Error
  boilerplatePrepareBundle(bundleJSON: string): string | Error
  boilerplateRenderFilesWithHandle(
    handle: string,
    pathsJSON: string,
    varsJSON: string,
  ): string | Error
  boilerplateReleaseBundle(handle: string): void
  /** Undefined once Go's program has stopped during a call, as it does when it runs out of memory. */
  boilerplateRenderTemplate(templateStr: string, varsJSON: string): string | Error | undefined
  /** The bytes of the module's linear memory now: what Go's heap holds, which never shrinks. */
  memoryBytes(): number
}

// bun-types doesn't expose WebAssembly.Imports globally; define the shape here.
type WasmImports = Record<
  string,
  Record<string, Function | WebAssembly.Global | WebAssembly.Memory | WebAssembly.Table | number>
>

/** The Go class set by wasm_exec.js as a side effect on import. */
interface GoCtor {
  new (): {
    importObject: WasmImports
    run(instance: WebAssembly.Instance): Promise<void>
  }
}

/** Loads the WASM in `wasm.folder` into this thread. A failure says the folder and what to do. */
export async function loadWasm({
  folder,
  whenMissing,
}: Pick<BoilerplateWasm, "folder" | "whenMissing">): Promise<BoilerplateExports> {
  const wasmExecPath = path.join(folder, "wasm_exec.js")
  const wasmPath = path.join(folder, "boilerplate-full.wasm.br")

  const read = async () => {
    // Importing wasm_exec.js sets globalThis.Go as a side effect.
    await import(wasmExecPath)
    return decompress(await fs.readFile(wasmPath))
  }
  const wasmBytes = await read().catch((err: unknown) => {
    throw new Error(
      `Runbooks could not load the boilerplate WASM in "${folder}": ${errorMessage(err)}. ${whenMissing}`,
      { cause: err },
    )
  })

  const GoConstructor = (globalThis as { Go?: GoCtor }).Go
  if (!GoConstructor) {
    throw new Error(
      `wasm_exec.js at ${wasmExecPath} did not set globalThis.Go: a wrong Go version, or a corrupted file?`,
    )
  }
  const go = new GoConstructor()
  const { instance } = await WebAssembly.instantiate(wasmBytes, go.importObject)

  // Don't await: Go's main() ends with `select {}` and blocks forever to keep
  // the runtime alive. Awaiting it would deadlock load. The unawaited promise
  // will only ever reject if the Go runtime panics, which we let bubble.
  void go.run(instance)

  // Yield a microtask so Go's main() has a chance to register the globals
  // before we read them. In practice they're set synchronously during run()
  // before the blocking select, but be defensive.
  await Promise.resolve()

  const g = globalThis as Partial<BoilerplateExports>
  if (
    typeof g.boilerplateRenderFiles !== "function" ||
    typeof g.boilerplatePrepareBundle !== "function" ||
    typeof g.boilerplateRenderFilesWithHandle !== "function" ||
    typeof g.boilerplateReleaseBundle !== "function" ||
    typeof g.boilerplateRenderTemplate !== "function"
  ) {
    throw new Error(
      "boilerplate WASM loaded but expected exports are not on globalThis. " +
        "This usually means a lite WASM build was loaded instead of the full build, " +
        "or the build is older than the prepared-bundle handler family.",
    )
  }

  const memory = instance.exports["mem"]
  return {
    boilerplateRenderFiles: g.boilerplateRenderFiles.bind(globalThis),
    boilerplatePrepareBundle: g.boilerplatePrepareBundle.bind(globalThis),
    boilerplateRenderFilesWithHandle: g.boilerplateRenderFilesWithHandle.bind(globalThis),
    boilerplateReleaseBundle: g.boilerplateReleaseBundle.bind(globalThis),
    boilerplateRenderTemplate: g.boilerplateRenderTemplate.bind(globalThis),
    memoryBytes: () => (memory instanceof WebAssembly.Memory ? memory.buffer.byteLength : 0),
  }
}

// The messages between the main thread and the worker. Each side decodes
// what it receives: a message crosses a thread, and its type does not.

/** What the main thread asks the worker: one template's render. */
export const RenderRequest = Schema.Struct({
  template: Schema.String,
  varsJSON: Schema.String,
  /** The most of the text the worker posts back. Absent, it posts the whole text. */
  maxChars: Schema.optionalKey(Schema.Number),
})
export type RenderRequest = typeof RenderRequest.Type

/** What the worker says once, when it starts: whether it loaded the WASM, and it asks for no request before. */
export const WorkerStarted = Schema.Union([
  Schema.TaggedStruct("Loaded", {}),
  /** The WASM could not load: the folder, and what to do. */
  Schema.TaggedStruct("LoadFailed", { message: Schema.String }),
])
export type WorkerStarted = typeof WorkerStarted.Type

/** What the worker answers each request with. */
export const RenderReply = Schema.Union([
  Schema.TaggedStruct("Rendered", {
    /** At most the request's `maxChars` of the text. */
    text: Schema.String,
    /** The whole text's length, as `String.length` counts. */
    length: Schema.Number,
    /** The WASM's memory once it rendered (`memoryBytes`). */
    memoryBytes: Schema.Number,
  }),
  /** boilerplate refused the template: a missing key, a parse error, an unknown function. */
  Schema.TaggedStruct("Failed", { message: Schema.String }),
  /**
   * The render gave no text: Go's program stopped while it rendered, as it
   * does when it runs out of memory, and renders nothing after. The worker
   * ends.
   */
  Schema.TaggedStruct("Stopped", { message: Schema.String }),
])
export type RenderReply = typeof RenderReply.Type
