/**
 * Source for a test's child process (`bun -e`): `peakMiB()`, the peak
 * resident memory of that process in MiB.
 *
 * On Linux it is the high-water mark of the process's own memory map
 * (`VmHWM` in /proc/self/status). getrusage's maxRSS there also keeps the
 * peak of the memory map exec replaced, and Bun.spawnSync starts a child by
 * vfork and exec, so a child's maxRSS is at least its parent's peak: a test
 * runner that had grown to 2.5 GiB made every child read 2.5 GiB. Elsewhere
 * it is maxRSS, which is the process's own.
 */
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
