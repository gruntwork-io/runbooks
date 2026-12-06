/**
 * What reading run reports holds. A run report is a list of an entry for
 * each unit of a stack, `{"Name":"abcde","Result":"failed"}` at the least:
 * 35 bytes, so 1.8 million in the 63 MB a file may be. Each is measured in
 * a process of its own, whose peak memory is the one number that holds
 * however it is kept.
 */
import { describe, expect, it } from "bun:test"

const DOMAIN = import.meta.dirname

/**
 * Reads `files` run reports of 1.8 million entries, each name its own, from
 * an in-memory file system (each file the one text), and prints what it
 * gave and the peak memory of the process in MiB.
 */
const CHILD = `
import { Effect, Layer, Stream } from "effect"
const { FileSystem } = await import("${DOMAIN}/../../services/FileSystem.ts")
const { testFileSystem } = await import("${DOMAIN}/../../test-utils/TestFileSystem.ts")
const { readPlanDir } = await import("${DOMAIN}/planDir.ts")
const files = Number(process.argv[1])
const name = (n) => {
  let letters = ""
  for (let k = 0; k < 5; k++) { letters = String.fromCharCode(97 + (n % 26)) + letters; n = Math.floor(n / 26) }
  return letters
}
const parts = []
for (let b = 0; b < 18; b++) {
  const rows = []
  for (let i = 0; i < 100_000; i++) rows.push('{"Name":"' + name(b * 100_000 + i) + '","Result":"failed"}')
  parts.push(rows.join(","))
}
const text = "[" + parts.join(",") + "]"
parts.length = 0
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
  peakMiB: Math.round(process.resourceUsage().maxRSS / 1024),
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
    units: number
    omittedUnits: number
    totalAdd: number
  }
}

describe("readPlanDir's memory for a run report", () => {
  it("holds under 700 MiB at its peak for a report of 1.8 million units, each counted", () => {
    const read = readReports(1)
    expect(read.peakMiB).toBeLessThan(700)
    // Held at 4 MiB of JSON, the rest left out and counted: every name is one unit.
    expect(read.units).toBeLessThan(30_000)
    expect(read.units + read.omittedUnits).toBe(1_800_000)
    expect(read.totalAdd).toBe(0)
  }, 120_000)

  it("holds under 700 MiB at its peak for four such reports, 253 MB in all, each name read in each", () => {
    const read = readReports(4)
    expect(read.peakMiB).toBeLessThan(700)
    expect(read.units).toBeLessThan(30_000)
    expect(read.totalAdd).toBe(0)
  }, 120_000)
})
