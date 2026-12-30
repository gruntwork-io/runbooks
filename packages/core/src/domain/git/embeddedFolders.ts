import { Effect } from "effect"
import { FileSystem } from "../../services/FileSystem.ts"
import { joinedPath } from "../boilerplate/formSpec.ts"

export const embeddedFolders = (repoPath: string, untracked: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const looked = new Set<string>()
    const found = new Set<string>()
    for (const path of untracked) {
      const parts = path.split("/")
      for (let depth = 1; depth < parts.length; depth++) {
        const folder = parts.slice(0, depth).join("/")
        if (found.has(folder)) break
        if (looked.has(folder)) continue
        looked.add(folder)
        if (yield* fs.exists(joinedPath(repoPath, `${folder}/.git`))) {
          found.add(folder)
          break
        }
      }
    }
    return [...found]
  })
