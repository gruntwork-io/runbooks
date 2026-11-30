/**
 * The folder git keeps a repository in, `.git`, as a path names it. A run
 * that writes there, or a clone that goes there, makes the folder above it
 * a repository whose config, hooks and filters git runs. Git refuses such a
 * part in a tree it checks out on any file system (`verify_path` in git's
 * read-cache.c, with `is_ntfs_dotgit` and `is_hfs_dotgit` in utf8.c and
 * path.c), and so does the engine in a path a run names.
 */

import { Effect } from "effect"
import type { FileReadError } from "../../errors/index.ts"
import type { FileSystemShape } from "../../services/FileSystem.ts"

/** Code points HFS+ leaves out of a name, as git's `is_hfs_dotgit` skips them. */
const HFS_IGNORED = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g

/**
 * Whether git reads `part`, one part of a path, as `.git` on some file
 * system: in any case (macOS and Windows ignore it), with trailing dots or
 * spaces or an NTFS stream after `:` (Windows), as Windows' short name
 * `git~1`, or with code points HFS+ ignores.
 */
const isGitFolder = (part: string): boolean =>
  /^(?:\.git|git~1)[. ]*(?::.*)?$/.test(part.replace(HFS_IGNORED, "").toLowerCase())

/** The part of `written`, a path with either separator, that git reads as `.git`, or undefined. */
export const gitFolderPart = (written: string): string | undefined =>
  written.split(/[/\\]/).find(isGitFolder)

/**
 * The part of `filePath` below `root` that git reads as `.git` once the
 * links in it are followed, as a write to it follows them, or undefined.
 * `gitFolderPart` reads a path only as written, so a link a cloned
 * repository holds (`repo/x -> .git`) would lead `repo/x/config` into the
 * repository's own folder: a file written there becomes config, or a hook
 * git runs at the next commit. The parts that don't exist yet count as
 * written, so a name of `.git` is found too, and a link whose target
 * doesn't exist yet leads to it, as a write makes it there (`x ->
 * .git/hooks/pre-commit`). The links are followed as the kernel follows
 * them (`FileSystem.canonicalPath`, the walk isContainedInReal compares).
 * The root's own path doesn't count: only what is below it. `filePath` is
 * the path the write uses: absolute, with no `.` or `..` left
 * (`path.resolve`'s, or a walk's relative path joined to its folder), so a
 * `..` has one reading. Fails where a path's links can't be followed (a
 * cycle): the write must not go ahead.
 */
export const gitFolderPartReal = (
  fs: FileSystemShape,
  filePath: string,
  root: string,
): Effect.Effect<string | undefined, FileReadError> =>
  Effect.gen(function* () {
    const real = yield* fs.canonicalPath(filePath)
    const realRoot = yield* fs.canonicalPath(root)
    return gitFolderPart(real.startsWith(realRoot) ? real.slice(realRoot.length) : real)
  })
