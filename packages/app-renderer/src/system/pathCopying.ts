import { type ShellPlatform, shellPathFor } from "@runbooks/core/protocol"
import type { PathCopying } from "@runbooks/ui/copy-path"

export const hostPlatform = (): ShellPlatform => {
  const { userAgent } = globalThis.navigator
  if (/Windows/i.test(userAgent)) return "win32"
  return /Mac/i.test(userAgent) ? "darwin" : "linux"
}

export const pathCopying =
  (platform: ShellPlatform): PathCopying =>
  (path) =>
    shellPathFor(platform, path)
