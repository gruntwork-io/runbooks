import { Effect } from "effect"
import { FileSystem } from "../../services/FileSystem.ts"
import { GitClient } from "../../services/GitClient.ts"
import { joinedPath } from "../boilerplate/formSpec.ts"

const foldersAbove = (path: string): string[] => {
  const parts = path.split("/")
  return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join("/"))
}

export const embeddedFolders = (repoPath: string, untracked: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const git = yield* GitClient
    const looked = new Map<string, boolean>()
    const withGit: string[][] = []
    for (const path of untracked) {
      const found: string[] = []
      for (const folder of foldersAbove(path)) {
        const has = looked.get(folder) ?? (yield* fs.exists(joinedPath(repoPath, `${folder}/.git`)))
        looked.set(folder, has)
        if (has) found.push(folder)
      }
      withGit.push(found)
    }
    const candidates = [...new Set(withGit.flat())]
    if (candidates.length === 0) return []
    const tracked = yield* git.trackedFiles(repoPath, candidates)
    const holding = new Set(tracked.flatMap(foldersAbove))
    return [...new Set(withGit.flatMap((found) => found.find((at) => !holding.has(at)) ?? []))]
  })
