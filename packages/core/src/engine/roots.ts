import path from "node:path"
import { Effect, Option, Result } from "effect"
import {
  PathOutsideRoot,
  type RepositoryRef,
  type RootedPath,
  type Roots,
  TaskFailed,
} from "@runbooks/blocks-core/contract"
import { saidPath } from "../domain/boilerplate/said.ts"
import { folderIn, refusalClause } from "../domain/files/folderInside.ts"
import { gitFolderPartReal } from "../domain/git/git-folder.ts"
import { FileSystem } from "../services/FileSystem.ts"

const GENERATED_FOLDER = "generated"

export const sessionRoots = (file: string, workingFolders: string, session: string): Roots => {
  const working = path.join(workingFolders, session)
  return { runbook: path.dirname(file), working, generated: path.join(working, GENERATED_FOLDER) }
}

export interface RunRoots {
  readonly roots: Roots
  readonly repository: Option.Option<RepositoryRef>
}

export const resolvePaths = Effect.fnUntraced(function* (
  at: RunRoots,
  named: Readonly<Record<string, RootedPath>>,
  repository: string | undefined,
) {
  const fs = yield* FileSystem
  const { working } = at.roots
  yield* fs
    .mkdir(working, { recursive: true })
    .pipe(
      Effect.mapError(
        () => new TaskFailed({ message: `The working folder ${working} could not be made.` }),
      ),
    )
  const resolved: Record<string, string> = {}
  for (const [name, { root, path: written }] of Object.entries(named)) {
    const outside = (message: string) => new PathOutsideRoot({ root, path: written, message })
    const base =
      root === "repository"
        ? Option.map(at.repository, (ref) => ref.path)
        : Option.some(at.roots[root])
    if (Option.isNone(base))
      return yield* outside(`${saidPath(written)} is in a repository, and the block names none.`)
    const placed = folderIn(base.value, written)
    if (Result.isFailure(placed))
      return yield* outside(
        placed.failure._tag === "Outside"
          ? `${saidPath(written)} is outside the ${root} folder, ${base.value}.`
          : `${saidPath(written)} ${refusalClause(placed.failure)}: name another folder.`,
      )
    const absolute = path.join(base.value, ...placed.success)
    if (!(yield* fs.isContainedInReal(absolute, base.value)))
      return yield* outside(`${saidPath(written)} is outside the ${root} folder, ${base.value}.`)
    const linked = yield* gitFolderPartReal(fs, absolute, base.value).pipe(
      Effect.catchTag("FileReadError", () =>
        outside(
          `Runbooks could not follow the symbolic links in ${saidPath(written)}: name another folder.`,
        ),
      ),
    )
    if (linked !== undefined)
      return yield* outside(
        `${saidPath(written)} leads into ${linked} through a symbolic link, which git reads as a repository's own folder: name another folder.`,
      )
    if (name === repository) {
      if (root !== "working")
        return yield* outside(`A repository goes in the working folder, not the ${root} folder.`)
      if (placed.success.length === 0 || (yield* fs.isContainedInReal(base.value, absolute)))
        return yield* outside(
          `${saidPath(written)} is the working folder itself; a repository goes in a folder inside it.`,
        )
    }
    resolved[name] = absolute
  }
  return resolved
})
