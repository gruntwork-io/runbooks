/**
 * The folder git keeps a repository in, `.git`, as a path names it. A run
 * that writes there, or a clone that goes there, makes the folder above it
 * a repository whose config, hooks and filters git runs. Git refuses such a
 * part in a tree it checks out on any file system (`verify_path` in git's
 * read-cache.c, with `is_ntfs_dotgit` and `is_hfs_dotgit` in utf8.c and
 * path.c), and so does the engine in a path a run names.
 */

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
