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
 * Each folder at the top of the repository `root` is in, and each file at
 * its root, that holds a tracked file git calls text but no file in
 * `files`: what a check that read `files` left out, by its path from the
 * repository's top. Git tells text from binary here itself
 * (`git ls-files --eol`), not by `trackedText`'s rule, and lists the whole
 * repository from wherever `root` is in it, so a check that skips a
 * folder or the root's files, or reads from a folder down, shows here.
 */
export function unreadTopLevel(
  root: string,
  files: ReadonlyArray<readonly [string, string]>,
  env?: Record<string, string>,
): string[] {
  const topOf = (file: string) => file.split("/")[0] ?? file
  const read = new Set(files.map(([file]) => topOf(file)))
  const text = git(root, ["ls-files", "--eol", "--full-name", "-z", "--", ":/"], env)
    .split("\0")
    .flatMap((entry) => {
      const [info = "", file = ""] = entry.split("\t")
      return file !== "" && !info.startsWith("i/-text") ? [topOf(file)] : []
    })
  return [...new Set(text)].filter((top) => !read.has(top)).sort()
}
