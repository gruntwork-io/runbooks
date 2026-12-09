/**
 * Loading the vendored boilerplate WASM in the worker that renders a
 * template (wasmWorker.ts). The folder must contain:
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
    /** Called with Go's exit code once its program stops: wasm_exec.js's own warns "exit code: <n>" for one not 0. */
    exit: (code: number) => void
  }
}

/** A call Go's `syscall` makes that its file system does not do, as wasm_exec.js fails one. */
const notImplemented = (...args: ReadonlyArray<unknown>): void => {
  const callback = args.at(-1)
  if (typeof callback === "function")
    callback(Object.assign(new Error("not implemented"), { code: "ENOSYS" }))
}

/**
 * The file system Go's `syscall` package reads in the WASM
 * (`globalThis.fs`), set before wasm_exec.js, which makes its own only when
 * none is set. Its own prints what Go writes, to stdout or stderr alike,
 * with console.log, and a worker's console.log is this process's stdout:
 * a render that ran Go out of memory wrote "runtime: out of memory" there,
 * among the JSON-RPC `runbooks mcp` speaks. Here a write goes nowhere and
 * says it was written; every other call fails as not implemented (ENOSYS),
 * as wasm_exec.js's do, so a template opens no file.
 */
export const GO_FS = {
  // Go's `syscall` reads these when it starts, as numbers; no call takes them.
  constants: {
    O_WRONLY: -1,
    O_RDWR: -1,
    O_CREAT: -1,
    O_TRUNC: -1,
    O_APPEND: -1,
    O_EXCL: -1,
    O_DIRECTORY: -1,
  },
  writeSync: (_fd: number, buffer: Uint8Array): number => buffer.length,
  write: (
    _fd: number,
    _buffer: Uint8Array,
    _offset: number,
    length: number,
    _position: number | null,
    callback: (error: Error | null, written: number) => void,
  ): void => callback(null, length),
  fsync: (_fd: number, callback: (error: Error | null) => void): void => callback(null),
  ...Object.fromEntries(
    [
      "chmod",
      "chown",
      "close",
      "fchmod",
      "fchown",
      "fstat",
      "ftruncate",
      "lchown",
      "link",
      "lstat",
      "mkdir",
      "open",
      "read",
      "readdir",
      "readlink",
      "rename",
      "rmdir",
      "stat",
      "symlink",
      "truncate",
      "unlink",
      "utimes",
    ].map((name) => [name, notImplemented]),
  ),
}

/**
 * What Go's `syscall` calls on `process` that Node and Bun define on POSIX
 * alone, and what each answers when this platform lacks it, as wasm_exec.js's
 * own `process` does, which it makes only when there is none: -1 for an id,
 * and a failure for the groups.
 *
 * Go calls each without looking for it
 * (https://github.com/golang/go/blob/master/src/syscall/syscall_js.go,
 * `Getuid`), and its `os/user` package calls `getuid` and `getgid` as the
 * WASM's program starts. Without them, on Windows, Go panics there, and the
 * program stops before it registers `boilerplateRenderTemplate`.
 */
const POSIX_PROCESS = {
  getuid: () => -1,
  getgid: () => -1,
  geteuid: () => -1,
  getegid: () => -1,
  getgroups: (): never => {
    throw Object.assign(new Error("not implemented"), { code: "ENOSYS" })
  },
}

/**
 * Gives `target`, the `process` of the thread the WASM loads in, each
 * function of `POSIX_PROCESS` it lacks. The worker's `process` is its own:
 * the main thread's keeps what the platform gives it.
 */
export function withPosixProcess(target: object): void {
  for (const [name, answer] of Object.entries(POSIX_PROCESS))
    if (typeof Reflect.get(target, name) !== "function")
      Object.defineProperty(target, name, { value: answer, configurable: true, writable: true })
}

/** A WASM page's bytes: memory grows a page at a time. */
const PAGE_BYTES = 65_536

/** The unsigned LEB128 number at `at` in `bytes`, and where the next byte starts. */
function readU32(bytes: Uint8Array, at: number): readonly [number, number] {
  let value = 0
  for (let next = at, shift = 0; ; shift += 7) {
    const byte = bytes[next++]
    if (byte === undefined || shift > 28) throw new Error("The boilerplate WASM is cut short.")
    value += (byte & 0x7f) * 2 ** shift
    if ((byte & 0x80) === 0) return [value, next]
  }
}

