import path from "path"
import { promises as fs } from "node:fs"
import { isContainedIn } from "@runbooks/core/path-validation"

const SYMLINK_RESOLVE_LIMIT = 64

const WIN32_PATHS = path.sep === "\\"

// Only win32 treats \ as a separator; on POSIX it is a legal character in a name.
const SEGMENT_SEPARATOR = WIN32_PATHS ? /[\\/]+/ : /\/+/

function splitSegments(p: string): string[] {
  return p.slice(path.parse(p).root.length).split(SEGMENT_SEPARATOR)
}

/** The kernel reads <symlink>/.. as the target's parent: nothing is collapsed lexically first. */
export async function canonicalizePath(inputPath: string): Promise<string> {
  const abs = path.isAbsolute(inputPath) ? inputPath : `${process.cwd()}${path.sep}${inputPath}`
  const pending = splitSegments(abs).reverse()
  let resolved = path.parse(abs).root
  const tail: string[] = []
  let links = 0
  while (pending.length > 0) {
    const segment = pending.pop()!
    if (segment === "" || segment === ".") continue
    if (segment === "..") {
      if (tail.length > 0) tail.pop()
      else resolved = path.dirname(resolved)
      continue
    }
    if (tail.length > 0) {
      tail.push(segment)
      continue
    }
    const next = path.join(resolved, segment)
    // Only a missing part is tail: next may pass PATH_MAX where the caller's spelling resolves.
    const stat = await fs.lstat(next).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT" || err.code === "ENOTDIR") return null
      throw err
    })
    if (!stat) {
      tail.push(segment)
      continue
    }
    if (stat.isSymbolicLink()) {
      if (++links > SYMLINK_RESOLVE_LIMIT) {
        throw new Error(`path canonicalization exceeded symlink limit: ${inputPath}`)
      }
      const raw = await fs.readlink(next)
      // Windows reads .. in a link target lexically (NT paths have none); POSIX dereferences first.
      const target = WIN32_PATHS ? path.normalize(raw) : raw
      const targetRoot = path.parse(target).root
      if (targetRoot) resolved = path.resolve(resolved, targetRoot)
      pending.push(...splitSegments(target).reverse())
      continue
    }
    resolved = next
  }
  const real = await fs.realpath(resolved)
  return tail.length === 0 ? real : path.join(real, ...tail)
}

/** Workaround: Bun 1.4.3's realpath reads \ in a name as a separator, unlike its lstat (https://github.com/oven-sh/bun/issues/33403). */
async function osRealpath(filePath: string): Promise<string | null> {
  try {
    return await fs.realpath(filePath)
  } catch (err) {
    const there = await fs.stat(filePath).then(
      () => true,
      () => false,
    )
    if (there) throw new Error(`${filePath} is there but has no real path`, { cause: err })
    return null
  }
}

export async function isContainedInReal(filePath: string, container: string): Promise<boolean> {
  try {
    const lexical = path.resolve(filePath)
    const [resolvedContainer, ...candidates] = await Promise.all([
      canonicalizePath(container),
      canonicalizePath(filePath),
      lexical === filePath ? null : canonicalizePath(lexical),
      osRealpath(filePath),
    ])
    return candidates.every((p) => p === null || isContainedIn(p, resolvedContainer))
  } catch {
    return false
  }
}
