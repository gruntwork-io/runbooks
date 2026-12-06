/**
 * How much memory a running process holds, read from outside it, as the
 * platform tells it: the resident set on Linux and macOS, the working set
 * on Windows. A spawner reads it to stop a child that holds too much
 * (`SpawnOptions.maxMemoryBytes`).
 *
 *  - Linux: `VmRSS` in `/proc/<pid>/status`, which takes no process to read.
 *  - macOS and the other Unixes: `ps -o rss= -p <pid>`.
 *  - Windows: `tasklist`'s "Mem Usage" column.
 */
import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"

/** How long `ps` or `tasklist` has to answer. */
const TOOL_TIMEOUT_MS = 2_000

const KIB = 1024

/** The `VmRSS` of a `/proc/<pid>/status` text, in bytes. */
export function procStatusBytes(status: string): number | undefined {
  const kib = /^VmRSS:\s*(\d+)\s*kB\s*$/m.exec(status)?.[1]
  return kib === undefined ? undefined : Number(kib) * KIB
}

/** What `ps -o rss= -p <pid>` prints: the resident set in KiB, and nothing else. */
export function psBytes(output: string): number | undefined {
  const kib = /^\s*(\d+)\s*$/.exec(output)?.[1]
  return kib === undefined ? undefined : Number(kib) * KIB
}

/**
 * What `tasklist /FI "PID eq <pid>" /FO CSV /NH` prints for a process: a row
 * of quoted fields, the last the memory in KiB, written as the system's
 * language writes a number (`"12,345 K"`, `"12.345 K"`, `"12 345 Ko"`). No
 * process, and no row.
 */
export function tasklistBytes(output: string): number | undefined {
  const last = /"([^"]*)"\s*$/m.exec(output.trim())?.[1]
  const kib = last?.replace(/\D/g, "")
  return kib === undefined || kib === "" ? undefined : Number(kib) * KIB
}

/** What `file` prints, or undefined when it can't be run, fails, or takes too long. */
const printed = (file: string, args: string[]): Promise<string | undefined> =>
  new Promise((resolve) => {
    execFile(
      file,
      args,
      { encoding: "utf8", timeout: TOOL_TIMEOUT_MS, windowsHide: true },
      (error, stdout) => resolve(error === null ? stdout : undefined),
    )
  })

/**
 * The memory the process `pid` holds, in bytes, or undefined when it can't
 * be read: it has ended, or the platform's tool is not there or answers
 * in a form this does not read.
 */
export async function residentBytes(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): Promise<number | undefined> {
  if (platform === "linux")
    return procStatusBytes(await readFile(`/proc/${pid}/status`, "utf8").catch(() => ""))
  if (platform === "win32") {
    const output = await printed("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"])
    return output === undefined ? undefined : tasklistBytes(output)
  }
  // macOS, and any other Unix.
  const output = await printed("ps", ["-o", "rss=", "-p", String(pid)])
  return output === undefined ? undefined : psBytes(output)
}
