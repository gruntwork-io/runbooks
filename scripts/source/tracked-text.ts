import { readFileSync, statSync } from "node:fs"
import path from "node:path"

/** git calls a file binary when a NUL is in its first 8000 bytes. */
const isBinary = (bytes: Buffer): boolean => bytes.subarray(0, 8000).includes(0)

function git(root: string, args: ReadonlyArray<string>, env?: Record<string, string>): string {
  const run = Bun.spawnSync(["git", ...args], { cwd: root, ...(env && { env }) })
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed in ${root}`)
  return run.stdout.toString()
}

export function trackedText(root: string, env?: Record<string, string>): Array<[string, string]> {
  return git(root, ["ls-files", "-z"], env)
    .split("\0")
    .filter((file) => file !== "" && statSync(path.join(root, file)).isFile())
    .flatMap((file): Array<[string, string]> => {
      const bytes = readFileSync(path.join(root, file))
      return isBinary(bytes) ? [] : [[file, bytes.toString("utf8")]]
    })
}

/** ls-files --eol gives `i/-text` for a binary file and a blank `i/` for a symlink or submodule. */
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
