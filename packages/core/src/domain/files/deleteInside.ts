import { Effect } from "effect"
import { PathTraversalError } from "../../errors/index.ts"
import { FileSystem } from "../../services/FileSystem.ts"

/** The folder `file` is in: its path to its last separator. No `node:path`, as blocks load this. */
const parentOf = (file: string): string =>
  file.slice(0, Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"))) || "/"

/**
 * Deletes `folder`, with everything in it, while it is still inside
 * `container`. A caller checked that once, when it resolved `folder`
 * (the engine's resolvePaths), but a folder on its way may have been
 * swapped for a symbolic link since, which would take the delete out of
 * `container`. So just before the delete, the folder `folder` is in must
 * still be `container` or inside it, every link in either followed, as
 * resolvePaths checks it (`isContainedInReal`). `folder` itself, when it
 * is a link, goes as a link, and what it leads to stays. A swap between
 * the check and the delete, the time one call takes, still leads the
 * delete out: Node has no delete that refuses to follow a link on the way.
 *
 * It fails with a PathTraversalError, having deleted nothing, when the
 * folder now leads out, or its links can't be followed. It fails with the
 * FileWriteError of a delete that stopped part of the way, which may have
 * deleted some of the folder already.
 */
export const deleteInside = Effect.fnUntraced(function* (folder: string, container: string) {
  const fs = yield* FileSystem
  if (!(yield* fs.isContainedInReal(parentOf(folder), container)))
    return yield* new PathTraversalError({
      path: folder,
      message: `Runbooks deleted nothing: ${folder} now leads out of ${container} through a symbolic link, or the links on its way can't be followed.`,
    })
  yield* fs.rm(folder, { recursive: true, force: true })
})
