/**
 * A command that never ends, for tests that stop a run and check that
 * nothing it started is left running.
 */
import * as fs from "node:fs"
import * as path from "node:path"

export interface StuckCommand {
  /** Its path: `dir/name`. */
  readonly command: string
  /** Waits until it has started, then gives its process id and its parent's. */
  readonly started: () => Promise<{ readonly pid: number; readonly parent: number }>
}

/** How long `started` waits for the command to start. */
const START_WAIT_MS = 10_000

/** How long `stopsWithin`'s callers give a killed process to be gone, zombie reaping included. */
export const STOP_WAIT_MS = 2_000

const POLL_MS = 20

const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })

/**
 * Writes `dir/name`: a shell script that records its process id and its
 * parent's, then sleeps for a minute.
 */
export function writeStuckCommand(dir: string, name: string): StuckCommand {
  const command = path.join(dir, name)
  const pids = path.join(dir, `${name}.pids`)
  fs.writeFileSync(command, `#!/bin/sh\necho "$$ $PPID" >> '${pids}'\nexec sleep 60\n`, {
    mode: 0o755,
  })
  const started = async () => {
    const deadline = Date.now() + START_WAIT_MS
    while (Date.now() < deadline) {
      const first = fs.existsSync(pids) ? fs.readFileSync(pids, "utf8").split("\n")[0] : ""
      const [pid, parent] = (first ?? "").trim().split(" ").map(Number)
      if (pid !== undefined && parent !== undefined && pid > 0 && parent > 0) return { pid, parent }
      await pause(POLL_MS)
    }
    throw new Error(`${name} did not start within ${START_WAIT_MS} ms`)
  }
  return { command, started }
}

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Whether every one of `pids` has stopped within `ms`. Any still running is
 * then sent SIGKILL, so a failing test leaves nothing behind.
 */
export async function stopsWithin(pids: ReadonlyArray<number>, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms
  while (pids.some(isRunning) && Date.now() < deadline) await pause(POLL_MS)
  const left = pids.filter(isRunning)
  for (const pid of left) process.kill(pid, "SIGKILL")
  return left.length === 0
}
