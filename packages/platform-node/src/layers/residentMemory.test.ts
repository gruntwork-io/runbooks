import { describe, expect, it } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { procStatusBytes, psBytes, residentBytes } from "./residentMemory.ts"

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

  // A `ps` first on PATH is the program of whoever put it there, and it
  // runs as the person does, every 20 ms.
  it("reads a process's memory with /bin/ps, never a ps first on PATH", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "resident-ps-"))
    const ran = path.join(dir, "ran")
    writeFileSync(path.join(dir, "ps"), `#!/bin/sh\ntouch '${ran}'\necho 1\n`, { mode: 0o755 })
    const before = process.env["PATH"]
    process.env["PATH"] = `${dir}${path.delimiter}${before ?? ""}`
    try {
      // The platform is named, so the Linux runner reads with ps too.
      const read = await residentBytes(process.pid, "darwin")
      expect(existsSync(ran)).toBe(false)
      if (existsSync("/bin/ps")) expect(read).toBeGreaterThan(1024 * 1024)
    } finally {
      if (before === undefined) delete process.env["PATH"]
      else process.env["PATH"] = before
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("reads nothing on Windows, whatever the process", async () => {
    expect(await residentBytes(process.pid, "win32")).toBeUndefined()
  })

  it("reads nothing of a process that has ended", async () => {
    const ended = Bun.spawnSync([process.execPath, "-e", ""])
    expect(await residentBytes(ended.pid)).toBeUndefined()
  })
})
