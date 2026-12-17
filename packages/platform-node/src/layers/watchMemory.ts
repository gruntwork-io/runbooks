import { readsMemory, residentBytes } from "./residentMemory.ts"

export const MEMORY_POLL_MS = 20

export interface WatchedProcess {
  readonly pid?: number | undefined
  readonly exitCode: number | null
  readonly signalCode: NodeJS.Signals | null
}

export interface MemoryWatchPlumbing {
  readonly read?: (pid: number, platform: NodeJS.Platform) => Promise<number | undefined>
  readonly every?: (tick: () => void, millis: number) => () => void
  readonly platform?: NodeJS.Platform
}

const everyMillis = (tick: () => void, millis: number): (() => void) => {
  const timer = setInterval(tick, millis)
  timer.unref()
  return () => clearInterval(timer)
}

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
  if (pid === undefined || !readsMemory(platform)) return () => {}
  const ended = () => proc.exitCode !== null || proc.signalCode !== null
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
      // It may have ended while it was read, and a reaped process's pid may be another's.
      if (bytes === undefined || bytes <= limit || ended()) return
      end()
      exceeded()
    })
  }, MEMORY_POLL_MS)
  return end
}
