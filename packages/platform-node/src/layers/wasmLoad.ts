import { promises as fs } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { brotliDecompress } from "node:zlib"
import { Schema } from "effect"
import { errorMessage } from "@runbooks/core/errors/message"

const decompress = promisify(brotliDecompress)

export interface BoilerplateWasm {
  readonly folder: string
  readonly whenMissing: string
  readonly worker: string
}

export interface BoilerplateExports {
  boilerplateRenderTemplate(templateStr: string, varsJSON: string): string | Error | undefined
  memoryBytes(): number
}

// Workaround: bun-types 1.4.5 declares WebAssembly.Imports only as Bun.WebAssembly.Imports (https://github.com/oven-sh/bun/blob/bun-v1.4.5/packages/bun-types/wasm.d.ts#L1-L8).
type WasmImports = Record<
  string,
  Record<string, Function | WebAssembly.Global | WebAssembly.Memory | WebAssembly.Table | number>
>

interface GoCtor {
  new (): {
    importObject: WasmImports
    run(instance: WebAssembly.Instance): Promise<void>
    exit: (code: number) => void
  }
}

const notImplemented = (...args: ReadonlyArray<unknown>): void => {
  const callback = args.at(-1)
  if (typeof callback === "function")
    callback(Object.assign(new Error("not implemented"), { code: "ENOSYS" }))
}

export const GO_FS = {
  // Go's syscall reads these as numbers when it starts; no call takes them.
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

/** Go's syscall calls these, which Node defines only on POSIX: https://github.com/golang/go/blob/master/src/syscall/syscall_js.go */
const POSIX_PROCESS = {
  getuid: () => -1,
  getgid: () => -1,
  geteuid: () => -1,
  getegid: () => -1,
  getgroups: (): never => {
    throw Object.assign(new Error("not implemented"), { code: "ENOSYS" })
  },
}

export function withPosixProcess(target: object): void {
  for (const [name, answer] of Object.entries(POSIX_PROCESS))
    if (typeof Reflect.get(target, name) !== "function")
      Object.defineProperty(target, name, { value: answer, configurable: true, writable: true })
}

const PAGE_BYTES = 65_536

function readU32(bytes: Uint8Array, at: number): readonly [number, number] {
  let value = 0
  for (let next = at, shift = 0; ; shift += 7) {
    const byte = bytes[next++]
    if (byte === undefined || shift > 28) throw new Error("The boilerplate WASM is cut short.")
    value += (byte & 0x7f) * 2 ** shift
    if ((byte & 0x80) === 0) return [value, next]
  }
}

function u32(value: number): number[] {
  const out: number[] = []
  for (let left = value; ;) {
    const low = left % 128
    left = Math.floor(left / 128)
    if (left === 0) return [...out, low]
    out.push(low | 0x80)
  }
}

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
      // Memory section: one memory, flag 1 (it has a maximum), its minimum, its maximum.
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

export async function loadWasm(
  { folder, whenMissing }: Pick<BoilerplateWasm, "folder" | "whenMissing">,
  maxMemoryBytes?: number,
): Promise<BoilerplateExports> {
  const wasmExecPath = path.join(folder, "wasm_exec.js")
  const wasmPath = path.join(folder, "boilerplate-full.wasm.br")

  const read = async () => {
    Object.assign(globalThis, { fs: GO_FS })
    withPosixProcess(process)
    await import(pathToFileURL(wasmExecPath).href)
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
  go.exit = () => {}
  const { instance } = await WebAssembly.instantiate(wasmBytes, go.importObject)

  // Not awaited: Go's main() blocks forever in select {}, so go.run never settles.
  void go.run(instance)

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

export const RenderRequest = Schema.Struct({
  template: Schema.String,
  varsJSON: Schema.String,
  maxChars: Schema.optionalKey(Schema.Number),
})
export type RenderRequest = typeof RenderRequest.Type

export const WorkerStarted = Schema.Union([
  Schema.TaggedStruct("Loaded", {}),
  Schema.TaggedStruct("LoadFailed", { message: Schema.String }),
])
export type WorkerStarted = typeof WorkerStarted.Type

export const RenderReply = Schema.Union([
  Schema.TaggedStruct("Rendered", {
    text: Schema.String,
    length: Schema.Number,
    memoryBytes: Schema.Number,
  }),
  Schema.TaggedStruct("Failed", { message: Schema.String }),
  Schema.TaggedStruct("Stopped", { message: Schema.String }),
])
export type RenderReply = typeof RenderReply.Type
