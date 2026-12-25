import { Effect, Layer, Option, Queue, Stream } from "effect"
import { FileSystem } from "../services/FileSystem.ts"
import type {
  FileChangeEvent,
  FileSystemShape,
  WalkEntry,
  WatchEvent,
} from "../services/FileSystem.ts"
import {
  FileNotFoundError,
  FileReadError,
  FileWatchError,
  FileWriteError,
} from "../errors/index.ts"
import { isContainedIn } from "../path-validation.ts"

type Content = string | Uint8Array

export const makeTestFileSystem = (files: Record<string, string> = {}) =>
  Layer.succeed(FileSystem, testFileSystem(files))

export const TEST_GIT_PATH = "/usr/bin"

export const withTestGit = (
  files: FileSystemShape,
  gits: ReadonlyArray<string> = [`${TEST_GIT_PATH}/git`],
): FileSystemShape => ({
  ...files,
  stat: (at) =>
    gits.includes(at)
      ? Effect.succeed({
          size: 0,
          isFile: true,
          isDirectory: false,
          mtime: new Date(0),
          mode: Option.some(0o755),
          identity: Option.some(at),
        })
      : files.stat(at),
})

/** The most links followed in a row, as the OS's own limit (40 on Linux). */
const MAX_LINKS_FOLLOWED = 40

/**
 * An in-memory filesystem holding `files`, `folders` as folders, and `links`,
 * each a symbolic link to the path it maps to. A link is followed only as the
 * last part of a path, not as a folder in one, and is neither a file nor a
 * folder in a listing. Each of `specials` is neither a file, a folder nor a
 * link, as a FIFO is: a read of one never ends, and a bounded read refuses it,
 * as it refuses a link.
 *
 * Each method reads its files, folders and modes when its Effect or Stream
 * runs, not when it is made, as the Node layer's do: one made once and run
 * again sees each write between. (Its links are fixed as it is made.)
 */
