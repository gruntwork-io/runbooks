/** peakMiB() reads VmHWM on Linux, as a Bun.spawnSync child's maxRSS (vfork, exec) is at least its parent's peak. */
export const PEAK_MIB_SOURCE = `
const { readFileSync: readStatus } = await import("node:fs")
const peakMiB = () => {
  let kib = process.resourceUsage().maxRSS
  try {
    const hwm = /^VmHWM:\\s+(\\d+) kB$/m.exec(readStatus("/proc/self/status", "utf8"))
    if (hwm !== null) kib = Number(hwm[1])
  } catch {}
  return Math.round(kib / 1024)
}
`
