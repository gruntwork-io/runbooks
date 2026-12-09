/**
 * The folders a session's runs use, which the engine sets and no client
 * names, and the guard on each path a task names inside one. They are those
 * of today's app: the runbook's folder; the session's own folder, where a run
 * starts and a clone goes; `generated` in it. `cd` does not carry from one
 * block to the next, so the working folder never moves.
 */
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

/** The folder generated files go to, in the working folder. */
const GENERATED_FOLDER = "generated"

/** The roots of the session `session` for the runbook at `file`: its working folder is its own, in `workingFolders`. */
export const sessionRoots = (file: string, workingFolders: string, session: string): Roots => {
  const working = path.join(workingFolders, session)
  return { runbook: path.dirname(file), working, generated: path.join(working, GENERATED_FOLDER) }
}

/** What one run's paths resolve against: the session's roots, and the repository the task names. */
export interface RunRoots {
  readonly roots: Roots
  readonly repository: Option.Option<RepositoryRef>
}

/**
 * Makes the working folder, then resolves each path a task names inside its
 * root, by the text's own rule (`folderIn`, which a clone's preview draws
 * from too) and then the links on its way. A path that leaves its root, as
 * written or through a symbolic link, fails the run, and so does one that
 * no file name can be (a NUL character, a name past what a file system
 * takes) and one that names a folder git reads as a repository's own
 * (`gitFolderPart`), as written or once its links are followed
 * (`gitFolderPartReal`: a cloned repository can hold a link into its own
 * `.git`): a run that wrote there, or a clone that went there, would make
 * the folder above it a repository whose config git runs. So does the path
 * the task makes its repository in, unless it is a folder inside the
 * working folder: the task may delete what is there.
 */
export const resolvePaths = Effect.fnUntraced(function* (
  at: RunRoots,
  named: Readonly<Record<string, RootedPath>>,
  /** Which of `named` the task makes its repository in, if it makes one. */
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
    // The text of the path, by the rule a clone's preview draws from too.
    const placed = folderIn(base.value, written)
    if (Result.isFailure(placed))
      return yield* outside(
        placed.failure._tag === "Outside"
          ? `${saidPath(written)} is outside the ${root} folder, ${base.value}.`
          : `${saidPath(written)} ${refusalClause(placed.failure)}: name another folder.`,
      )
    const absolute = path.join(base.value, ...placed.success)
    // The links on its way, followed: the text can't tell where they lead.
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
      // The working folder itself, by its text, or through a link: inside each other both ways.
      if (placed.success.length === 0 || (yield* fs.isContainedInReal(base.value, absolute)))
        return yield* outside(
          `${saidPath(written)} is the working folder itself; a repository goes in a folder inside it.`,
        )
    }
    resolved[name] = absolute
  }
  return resolved
})