export const testFileSystem = (
  files: Record<string, Content> = {},
  folders: ReadonlyArray<string> = [],
  links: Readonly<Record<string, string>> = {},
  specials: ReadonlyArray<string> = [],
): FileSystemShape => {
  const dirs = new Set<string>(folders)
  const special = new Set<string>(specials)
  const modes = new Map<string, number>()
  const heldBy = new Map<string, Set<string>>()
  const hold = (file: string) => {
    for (let slash = file.indexOf("/"); slash !== -1; slash = file.indexOf("/", slash + 1)) {
      const folder = file.slice(0, slash)
      const held = heldBy.get(folder)
      if (held === undefined) heldBy.set(folder, new Set([file]))
      else held.add(file)
    }
  }
  const holdsAFile = (folder: string) => {
    const held = heldBy.get(folder)
    if (held === undefined) return false
    for (const file of held) {
      if (file in files) return true
      held.delete(file)
    }
    return false
  }
  for (const file of Object.keys(files)) hold(file)
  const modeOf = (path: string, fallback: number) => Option.some(modes.get(path) ?? fallback)
  const unreadable = (path: string) => ((modes.get(path) ?? 0o400) & 0o400) === 0

  const target = (path: string): string | undefined => {
    let at = path
    for (let followed = 0; ; followed++) {
      const next = links[at]
      if (next === undefined) return at
      if (followed === MAX_LINKS_FOLLOWED) return undefined
      at = next
    }
  }
  const tooManyLinks = (path: string) =>
    Effect.fail(new FileReadError({ path, cause: "too many symbolic links" }))

  const read = (path: string): Effect.Effect<Content, FileNotFoundError | FileReadError> =>
    Effect.suspend((): Effect.Effect<Content, FileNotFoundError | FileReadError> => {
      const at = target(path)
      if (at === undefined) return tooManyLinks(path)
      if (special.has(at)) return Effect.never
      const content = files[at]
      if (content === undefined) return Effect.fail(new FileNotFoundError({ path }))
      if (unreadable(at))
        return Effect.fail(new FileReadError({ path, cause: "permission denied" }))
      return Effect.succeed(content)
    })

  const holds = (path: string): boolean => {
    const at = target(path)
    return at !== undefined && (at in files || dirs.has(at) || special.has(at) || holdsAFile(at))
  }

  const watches = new Set<{
    readonly paths: ReadonlyArray<string>
    readonly depth: number | undefined
    readonly skipNames: ReadonlySet<string>
    readonly report: (event: FileChangeEvent) => void
  }>()
  const report = (type: FileChangeEvent["type"], path: string) => {
    for (const watch of watches) {
      const seen = watch.paths.some((watched) => {
        if (path === watched) return true
        if (!path.startsWith(`${watched}/`)) return false
        const parts = path.slice(watched.length + 1).split("/")
        if (parts.some((part) => watch.skipNames.has(part))) return false
        return watch.depth === undefined || parts.length - 1 <= watch.depth
      })
      if (seen) watch.report({ type, path })
    }
  }

  const listing = (path: string): Effect.Effect<string[], FileReadError> =>
    Effect.suspend(() =>
      unreadable(path)
        ? Effect.fail(new FileReadError({ path, cause: "permission denied" }))
        : Effect.succeed(
            childNames([...Object.keys(files), ...Object.keys(links), ...dirs, ...special], path),
          ),
    )

  return {
    readFile: (path) => read(path).pipe(Effect.map(textOf)),

    readFileUpTo: (path, maxBytes) =>
      read(path).pipe(
        Effect.map((content) => {
          const bytes = bytesOf(content)
          return {
            text: bytes.subarray(0, maxBytes).toString("utf8"),
            truncated: bytes.length > maxBytes,
          }
        }),
      ),

    readFileBuffer: (path: string, bounded?: { readonly upTo: number }) =>
      Effect.suspend(() => {
        if (bounded === undefined) return read(path).pipe(Effect.map(bytesOf))
        const at = target(path)
        if (path in links || (at !== undefined && special.has(at)))
          return Effect.fail(new FileReadError({ path, cause: "not a regular file" }))
        return read(path).pipe(Effect.map((content) => bytesOf(content).subarray(0, bounded.upTo)))
      }),

    readFileRange: (path, start, end) =>
      end < start
        ? Stream.die(new RangeError(`a range from ${start} ends before it, at ${end}`))
        : Stream.fromEffect(read(path)).pipe(
            Stream.map((content) => bytesOf(content).subarray(start, end + 1)),
          ),

    exists: (path) => Effect.sync(() => holds(path)),

    writeFile: (path, content, options) =>
      Effect.sync(() => {
        const type = path in files ? "change" : "add"
        if (!(path in files) && options?.mode !== undefined) modes.set(path, options.mode)
        files[path] = typeof content === "string" ? content : Uint8Array.from(content)
        hold(path)
        report(type, path)
      }),

    appendFile: (path, content) =>
      Effect.sync(() => {
        const type = path in files ? "change" : "add"
        files[path] = textOf(files[path] ?? "") + content
        hold(path)
        report(type, path)
      }),

    readdir: listing,

    readdirWithTypes: (path) =>
      listing(path).pipe(
        Effect.map((names) =>
          names.map((name) => {
            const fullPath = path + "/" + name
            const isFile = fullPath in files
            const isLink = fullPath in links
            return { name, isFile, isDirectory: !isFile && !isLink && !special.has(fullPath) }
          }),
        ),
      ),

    stat: (path) =>
      Effect.suspend((): ReturnType<FileSystemShape["stat"]> => {
        const at = target(path)
        if (at === undefined) return tooManyLinks(path)
        const content = files[at]
        return content !== undefined
          ? Effect.succeed({
              size: bytesOf(content).length,
              isFile: true,
              isDirectory: false,
              mtime: new Date(),
              mode: modeOf(at, 0o644),
              identity: Option.some(at),
            })
          : special.has(at)
            ? Effect.succeed({
                size: 0,
                isFile: false,
                isDirectory: false,
                mtime: new Date(),
                mode: modeOf(at, 0o644),
                identity: Option.some(at),
              })
            : dirs.has(at)
              ? Effect.succeed({
                  size: 0,
                  isFile: false,
                  isDirectory: true,
                  mtime: new Date(),
                  mode: modeOf(at, 0o755),
                  identity: Option.some(at),
                })
              : Effect.fail(new FileNotFoundError({ path }))
      }),

    isSymbolicLink: (path) =>
      Effect.suspend(() =>
        path in links
          ? Effect.succeed(true)
          : path in files || dirs.has(path) || special.has(path)
            ? Effect.succeed(false)
            : Effect.fail(new FileNotFoundError({ path })),
      ),

    mkdir: (path, options) =>
      Effect.suspend(() => {
        if (options?.recursive !== true && (path in files || path in links || dirs.has(path)))
          return Effect.fail(
            new FileWriteError({
              path,
              cause: Object.assign(new Error(`EEXIST: file already exists, mkdir '${path}'`), {
                code: "EEXIST",
              }),
            }),
          )
        if (!dirs.has(path) && options?.mode !== undefined) modes.set(path, options.mode)
        dirs.add(path)
        if (options?.recursive === true)
          for (
            let at = path.slice(0, path.lastIndexOf("/"));
            at !== "";
            at = at.slice(0, at.lastIndexOf("/"))
          )
            dirs.add(at)
        return Effect.void
      }),

    rm: (path, _options?) =>
      Effect.sync(() => {
        const below = (key: string) => key === path || key.startsWith(path + "/")
        const removed = Object.keys(files).filter(below)
        for (const dir of Array.from(dirs).filter(below)) {
          dirs.delete(dir)
          modes.delete(dir)
        }
        for (const key of removed) delete files[key]
        for (const key of removed) report("unlink", key)
      }),

    rename: (from, to) =>
      Effect.suspend((): ReturnType<FileSystemShape["rename"]> => {
        const below = (key: string, root: string) => key === root || key.startsWith(root + "/")
        if (from in links)
          return Effect.fail(
            new FileWriteError({ path: to, cause: "this file system's links stay" }),
          )
        if (![...Object.keys(files), ...Array.from(dirs)].some((key) => below(key, from)))
          return Effect.fail(new FileNotFoundError({ path: from }))
        const full = [...Object.keys(files), ...Array.from(dirs), ...Object.keys(links)].some(
          (key) => key !== to && below(key, to),
        )
        if (full)
          return Effect.fail(
            new FileWriteError({
              path: to,
              cause: Object.assign(new Error(`ENOTEMPTY: directory not empty, rename '${from}'`), {
                code: "ENOTEMPTY",
              }),
            }),
          )
        const moved = (key: string) => `${to}${key.slice(from.length)}`
        return Effect.sync(() => {
          for (const key of Object.keys(files).filter((file) => below(file, from))) {
            files[moved(key)] = files[key] as Content
            hold(moved(key))
            delete files[key]
            report("unlink", key)
            report("add", moved(key))
          }
          for (const dir of Array.from(dirs).filter((folder) => below(folder, from))) {
            dirs.delete(dir)
            dirs.add(moved(dir))
          }
        })
      }),

    copyFile: (src, dest) =>
      Effect.suspend(() => {
        const at = target(src)
        const content = at === undefined ? undefined : files[at]
        return content !== undefined
          ? Effect.sync(() => {
              const type = dest in files ? "change" : "add"
              files[dest] = content
              hold(dest)
              report(type, dest)
            })
          : Effect.fail(new FileWriteError({ path: dest, cause: `source ${src} not found` }))
      }),

    mkdtemp: (prefix) =>
      Effect.sync(() => {
        const tmpPath = `${prefix}${Math.random().toString(36).slice(2, 8)}`
        dirs.add(tmpPath)
        return tmpPath
      }),

    realpath: (path) =>
      Effect.suspend((): ReturnType<FileSystemShape["realpath"]> => {
        const at = target(path)
        if (at === undefined) return tooManyLinks(path)
        return at in files || dirs.has(at) || special.has(at)
          ? Effect.succeed(at)
          : Effect.fail(new FileNotFoundError({ path }))
      }),

    // Unlike the other methods, it follows a link at every part, as the kernel does.
    canonicalPath: (path) => {
      const rest = path.split("/")
      const at: string[] = []
      let followed = 0
      while (rest.length > 0) {
        const part = rest.shift()!
        if (part === "" || part === ".") continue
        if (part === "..") {
          at.pop()
          continue
        }
        const link = links[`/${[...at, part].join("/")}`]
        if (link === undefined) {
          at.push(part)
          continue
        }
        if (++followed > MAX_LINKS_FOLLOWED)
          return Effect.fail(new FileReadError({ path, cause: "too many symbolic links" }))
        if (link.startsWith("/")) at.length = 0
        rest.unshift(...link.split("/"))
      }
      return Effect.succeed(`/${at.join("/")}`)
    },

    isContainedInReal: (filePath, container) => Effect.succeed(isContainedIn(filePath, container)),

    walk: (dir) =>
      Stream.suspend(() => {
        if (!holds(dir))
          return Stream.fail(new FileReadError({ path: dir, cause: "no such folder" }))
        const under = (f: string) => f.startsWith(dir + "/") || f === dir
        const relative = (f: string) => (f.startsWith(dir + "/") ? f.slice(dir.length + 1) : f)
        const entries: WalkEntry[] = [
          ...Object.entries(files)
            .filter(([f]) => under(f))
            .map(([f, content]) => ({
              path: f,
              relativePath: relative(f),
              isFile: true,
              isDirectory: false,
              size: bytesOf(content).length,
            })),
          ...Object.keys(links)
            .filter(under)
            .map((f) => ({
              path: f,
              relativePath: relative(f),
              isFile: false,
              isDirectory: false,
              size: 0,
            })),
        ]
        return Stream.fromIterable(entries)
      }),

    folderUse: (dir) =>
      Effect.sync(() => {
        const top = target(dir.replace(/(?<=.)\/+$/, ""))
        const inside = (at: string) => top !== undefined && at.startsWith(`${top}/`)
        const entries = new Set<string>()
        const add = (at: string) => {
          for (let up = at; inside(up) && !entries.has(up); up = up.slice(0, up.lastIndexOf("/")))
            entries.add(up)
        }
        let bytes = 0
        for (const [at, content] of Object.entries(files))
          if (inside(at)) {
            add(at)
            bytes += bytesOf(content).length
          }
        for (const [at, to] of Object.entries(links))
          if (inside(at)) {
            add(at)
            bytes += Buffer.byteLength(to)
          }
        for (const at of dirs) if (inside(at)) add(at)
        return { bytes, entries: entries.size, tooLong: Option.none() }
      }),

    watch: (paths, options) =>
      Stream.callback<WatchEvent, FileWatchError>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const watch = {
              paths: [...paths],
              depth: options?.depth,
              skipNames: new Set(options?.skipNames ?? []),
              report: (event: FileChangeEvent) => {
                Queue.offerUnsafe(queue, event)
              },
            }
            watches.add(watch)
            Queue.offerUnsafe(queue, { type: "ready" })
            return watch
          }),
          (watch) => Effect.sync(() => watches.delete(watch)),
        ),
      ),
  }
}

function bytesOf(content: Content): Buffer {
  return typeof content === "string" ? Buffer.from(content) : Buffer.from(content)
}

function textOf(content: Content): string {
  return typeof content === "string" ? content : Buffer.from(content).toString("utf8")
}

function childNames(paths: ReadonlyArray<string>, path: string): string[] {
  const names = paths
    .filter((f) => f.startsWith(path + "/"))
    .map((f) => f.slice(path.length + 1).split("/")[0]!)
  return [...new Set(names)]
}
