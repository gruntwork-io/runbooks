/**
 * Node-side live implementation of {@link WasmRuntime}.
 *
 * Loads the boilerplate-full WASM module from the folder the entry point
 * names (`BoilerplateWasm`): the vendored copy in resources/wasm
 * (`just fetch-boilerplate`), from the same release as the vendored CLI.
 * The folder must contain:
 *   - wasm_exec.js                (Go's WASM runtime glue, sets globalThis.Go)
 *   - boilerplate-full.wasm.br    (brotli-compressed full build, ~3.7 MB)
 *
 * Init is lazy: the first call pays the ~600-900ms cold start.
 *
 * Concurrency: the boilerplate Go runtime is single-goroutine. We serialize
 * JS-side calls through a Promise chain so two simultaneous calls don't try
 * to re-enter the bridge.
 */
import { Effect, Layer } from "effect"
import { promises as fs } from "node:fs"
import path from "node:path"
import { brotliDecompress } from "node:zlib"
import { promisify } from "node:util"
import { WasmRuntime } from "@runbooks/core/services/WasmRuntime"
import type { WasmRuntimeShape, WasmRenderFilesResult } from "@runbooks/core/services/WasmRuntime"
import { WasmError } from "@runbooks/core/errors"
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
}

/**
 * The JS-side type of the globals the WASM module exports. These are set on
 * globalThis by the Go runtime's main() after we call go.run(instance), and
 * remain valid for the lifetime of the runtime.
 */
interface BoilerplateExports {
  boilerplateRenderFiles(bundleJSON: string, pathsJSON: string, varsJSON: string): string | Error
  boilerplatePrepareBundle(bundleJSON: string): string | Error
  boilerplateRenderFilesWithHandle(
    handle: string,
    pathsJSON: string,
    varsJSON: string,
  ): string | Error
  boilerplateReleaseBundle(handle: string): void
  boilerplateRenderTemplate(templateStr: string, varsJSON: string): string | Error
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

async function loadWasm({ folder, whenMissing }: BoilerplateWasm): Promise<BoilerplateExports> {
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
      `wasm_exec.js at ${wasmExecPath} did not set globalThis.Go — wrong Go version or corrupted file?`,
    )
  }
  const go = new GoConstructor()
  const { instance } = await WebAssembly.instantiate(wasmBytes, go.importObject)

  // Don't await: Go's main() ends with `select {}` and blocks forever to keep
  // the runtime alive. Awaiting it would deadlock load. The unawaited promise
  // will only ever reject if the Go runtime panics — which we let bubble.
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

  return {
    boilerplateRenderFiles: g.boilerplateRenderFiles.bind(globalThis),
    boilerplatePrepareBundle: g.boilerplatePrepareBundle.bind(globalThis),
    boilerplateRenderFilesWithHandle: g.boilerplateRenderFilesWithHandle.bind(globalThis),
    boilerplateReleaseBundle: g.boilerplateReleaseBundle.bind(globalThis),
    boilerplateRenderTemplate: g.boilerplateRenderTemplate.bind(globalThis),
  }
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
    Effect.sync<WasmRuntimeShape>(() => {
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
          callBridge(
            load,
            (exp) => exp.boilerplateRenderTemplate(templateStr, varsJSON),
            (out) => out,
            // boilerplateRenderTemplate does not tag errors with "structural";
            // any Error here is a template-level failure (missing key, parse
            // error, etc.). Bare out.message (no method-name prefix).
            (out) => new WasmError({ message: out.message, kind: "internal", cause: out }),
          ),

        isReady: Effect.sync(() => loaded),
      }
    }),
  )
