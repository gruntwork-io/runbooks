import { describe, expect, it } from "bun:test"
import { procStatusBytes, psBytes, residentBytes, tasklistBytes } from "./residentMemory.ts"

describe("what each platform's tool says of a process's memory", () => {
  it("reads VmRSS from /proc/<pid>/status, in KiB", () => {
    const status = [
      "Name:\tboilerplate",
      "VmPeak:\t 4194304 kB",
      "VmRSS:\t  123456 kB",
      "RssAnon:\t  100000 kB",
    ].join("\n")
    expect(procStatusBytes(status)).toBe(123_456 * 1024)
    // The first line to start with VmRSS, not RssAnon or VmPeak.
    expect(procStatusBytes("Name:\tx\nVmPeak:\t 9 kB\n")).toBeUndefined()
    expect(procStatusBytes("")).toBeUndefined()
  })

  it("reads the one number ps -o rss= prints, and nothing else", () => {
    expect(psBytes("  24576\n")).toBe(24_576 * 1024)
    expect(psBytes("")).toBeUndefined()
    expect(psBytes("  RSS\n  24576\n")).toBeUndefined()
    expect(psBytes("ps: no such process")).toBeUndefined()
  })

  it("reads the last field of tasklist's row, whatever separates its thousands", () => {
    const row = (memory: string) => `"boilerplate.exe","1234","Console","1","${memory}"\r\n`
    expect(tasklistBytes(row("123,456 K"))).toBe(123_456 * 1024)
    expect(tasklistBytes(row("123.456 K"))).toBe(123_456 * 1024)
    expect(tasklistBytes(row("123 456 Ko"))).toBe(123_456 * 1024)
    expect(tasklistBytes(row("N/A"))).toBeUndefined()
    expect(
      tasklistBytes("INFO: No tasks are running which match the specified criteria.\r\n"),
    ).toBe(undefined)
    expect(tasklistBytes("")).toBeUndefined()
  })
})

describe("residentBytes, on this platform", () => {
  it("reads the memory of another running process, about what it holds", async () => {
    const MIB = 1024 * 1024
    // Filled, so each page is held. Its own process: a process that held and
    // freed memory before gives it back its resident pages without growing.
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        'const held = Buffer.alloc(200 * 1024 * 1024, 1); console.log("held"); setTimeout(() => held.length, 60_000)',
      ],
      { stdout: "pipe" },
    )
    try {
      await child.stdout.getReader().read()
      const read = await residentBytes(child.pid)
      expect(read).toBeGreaterThan(200 * MIB)
      expect(read).toBeLessThan(400 * MIB)
    } finally {
      child.kill()
    }
  })

  it("reads nothing of a process that has ended", async () => {
    const ended = Bun.spawnSync([process.execPath, "-e", ""])
    expect(await residentBytes(ended.pid)).toBeUndefined()
  })
})