/** `value` as unsigned LEB128. */
function u32(value: number): number[] {
  const out: number[] = []
  for (let left = value; ;) {
    const low = left % 128
    left = Math.floor(left / 128)
    if (left === 0) return [...out, low]
    out.push(low | 0x80)
  }
}

/**
 * The WASM module `bytes` with the most its memory may grow to at most
 * `maxBytes`, rounded down to whole pages: the memory section's limits
 * given a maximum, or a lower one. Past it, Go's allocator gets no more
 * memory and its program stops, as it does at the 4 GiB a module without
 * one may take. A module whose memory is not its own one, or starts past
 * `maxBytes`, is refused.
 */
export function withMemoryCap(bytes: Uint8Array, maxBytes: number): Uint8Array {
  const capPages = Math.floor(maxBytes / PAGE_BYTES)
  for (let at = 8; at < bytes.length;) {
    const id = bytes[at]
    const [size, content] = readU32(bytes, at + 1)
    const end = content + size
    if (id === 5) {
      const [count, flagsAt] = readU32(bytes, content)
      const flags = bytes[flagsAt]
      if (count !== 1 || (flags !== 0 && flags !== 1))
        throw new Error("The boilerplate WASM's memory is not one Runbooks can bound.")
      const [min, maxAt] = readU32(bytes, flagsAt + 1)
      const max = flags === 1 ? readU32(bytes, maxAt)[0] : undefined
      if (min > capPages)
        throw new Error(
          `The boilerplate WASM starts with ${min * PAGE_BYTES} bytes of memory, more than the ${maxBytes} it may use.`,
        )
      // One memory (1), with a maximum (1), its minimum, its maximum.
      const section = [1, 1, ...u32(min), ...u32(Math.min(max ?? capPages, capPages))]
      const head = [5, ...u32(section.length), ...section]
      const capped = new Uint8Array(at + head.length + bytes.length - end)
      capped.set(bytes.subarray(0, at))
      capped.set(head, at)
      capped.set(bytes.subarray(end), at + head.length)
      return capped
    }
    at = end
  }
  throw new Error("The boilerplate WASM has no memory of its own for Runbooks to bound.")
}

/**
 * Loads the WASM in `wasm.folder` into this thread, its memory bounded by
 * `maxMemoryBytes` when given (`withMemoryCap`). A failure says the folder
 * and what to do.
 */
export async function loadWasm(
  { folder, whenMissing }: Pick<BoilerplateWasm, "folder" | "whenMissing">,
  maxMemoryBytes?: number,
): Promise<BoilerplateExports> {
  const wasmExecPath = path.join(folder, "wasm_exec.js")
  const wasmPath = path.join(folder, "boilerplate-full.wasm.br")

  const read = async () => {
    Object.assign(globalThis, { fs: GO_FS })
    withPosixProcess(process)
    // Importing wasm_exec.js sets globalThis.Go as a side effect.
    await import(wasmExecPath)
    return decompress(await fs.readFile(wasmPath))
  }
  const decompressed = await read().catch((err: unknown) => {
    throw new Error(
      `Runbooks could not load the boilerplate WASM in "${folder}": ${errorMessage(err)}. ${whenMissing}`,
      { cause: err },
    )
  })
  const wasmBytes =
    maxMemoryBytes === undefined ? decompressed : withMemoryCap(decompressed, maxMemoryBytes)

  const GoConstructor = (globalThis as { Go?: GoCtor }).Go
  if (!GoConstructor) {
    throw new Error(
      `wasm_exec.js at ${wasmExecPath} did not set globalThis.Go: a wrong Go version, or a corrupted file?`,
    )
  }
  const go = new GoConstructor()
  // Not Go's writes, which `GO_FS` takes: wasm_exec.js's own warning, on
  // the process's stderr, when Go's program stops, as it does out of
  // memory. The render's failure says that already.
  go.exit = () => {}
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
  if (typeof g.boilerplateRenderTemplate !== "function") {
    throw new Error(
      "boilerplate WASM loaded but boilerplateRenderTemplate is not on globalThis. " +
        "This usually means a lite WASM build was loaded instead of the full build.",
    )
  }

  const memory = instance.exports["mem"]
  return {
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
