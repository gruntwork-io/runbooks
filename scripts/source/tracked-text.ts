/**
 * The repo's tracked text files, for the checks that read every one, and
 * a way for such a check to show it read the whole repo.
 */
import { readFileSync, statSync } from "node:fs"
import path from "node:path"

/** Whether `bytes` are a binary file's: a NUL in its first 8000 bytes, as git tells. */
const isBinary = (bytes: Buffer): boolean => bytes.subarray(0, 8000).includes(0)

/** `git <args>`'s output in `root`, or a throw when git fails, as outside a repository. */
function git(root: string, args: ReadonlyArray<string>, env?: Record<string, string>): string {
  const run = Bun.spawnSync(["git", ...args], { cwd: root, ...(env && { env }) })
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed in ${root}`)
  return run.stdout.toString()
}

/** Each text file git tracks in `root`, by its path there, with its text. A binary file is left out. */
export function trackedText(root: string, env?: Record<string, string>): Array<[string, string]> {
  return git(root, ["ls-files", "-z"], env)
    .split("\0")
    .filter((file) => file !== "" && statSync(path.join(root, file)).isFile())
    .flatMap((file): Array<[string, string]> => {
      const bytes = readFileSync(path.join(root, file))
      return isBinary(bytes) ? [] : [[file, bytes.toString("utf8")]]
    })
}

/**
 * Each tracked file git calls text that isn't in `files`: what a check
 * that read `files` left out, by its path from the repository's top. Git
 * tells text from binary here itself (`git ls-files --eol`), not by
 * `trackedText`'s rule, and lists the whole repository from wherever
 * `root` is in it, so a check that skips a folder, a subfolder, a kind of
 * file or a single file, or reads from a folder down, shows here. A
 * submodule or a symbolic link has no text of its own for git (`i/` is
 * blank), so it is left out; a name may hold a tab.
 */
export function unreadText(
  root: string,
  files: ReadonlyArray<readonly [string, string]>,
  env?: Record<string, string>,
): string[] {
  const read = new Set(files.map(([file]) => file))
  return git(root, ["ls-files", "--eol", "--full-name", "-z", "--", ":/"], env)
    .split("\0")
    .flatMap((entry) => {
      const tab = entry.indexOf("\t")
      const info = entry.slice(0, tab)
      const file = entry.slice(tab + 1)
      const text = !/^i\/(-text)?\s/.test(info)
      return tab !== -1 && text && !read.has(file) ? [file] : []
    })
    .sort()
}
