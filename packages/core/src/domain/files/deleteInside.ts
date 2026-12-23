import { Data, Effect } from "effect"
import { type FileWriteError, PathTraversalError } from "../../errors/index.ts"
import { FileSystem } from "../../services/FileSystem.ts"

export const parentOf = (file: string): string =>
  file.slice(0, Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"))) || "/"

/** Node has no unlinkat: a folder swapped for a link mid-delete still leads the rest of it out. */
export const deleteInside = Effect.fnUntraced(function* (
  folder: string,
  container: string,
): Effect.fn.Return<void, PathTraversalError | FileWriteError, FileSystem> {
  const fs = yield* FileSystem
  if (!(yield* fs.isContainedInReal(parentOf(folder), container)))
    return yield* new PathTraversalError({
      path: folder,
      message: `Runbooks deleted nothing: ${folder} now leads out of ${container} through a symbolic link, or the links on its way can't be followed.`,
    })
  yield* fs.rm(folder, { recursive: true, force: true })
})

export const GIT_ASIDE = ".git-deleted-by-runbooks"

export class GitAsideError extends Data.TaggedError("GitAsideError")<{
  readonly folder: string
  readonly cause: unknown
}> {}

export const deleteCheckoutInside = Effect.fnUntraced(function* (
  folder: string,
  container: string,
): Effect.fn.Return<void, PathTraversalError | GitAsideError | FileWriteError, FileSystem> {
  const fs = yield* FileSystem
  const linked = yield* fs.isSymbolicLink(folder).pipe(Effect.orElseSucceed(() => true))
  if (!linked) {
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
