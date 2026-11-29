/**
 * Lists a form's folders (`FormBlock.folders` in the block contract) for the
 * path its field holds: the levels its view picks from. Listing is a read:
 * it writes nothing and runs nothing, so the trust prompt names nothing for
 * it, but the engine lists only in a trusted session, as it runs only there.
 */
import path from "node:path"
import { Effect } from "effect"
import { FileSystem } from "../services/FileSystem.ts"
import { type FolderLevel, LIMITS } from "./protocol.ts"

/** What one listing reads. */
export interface FolderRequest {
  /** The root's folder, absolute: no level may leave it. */
  readonly base: string
  /** The folder the levels start in, relative to `base` (`FolderPicker.root.path`). */
  readonly start: string
  /** The field's path, relative to `start`: each of its folders, split at `/`, a level down. */
  readonly path: string
  /** How many levels at most, at least one. */
  readonly depth: number
}

/** The levels a block that sets `depth` gets: at least one, at most `LIMITS.maxFolderLevels`. */
export const folderDepth = (depth: number | undefined): number =>
  Math.max(1, Math.min(depth ?? LIMITS.maxFolderLevels, LIMITS.maxFolderLevels))

/**
 * The levels for `request`, as `FolderView` says: the start folder's, then
 * one for each folder of the path that the level before lists, while its
 * folder holds any. Each folder is checked to stay in `base` before it is
 * read, after following any link, and one that leaves is the last level.
 */
export const listFolders = Effect.fnUntraced(function* (request: FolderRequest) {
  const fs = yield* FileSystem
  const names = request.path.split("/").filter((name) => name !== "")
  const levels: FolderLevel[] = []
  let at = path.resolve(request.base, request.start)
  for (let level = 0; level < request.depth; level++) {
    const shown = path.relative(request.base, at) || "."
    if (!(yield* fs.isContainedInReal(at, request.base))) {
      levels.push({ _tag: "Outside", message: `${shown} leads outside ${request.base}.` })
      break
    }
    const listed = yield* Effect.result(fs.readdirWithTypes(at))
    if (listed._tag === "Failure") {
      levels.push({ _tag: "Unreadable", message: `${shown} could not be read.` })
      break
    }
    // A folder that is a symbolic link is not a folder in a listing, as today's.
    const folders = listed.success
      .filter((entry) => entry.isDirectory && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .sort()
    if (folders.length === 0 && level > 0) break
    const sent = folders.slice(0, LIMITS.maxFoldersPerLevel)
    levels.push({
      _tag: "Listed",
      folders: sent,
      ...(sent.length < folders.length ? { truncated: true as const } : {}),
    })
    const next = names[level]
    if (next === undefined || !folders.includes(next)) break
    at = path.join(at, next)
  }
  return levels
})
