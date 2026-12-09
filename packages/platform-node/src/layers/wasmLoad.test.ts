import { describe, expect, it, spyOn } from "bun:test"
import { GO_FS, withMemoryCap, withPosixProcess } from "./wasmLoad.ts"

describe("the file system Go's syscall reads in the boilerplate WASM", () => {
  const refused = Object.keys(GO_FS).filter(
    (name) => !["constants", "writeSync", "write", "fsync"].includes(name),
  )

  it("fails every call but a write as not implemented, so a template opens no file", () => {
    expect(refused).toContain("open")
    expect(refused).toContain("readdir")
    expect(refused).toContain("unlink")
    for (const name of refused) {
      const answers: unknown[] = []
      const call = (GO_FS as Record<string, unknown>)[name] as (
        ...args: ReadonlyArray<unknown>
      ) => void
      call("/etc/passwd", 0, 0o644, (error: unknown) => answers.push(error))
      expect({ name, answers }).toEqual({
        name,
        answers: [expect.objectContaining({ code: "ENOSYS" })],
      })
    }
  })

  it("takes each write and puts it nowhere: not stdout, where runbooks mcp speaks JSON-RPC, nor stderr", () => {
    const watched = [
      spyOn(process.stdout, "write"),
      spyOn(process.stderr, "write"),
      spyOn(console, "log"),
      spyOn(console, "error"),
      spyOn(console, "warn"),
    ]
    try {
      const said = new TextEncoder().encode("fatal error: runtime: out of memory\n")
      expect(GO_FS.writeSync(1, said)).toBe(said.length)
      expect(GO_FS.writeSync(2, said)).toBe(said.length)
      const written: unknown[] = []
      GO_FS.write(2, said, 0, said.length, null, (...answer) => written.push(answer))
      expect(written).toEqual([[null, said.length]])
      expect(watched.map((spy) => spy.mock.calls)).toEqual([[], [], [], [], []])
    } finally {
      for (const spy of watched) spy.mockRestore()
    }
  })
})

describe("withPosixProcess", () => {
  const IDS = ["getuid", "getgid", "geteuid", "getegid"] as const

  it("gives a process with none of the POSIX functions an id of -1 and no groups, as Go's own stand-in does", () => {
    const windows: Record<string, () => unknown> = {}
    withPosixProcess(windows)
    for (const id of IDS) expect({ id, answer: windows[id]?.() }).toEqual({ id, answer: -1 })
    let failure: unknown
    try {
      windows["getgroups"]?.()
    } catch (error) {
      failure = error
    }
    expect(failure).toMatchObject({ code: "ENOSYS" })
  })

  it("leaves the functions a process has", () => {
    const posix = { getuid: () => 501, getgid: () => 20, geteuid: () => 502, getegid: () => 21 }
    const getgroups = () => [20]
    const process = { ...posix, getgroups }
    withPosixProcess(process)
    expect(IDS.map((id) => process[id]())).toEqual([501, 20, 502, 21])
    expect(process.getgroups).toBe(getgroups)
  })
})

describe("withMemoryCap", () => {
  const PAGE = 65_536
  /** Unsigned LEB128, as a module writes a number. */
  const leb = (value: number): number[] =>
    value < 128 ? [value] : [(value % 128) | 0x80, ...leb(Math.floor(value / 128))]
  /**
   * A module with a custom section, its memory's `limits` (a minimum, and a
   * maximum when given), and the memory exported as `mem`.
   */
  const moduleWith = (...limits: ReadonlyArray<number>): Uint8Array => {
    const memory = [1, limits.length - 1, ...limits.flatMap(leb)]
    const header = [0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]
    const custom = [0, 4, 3, 0x61, 0x62, 0x63]
    const exported = [7, 7, 1, 3, 0x6d, 0x65, 0x6d, 2, 0]
    return new Uint8Array([...header, ...custom, 5, ...leb(memory.length), ...memory, ...exported])
  }
  /** The memory of `bytes` instantiated: its pages, and how many more it can grow by. */
  const grows = (bytes: Uint8Array) => {
    const memory = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports["mem"]
    if (!(memory instanceof WebAssembly.Memory)) throw new Error("no memory")
    const pages = memory.buffer.byteLength / PAGE
    let more = 0
    for (;;) {
      try {
        memory.grow(1)
        more++
      } catch {
        return { pages, more }
      }
      if (more > 400) return { pages, more }
    }
  }

  it("gives a memory with no maximum one, rounded down to whole pages, and keeps the rest of the module", () => {
    expect(grows(moduleWith(1)).more).toBeGreaterThan(400)
    expect(grows(withMemoryCap(moduleWith(1), 3.5 * PAGE))).toEqual({ pages: 1, more: 2 })
  })

  it("keeps a lower maximum, and lowers a higher one", () => {
    expect(grows(withMemoryCap(moduleWith(1, 2), 3 * PAGE))).toEqual({ pages: 1, more: 1 })
    expect(grows(withMemoryCap(moduleWith(1, 5), 3 * PAGE))).toEqual({ pages: 1, more: 2 })
  })

  it("writes numbers past a byte as a module does: a minimum of 200 pages, a maximum of 300", () => {
    expect(grows(withMemoryCap(moduleWith(200), 300 * PAGE))).toEqual({ pages: 200, more: 100 })
  })

  it("refuses a module whose memory starts past the bound, or that has none of its own", () => {
    expect(() => withMemoryCap(moduleWith(4), 3 * PAGE)).toThrow(
      `The boilerplate WASM starts with ${4 * PAGE} bytes of memory, more than the ${3 * PAGE} it may use.`,
    )
    expect(() => withMemoryCap(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]), PAGE)).toThrow(
      "The boilerplate WASM has no memory of its own for Runbooks to bound.",
    )
  })
})
