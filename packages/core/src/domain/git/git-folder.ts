/**
 * The folder git keeps a repository in, `.git`, as a path names it. A run
 * that writes there, or a clone that goes there, makes the folder above it
 * a repository whose config, hooks and filters git runs. Git refuses such a
 * part in a tree it checks out on any file system (`verify_path` in git's
 * read-cache.c, with `is_ntfs_dotgit` and `is_hfs_dotgit` in utf8.c and
 * path.c), and so does the engine in a path a run names.
 */

import { Effect, Option } from "effect"
import type { FileSystemShape } from "../../services/FileSystem.ts"

/** Code points HFS+ leaves out of a name, as git's `is_hfs_dotgit` skips them. */
const HFS_IGNORED = /[‌-‏‪-‮⁪-⁯﻿]/g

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

/** `p` split at its last separator (either) into its folder and its last part, or undefined at a root. */
const splitLast = (p: string): readonly [string, string] | undefined => {
  const at = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"))
  if (at < 0 || at === p.length - 1) return undefined
  // A root keeps its separator: `/` and `C:\` are folders, `` and `C:` are not.
  const folder = at === 0 || p[at - 1] === ":" ? p.slice(0, at + 1) : p.slice(0, at)
  return [folder, p.slice(at + 1)]
}

/**
 * `p` with the links in it followed: the real path of the deepest part
 * that exists, then the parts past it as written, which a write would make
 * as folders.
 */
const realOf = (fs: FileSystemShape, p: string): Effect.Effect<string> =>
  Effect.gen(function* () {
    const missing: string[] = []
    for (let at = p; ;) {
      const real = yield* Effect.option(fs.realpath(at))
      if (Option.isSome(real)) return [real.value, ...missing.reverse()].join("/")
      const split = splitLast(at)
      if (split === undefined) return p
      missing.push(split[1])
      at = split[0]
    }
  })

/**
 * The part of `filePath` below `root` that git reads as `.git` once the
 * links in it are followed, as a write to it follows them, or undefined.
 * `gitFolderPart` reads a path only as written, so a link a cloned
 * repository holds (`repo/x -> .git`) would lead `repo/x/config` into the
 * repository's own folder: a file written there becomes config, or a hook
 * git runs at the next commit. The parts that don't exist yet count as
 * written, so a name of `.git` is found too. The root's own path doesn't
 * count: only what is below it. `filePath` is the path the write uses:
 * absolute, with no `.` or `..` left (`path.resolve`'s, or a walk's relative
 * path joined to its folder), so a `..` has one reading.
 */
export const gitFolderPartReal = (
  fs: FileSystemShape,
  filePath: string,
  root: string,
): Effect.Effect<string | undefined> =>
  Effect.gen(function* () {
    const real = yield* realOf(fs, filePath)
    const realRoot = yield* realOf(fs, root)
    return gitFolderPart(real.startsWith(realRoot) ? real.slice(realRoot.length) : real)
  })
