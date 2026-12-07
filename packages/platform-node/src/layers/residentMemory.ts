/**
 * How much memory a running process holds, read from outside it, as the
 * platform tells it: its resident set. A spawner reads it to stop a child
 * that holds too much (`SpawnOptions.maxMemoryBytes`).
 *
 *  - Linux: `VmRSS` in `/proc/<pid>/status`, which takes no process to read.
 *  - macOS and the other Unixes: `/bin/ps -o rss= -p <pid>`, the system's, not
 *    the first `ps` on PATH.
 *  - Windows: nothing is read, so a process there has no limit. `tasklist`
 *    would give a working set, but no Windows runs this code in a test or
 *    in CI, and a reading no one has seen is not shipped.
 */
import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"

/** How long `ps` has to answer. */
const TOOL_TIMEOUT_MS = 2_000

const KIB = 1024

/** Whether a process's memory can be read on `platform`: it can't on Windows. */
export const readsMemory = (platform: NodeJS.Platform): boolean => platform !== "win32"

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
 * be read: it has ended, the platform's tool is not there or answers in a
 * form this does not read, or the platform is Windows.
 */
export async function residentBytes(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): Promise<number | undefined> {
  if (platform === "linux")
    return procStatusBytes(await readFile(`/proc/${pid}/status`, "utf8").catch(() => ""))
  if (!readsMemory(platform)) return undefined
  // macOS, and any other Unix.
  const output = await printed("/bin/ps", ["-o", "rss=", "-p", String(pid)])
  return output === undefined ? undefined : psBytes(output)
}
