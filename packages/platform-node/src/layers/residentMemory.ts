import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"

const TOOL_TIMEOUT_MS = 2_000

const KIB = 1024

export const readsMemory = (platform: NodeJS.Platform): boolean => platform !== "win32"

export function procStatusBytes(status: string): number | undefined {
  const kib = /^VmRSS:\s*(\d+)\s*kB\s*$/m.exec(status)?.[1]
  return kib === undefined ? undefined : Number(kib) * KIB
}

export function psBytes(output: string): number | undefined {
  const kib = /^\s*(\d+)\s*$/.exec(output)?.[1]
  return kib === undefined ? undefined : Number(kib) * KIB
}

const printed = (file: string, args: string[]): Promise<string | undefined> =>
  new Promise((resolve) => {
    execFile(
      file,
      args,
      { encoding: "utf8", timeout: TOOL_TIMEOUT_MS, windowsHide: true },
      (error, stdout) => resolve(error === null ? stdout : undefined),
    )
  })

export async function residentBytes(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): Promise<number | undefined> {
  if (platform === "linux")
    return procStatusBytes(await readFile(`/proc/${pid}/status`, "utf8").catch(() => ""))
  if (!readsMemory(platform)) return undefined
  const output = await printed("/bin/ps", ["-o", "rss=", "-p", String(pid)])
  return output === undefined ? undefined : psBytes(output)
}
