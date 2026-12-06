import { describe, expect, it } from "bun:test"
import { PEAK_MIB_SOURCE } from "./peakMemory.ts"

/** A child that fills `mib` MiB, then prints its own peak by `PEAK_MIB_SOURCE`. */
const peakOfChild = (mib: number) => {
  const ran = Bun.spawnSync([
    process.execPath,
    "-e",
    `${PEAK_MIB_SOURCE}\nconst held = Buffer.alloc(${mib} * 1024 * 1024, 1)\nconsole.log(peakMiB(), held.length)`,
  ])
  if (!ran.success) throw new Error(ran.stderr.toString())
  return Number(ran.stdout.toString().split(" ")[0])
}

describe("PEAK_MIB_SOURCE", () => {
  it("reads a child's own peak in MiB: at least what it filled, and not its parent's", () => {
    // The parent first holds 640 MiB, so a child that read its parent's peak
    // (getrusage on Linux, after vfork and exec) would fail the ceiling.
    const parent = Buffer.alloc(640 * 1024 * 1024, 1)
    const peak = peakOfChild(256)
    expect(parent.length).toBe(640 * 1024 * 1024)
    expect(peak).toBeGreaterThanOrEqual(256)
    expect(peak).toBeLessThan(256 + 200)
  }, 60_000)
})
