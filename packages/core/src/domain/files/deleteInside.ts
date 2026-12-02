import { Data, Effect } from "effect"
import { PathTraversalError } from "../../errors/index.ts"
import { FileSystem } from "../../services/FileSystem.ts"

/** The folder `file` is in: its path to its last separator, `/` at the root. No `node:path`, as blocks load this. */
export const parentOf = (file: string): string =>
  file.slice(0, Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"))) || "/"

/**
 * Deletes `folder`, with everything in it, while it is still inside
 * `container`. A caller checked that once, when it resolved `folder`
 * (the engine's resolvePaths), but a folder on its way may have been
 * swapped for a symbolic link since, which would take the delete out of
 * `container`. So just before the delete, the folder `folder` is in must
 * still be `container` or inside it, every link in either followed, as
 * resolvePaths checks it (`isContainedInReal`). `folder` itself, when it
 * is a link, goes as a link, and what it leads to stays.
 *
 * It narrows the window; it doesn't close it. A folder on the way swapped
 * for a link after the check, at any time until the whole recursive delete
 * ends, still leads the rest of the delete out: Node has no `unlinkat`, so
 * no delete that holds a folder open and refuses to follow a link on the
 * way. The reviewer's swap mid-delete, on 6000 files, deleted 1890 or 5433
 * lookalike files outside under Node 24.22, and all of them under Bun.
 * Only a process of the same user, that may write in `container`, can
 * swap one, so it gains no privilege it didn't have.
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

/** Where `deleteCheckoutInside` moves a checkout's `.git` first, inside the folder it deletes. */
export const GIT_ASIDE = ".git-deleted-by-runbooks"

/** The checkout's `.git` could not be moved aside, so nothing was deleted. */
export class GitAsideError extends Data.TaggedError("GitAsideError")<{
  readonly folder: string
  readonly cause: unknown
}> {}

/**
 * Deletes `folder`, a checkout or not, as `deleteInside` does, its `.git`
 * first: moved aside (`GIT_ASIDE`) in one rename, so a delete that stops
 * part of the way never leaves a checkout git still takes, whole or in
 * part. A `.git` a delete moved aside before and left goes before that,
 * so the rename has a free name. A `.git` that is a file or a link moves
 * as one. A folder that is itself a link goes as a link: the `.git`
 * through it is not its own.
 *
 * It fails with a PathTraversalError, having deleted nothing, as
 * `deleteInside` does; with a GitAsideError, having deleted nothing, when
 * the `.git` can't be moved; or with the FileWriteError of a delete that
 * stopped part of the way, after the `.git` went.
 */
export const deleteCheckoutInside = Effect.fnUntraced(function* (
  folder: string,
  container: string,
) {
  const fs = yield* FileSystem
  const linked = yield* fs.isSymbolicLink(folder).pipe(Effect.orElseSucceed(() => true))
  if (!linked) {
    // It checks that the folder is still inside `container`, as the last delete does.
    yield* deleteInside(`${folder}/${GIT_ASIDE}`, container)
    yield* fs.rename(`${folder}/.git`, `${folder}/${GIT_ASIDE}`).pipe(
      Effect.catchTags({
        FileNotFoundError: () => Effect.void,
        FileWriteError: ({ cause }) => Effect.fail(new GitAsideError({ folder, cause })),
      }),
    )
  }
  yield* deleteInside(folder, container)
})
