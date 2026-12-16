import * as path from "node:path"
import { Effect, Option } from "effect"
import { FileSystem } from "../../services/FileSystem.ts"

export const gitOnPath = (
  pathValue: string | undefined,
  platform: NodeJS.Platform,
): Effect.Effect<string | undefined, never, FileSystem> =>
  Effect.gen(function* () {
    const files = yield* FileSystem
    const windows = platform === "win32"
    const p = windows ? path.win32 : path.posix
    const programs = windows ? ["git.com", "git.exe"] : ["git"]
    const onADriveOrShare = (entry: string) => /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(entry)
    for (const listed of (pathValue ?? "").split(p.delimiter)) {
      const entry = windows ? listed.replace(/^"(.*)"$/, "$1") : listed
      if (windows ? !onADriveOrShare(entry) : !p.isAbsolute(entry)) continue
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
