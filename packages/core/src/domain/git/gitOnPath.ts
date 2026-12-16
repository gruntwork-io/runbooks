import * as path from "node:path"
import { Effect, Option } from "effect"
import { FileSystem } from "../../services/FileSystem.ts"

export const absoluteEntry = (listed: string, platform: NodeJS.Platform): string | undefined => {
  if (platform !== "win32") return path.posix.isAbsolute(listed) ? listed : undefined
  const entry = listed.replace(/^"(.*)"$/, "$1")
  return /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(entry) ? entry : undefined
}

export const gitOnPath = (
  pathValue: string | undefined,
  platform: NodeJS.Platform,
): Effect.Effect<string | undefined, never, FileSystem> =>
  Effect.gen(function* () {
    const files = yield* FileSystem
    const windows = platform === "win32"
    const p = windows ? path.win32 : path.posix
    const programs = windows ? ["git.com", "git.exe"] : ["git"]
    for (const listed of (pathValue ?? "").split(p.delimiter)) {
      const entry = absoluteEntry(listed, platform)
      if (entry === undefined) continue
      for (const program of programs) {
        const candidate = p.join(entry, program)
        const found = yield* Effect.option(files.stat(candidate))
        if (
          Option.exists(
            found,
            ({ isFile, mode }) =>
              isFile && (windows || Option.exists(mode, (bits) => (bits & 0o111) !== 0)),
          )
        )
          return candidate
      }
    }
    return undefined
  })
