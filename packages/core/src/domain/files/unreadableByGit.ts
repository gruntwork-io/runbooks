import { RepositoryUnreadable } from "./shapes.ts"
import type { GitError, SpawnError } from "../../errors/index.ts"
import { isNoRepository } from "../git/failure.ts"
import { noRepositoryIn } from "../git/operations.ts"

export const unreadableByGit = (
  folder: string,
  error: GitError | SpawnError,
  lead: string,
): RepositoryUnreadable => {
  if (isNoRepository(error))
    return new RepositoryUnreadable({ folder, noRepository: true, message: noRepositoryIn(folder) })
  const why = error._tag === "GitError" && error.stderr !== "" ? `: ${error.stderr}` : "."
  return new RepositoryUnreadable({ folder, message: `${lead}${why}` })
}
