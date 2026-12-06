/**
 * The watch the spawner keeps on a process that has a memory limit
 * (`SpawnOptions.maxMemoryBytes`): its memory is read as it runs, and
 * `exceeded` is called at the first reading past the limit.
 */
import { readsMemory, residentBytes } from "./residentMemory.ts"

/**
 * How often the memory of a watched process is read. A reading by `ps`
 * takes 1 to 2 ms. The boilerplate CLI grows by about 3.5 GB a second, and
 * one with a limit of 1 GiB peaked at 1.12 to 1.20 GiB before it was
 * stopped: the limit, and what it takes between two readings.
 */
export const MEMORY_POLL_MS = 20

/** The parts of a child process the watch reads: `ChildProcess` has them. */
export interface WatchedProcess {
  readonly pid?: number | undefined
  /** Set once the process has exited and been reaped, as a signal's end is by `signalCode`. */
  readonly exitCode: number | null
  readonly signalCode: NodeJS.Signals | null
}

/** What the watch takes from outside, as a test gives its own. */
export interface MemoryWatchPlumbing {
  /** The memory a process holds, or undefined when it can't be read. */
  readonly read?: (pid: number, platform: NodeJS.Platform) => Promise<number | undefined>
  /** Calls `tick` every `millis` until the function it returns is called. */
  readonly every?: (tick: () => void, millis: number) => () => void
  readonly platform?: NodeJS.Platform
}

const everyMillis = (tick: () => void, millis: number): (() => void) => {
  const timer = setInterval(tick, millis)
  // A watch holds no process open: the child's pipes do.
  timer.unref()
  return () => clearInterval(timer)
}

/**
 * Reads the memory of `proc` every `MEMORY_POLL_MS`, and calls `exceeded`
 * once at the first reading past `limit`, which ends the watch. The watch
 * also ends, at its next tick, once the process has. It reads one process
 * at a time and nothing of one that has ended: the pid of a process that
 * has been reaped may be another's by then. A reading that fails leaves the
 * process alone. Returns what ends the watch.
 */
export function watchMemory(
  proc: WatchedProcess,
  limit: number,
  exceeded: () => void,
  {
    read = residentBytes,
    every = everyMillis,
    platform = process.platform,
  }: MemoryWatchPlumbing = {},
): () => void {
  const pid = proc.pid
  // No pid: the process did not start. Nothing to read on Windows: no timer.
  if (pid === undefined || !readsMemory(platform)) return () => {}
  const ended = () => proc.exitCode !== null || proc.signalCode !== null
  /** Whether a reading is under way: one at a time. */
  let reading = false
  const end = every(() => {
    if (ended()) {
      end()
      return
    }
    if (reading) return
    reading = true
    void read(pid, platform).then((bytes) => {
      reading = false
      // It may have ended while it was read, and its pid gone to another.
      if (bytes === undefined || bytes <= limit || ended()) return
      end()
      exceeded()
    })
  }, MEMORY_POLL_MS)
  return end
}
