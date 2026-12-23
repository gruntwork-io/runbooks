import { readFileSync } from "node:fs"
import { constants } from "node:os"
import { dlopen, ptr } from "bun:ffi"

const HANGUP = constants.signals.SIGHUP
const IGNORED = 1n

function ignoredOnMac(): boolean {
  const library = dlopen("libSystem.B.dylib", {
    sigaction: { args: ["int", "ptr", "ptr"], returns: "int" },
  })
  try {
    const current = new BigUint64Array(4)
    if (library.symbols.sigaction(HANGUP, null, ptr(current)) !== 0)
      throw new Error("sigaction failed")
    return current[0] === IGNORED
  } finally {
    library.close()
  }
}

function ignoredOnLinux(): boolean {
  const mask = /^SigIgn:\s*([0-9a-f]+)$/mu.exec(readFileSync("/proc/self/status", "utf8"))?.[1]
  if (mask === undefined) throw new Error("/proc/self/status has no SigIgn")
  return ((BigInt(`0x${mask}`) >> BigInt(HANGUP - 1)) & 1n) === 1n
}

/** Whether a closed terminal ends this process, as it does unless `nohup` started it. Listening for SIGHUP undoes `nohup`, so ask before. */
export function endsWithTerminal(platform: NodeJS.Platform): boolean {
  try {
    if (platform === "win32") return true
    return platform === "darwin" ? !ignoredOnMac() : !ignoredOnLinux()
  } catch {
    return false
  }
}
