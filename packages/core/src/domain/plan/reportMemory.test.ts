/**
 * What reading run reports holds. A run report is a list of an entry for
 * each unit of a stack, `{"Name":"abcde","Result":"failed"}` at the least:
 * 35 bytes, so 1.8 million in the 63 MB a file may be. Each is measured in
 * a process of its own, whose peak memory is the one number that holds
 * however it is kept.
 */
import { describe, expect, it } from "bun:test"
import { PEAK_MIB_SOURCE } from "../../test-utils/peakMemory.ts"

const DOMAIN = import.meta.dirname

/**
 * Reads `files` run reports of 1.8 million entries, each name its own, from
 * an in-memory file system (each file the one text), and prints what it
 * gave and the peak memory of the process in MiB.
 */
const CHILD = `
import { Effect, Layer, Stream } from "effect"
${PEAK_MIB_SOURCE}
const { FileSystem } = await import("${DOMAIN}/../../services/FileSystem.ts")
const { testFileSystem } = await import("${DOMAIN}/../../test-utils/TestFileSystem.ts")
const { readPlanDir } = await import("${DOMAIN}/planDir.ts")
const files = Number(process.argv[1])
// 35 bytes an entry, 1.8 million of them, written as bytes so that making the text leaves no garbage behind.
const text = (() => {
  const count = 1_800_000
  const head = Buffer.from('{"Name":"')
  const tail = Buffer.from('","Result":"failed"}')
  const bytes = Buffer.alloc(count * 35 + 1)
  let at = bytes.write("[")
  for (let n = 0; n < count; n++) {
    if (n > 0) bytes[at++] = 0x2c
    at += head.copy(bytes, at)
    for (let k = 4, rest = n; k >= 0; k--, rest = Math.floor(rest / 26)) bytes[at + k] = 97 + (rest % 26)
    at += 5
    at += tail.copy(bytes, at)
  }
  bytes[at++] = 0x5d
  return bytes.toString("latin1", 0, at)
})()
const made = peakMiB()
const entries = Array.from({ length: files }, (_, k) => ({
  path: "/run/plans/u" + k + "/report.json",
  relativePath: "u" + k + "/report.json",
  isFile: true,
  isDirectory: false,
  size: text.length,
}))
const fs = {
  ...testFileSystem(),
  walk: () => Stream.fromIterable(entries),
  readFileUpTo: () => Effect.succeed({ text, truncated: false }),
}
const read = await Effect.runPromise(readPlanDir("/run/plans").pipe(Effect.provide(Layer.succeed(FileSystem, fs))))
const summary = read._tag === "Some" ? read.value : undefined
console.log(JSON.stringify({
  peakMiB: peakMiB(),
  madeMiB: made,
  units: summary?.units.length,
  omittedUnits: summary?.omittedUnits ?? 0,
  totalAdd: summary?.totals.add,
}))
`

const readReports = (files: number) => {
  const ran = Bun.spawnSync([process.execPath, "-e", CHILD, String(files)], {
    cwd: `${DOMAIN}/../../../../..`,
  })
  if (!ran.success) throw new Error(ran.stderr.toString())
  return JSON.parse(ran.stdout.toString()) as {
    peakMiB: number
    madeMiB: number
    units: number
    omittedUnits: number
    totalAdd: number
  }
}

describe("readPlanDir's memory for a run report", () => {
  it("holds under 700 MiB at its peak for a report of 1.8 million units, each counted", () => {
    const read = readReports(1)
    // The text alone is 63 MB, so a peak under it was not read in MiB.
    expect(read.madeMiB).toBeGreaterThan(60)
    expect(read.peakMiB).toBeGreaterThanOrEqual(read.madeMiB)
    expect(read.peakMiB).toBeLessThan(700)
    // Held at 4 MiB of JSON, the rest left out and counted: every name is one unit.
    expect(read.units).toBeLessThan(30_000)
    expect(read.units + read.omittedUnits).toBe(1_800_000)
    expect(read.totalAdd).toBe(0)
  }, 120_000)

  it("holds under 700 MiB at its peak for four such reports, 253 MB in all, each name read in each", () => {
    const read = readReports(4)
    expect(read.madeMiB).toBeGreaterThan(60)
    expect(read.peakMiB).toBeGreaterThanOrEqual(read.madeMiB)
    expect(read.peakMiB).toBeLessThan(700)
    expect(read.units).toBeLessThan(30_000)
    expect(read.totalAdd).toBe(0)
  }, 120_000)
})
