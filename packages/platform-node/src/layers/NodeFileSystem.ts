import { constants as fsConstants, createReadStream } from "node:fs"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import * as os from "node:os"
import { Cause, Effect, Layer, Option, Predicate, Queue, Stream } from "effect"
import { watch as chokidarWatch } from "chokidar"
import { neverRejects } from "@runbooks/core/errors/bug"
import { errorMessage } from "@runbooks/core/errors/message"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import type {
  CreateOptions,
  FileHead,
  FileSystemShape,
  FolderMeasure,
  FolderUse,
  WalkEntry,
  FileChangeEvent,
  WatchEvent,
  WatchOptions,
} from "@runbooks/core/services/FileSystem"
import {
  FileNotFoundError,
  FileReadError,
  FileWriteError,
  FileWatchError,
  FileWatchLimitError,
} from "@runbooks/core/errors"
import { canonicalizePath, isContainedInReal } from "../path-validation.ts"

export const WALK_BUFFER = 256

function mapReadError(err: unknown, filePath: string): FileNotFoundError | FileReadError {
  const code = Predicate.hasProperty(err, "code") ? err.code : undefined
  if (code === "ENOENT" || code === "ENOTDIR") {
    return new FileNotFoundError({ path: filePath })
  }
  return new FileReadError({ path: filePath, cause: err })
}

/** On macOS, opening or closing one fs.watch can lose an event of another. */
const liveWatches = new Set<() => void>()

const tellOtherWatches = (own: () => void) => {
  if (process.platform !== "darwin") return
  for (const tell of liveWatches) if (tell !== own) tell()
}

/** Linux fails a watch past fs.inotify.max_user_watches with ENOSPC. */
export const watchErrorOf = (err: unknown): FileWatchError | FileWatchLimitError =>
  Predicate.hasProperty(err, "code") && err.code === "ENOSPC"
    ? new FileWatchLimitError({ cause: err })
    : new FileWatchError({ cause: err })

const placeIn = (root: string, at: string): string | undefined => {
  const relative = path.relative(root, at)
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
    ? undefined
    : relative
}

/** True for a path with a skipped name below every watched root it is in. */
const skippedBy =
  (roots: ReadonlyArray<string>, names: ReadonlySet<string>) =>
  (at: string): boolean => {
    const within = roots
      .map((root) => placeIn(root, at))
      .filter((relative) => relative !== undefined)
    return (
      within.length > 0 &&
      within.every((relative) => relative.split(path.sep).some((name) => names.has(name)))
    )
  }

/** Each event of a watch on the roots' real paths, at the path under the root as the caller named it. */
const asNamed =
  (named: ReadonlyArray<string>, real: ReadonlyArray<string>) =>
  (at: string): string => {
    for (const [index, root] of real.entries()) {
      const relative = placeIn(root, at)
      if (relative !== undefined) return path.join(named[index]!, relative)
    }
    return at
  }

/** Opened with O_NONBLOCK: a named pipe's open would otherwise wait for a writer. */
export async function readUpTo(filePath: string, maxBytes: number): Promise<FileHead> {
  const handle = await fs.open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0))
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`${filePath} is not a regular file`)
    const buffer = Buffer.alloc(maxBytes + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    return {
      text: buffer.subarray(0, Math.min(length, maxBytes)).toString("utf8"),
      truncated: length > maxBytes,
    }
  } finally {
    await handle.close()
  }
}

/** Opened without following a link at the last component and without waiting on a pipe. */
async function readRegularUpTo(filePath: string, upTo: number): Promise<Buffer> {
  const handle = await fs.open(
    filePath,
    fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0),
  )
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`${filePath} is not a regular file`)
    const buffer = Buffer.allocUnsafe(upTo)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    return Buffer.from(buffer.subarray(0, length))
  } finally {
    await handle.close()
  }
}

const GONE: ReadonlySet<unknown> = new Set(["ENOENT", "ENOTDIR"])

/** A folder that can't be changed or listed is left as it is, for the delete to say. */
async function openToOwner(dir: string): Promise<void> {
  const stat = await fs.lstat(dir).catch(() => undefined)
  if (stat?.isDirectory() !== true) return
  await fs.chmod(dir, (stat.mode & 0o7777) | 0o700).catch(() => {})
  for (const name of await fs.readdir(dir).catch(() => [])) await openToOwner(path.join(dir, name))
}

export interface WalkReader {
  readonly readdir: (
    dir: string,
    options: { readonly withFileTypes: true },
  ) => Promise<ReadonlyArray<{ readonly name: string; isFile(): boolean; isDirectory(): boolean }>>
  readonly lstat: (at: string) => Promise<{ readonly size: number }>
}

export const walkFolder = (
  dir: string,
  reader: WalkReader = fs,
): Stream.Stream<WalkEntry, FileReadError> =>
  Stream.callback<WalkEntry, FileReadError>(
    (queue) => {
      const read = <A>(evaluate: () => Promise<A>) =>
        Effect.tryPromise({
          try: evaluate,
          catch: (cause) => new FileReadError({ path: dir, cause }),
        })
      const readIfThere = <A>(evaluate: () => Promise<A>) =>
        read(evaluate).pipe(
          Effect.map(Option.some),
          Effect.catchIf(
            ({ cause }) => Predicate.hasProperty(cause, "code") && GONE.has(cause.code),
            () => Effect.succeedNone,
          ),
        )
      const walkDir = (
        currentDir: string,
        entries: Awaited<ReturnType<WalkReader["readdir"]>>,
      ): Effect.Effect<void, FileReadError> =>
        Effect.gen(function* () {
          for (const entry of entries) {
            const fullPath = path.join(currentDir, entry.name)
            // lstat, not stat: stat follows a link, and a looping one (ELOOP) would fail the walk.
            const stat = yield* readIfThere(() => reader.lstat(fullPath))
            if (Option.isNone(stat)) continue
            yield* Queue.offer(queue, {
              path: fullPath,
              relativePath: path.relative(dir, fullPath),
              isFile: entry.isFile(),
              isDirectory: entry.isDirectory(),
              size: stat.value.size,
            })
            if (!entry.isDirectory()) continue
            const inside = yield* readIfThere(() =>
              reader.readdir(fullPath, { withFileTypes: true }),
            )
            if (Option.isSome(inside)) yield* walkDir(fullPath, inside.value)
          }
        })
      return read(() => reader.readdir(dir, { withFileTypes: true })).pipe(
        Effect.flatMap((entries) => walkDir(dir, entries)),
        Effect.andThen(Queue.end(queue)),
      )
    },
    { bufferSize: WALK_BUFFER, strategy: "suspend" },
  )

export const MEASURE_POOL = 8

export interface FolderReader {
  readonly opendir: (
    dir: string,
  ) => Promise<AsyncIterable<{ readonly name: string; isDirectory(): boolean }>>
  readonly lstat: (at: string) => Promise<{ readonly size: number }>
}

/** node:fs has no openat: a path past PATH_MAX (1,024 bytes macOS, 4,096 Linux) can't be read. */
export async function folderUse(
  dir: string,
  bounds: FolderUse,
  reader: FolderReader = fs,
  signal?: AbortSignal,
): Promise<FolderMeasure> {
  const folders = [dir]
  let bytes = 0
  let entries = 0
  let tooLong: string | undefined
  let reading = 0
  const waiting: Array<() => void> = []
  const wake = () => {
    for (const resume of waiting.splice(0)) resume()
  }
  const done = () =>
    bytes > bounds.bytes ||
    entries > bounds.entries ||
    tooLong !== undefined ||
    signal?.aborted === true
  const noteTooLong = (at: string, error: unknown) => {
    if (Predicate.hasProperty(error, "code") && error.code === "ENAMETOOLONG") tooLong ??= at
  }

  const weigh = async (files: ReadonlyArray<string>) => {
    const sizes = await Promise.all(
      files.map((at) =>
        reader.lstat(at).then(
          (stat) => stat.size,
          (error: unknown) => {
            noteTooLong(at, error)
            return 0
          },
        ),
      ),
    )
    // `bytes += await` would read bytes before the wait, losing what other folders added meanwhile.
    for (const size of sizes) bytes += size
  }
  const read = async (folder: string) => {
    const listing = await reader.opendir(folder).catch((error: unknown) => {
      noteTooLong(folder, error)
      return undefined
    })
    if (listing === undefined) return
    let files: string[] = []
    try {
      for await (const entry of listing) {
        entries++
        if (done()) return
        const at = path.join(folder, entry.name)
        if (entry.isDirectory()) {
          folders.push(at)
          wake()
        } else {
          files.push(at)
          if (files.length === MEASURE_POOL) {
            await weigh(files)
            files = []
          }
        }
      }
    } catch {
      // A folder that went while it was read: what was read of it counts.
    }
    await weigh(files)
  }
  const worker = async () => {
    while (!done()) {
      const next = folders.pop()
      if (next !== undefined) {
        reading++
        try {
          await read(next)
        } finally {
          reading--
          wake()
        }
      } else if (reading === 0) {
        break
      } else {
        await new Promise<void>((resume) => {
          waiting.push(resume)
        })
      }
    }
    wake()
  }
  await Promise.all(Array.from({ length: MEASURE_POOL }, worker))
  return { bytes, entries, tooLong: Option.fromUndefinedOr(tooLong) }
}

const impl: FileSystemShape = {
  readFile: (filePath: string) =>
    Effect.tryPromise({
      try: () => fs.readFile(filePath, "utf-8"),
      catch: (err) => mapReadError(err, filePath),
    }),

  readFileUpTo: (filePath: string, maxBytes: number) =>
    Effect.tryPromise({
      try: () => readUpTo(filePath, maxBytes),
      catch: (err) => mapReadError(err, filePath),
    }),

  readFileBuffer: (filePath: string, bounded?: { readonly upTo: number }) =>
    Effect.tryPromise({
      try: () =>
        bounded === undefined ? fs.readFile(filePath) : readRegularUpTo(filePath, bounded.upTo),
      catch: (err) => mapReadError(err, filePath),
    }) as Effect.Effect<Buffer, FileNotFoundError | FileReadError>,

  readFileRange: (filePath: string, start: number, end: number) =>
    Stream.suspend(() =>
      Stream.fromAsyncIterable<Uint8Array, FileNotFoundError | FileReadError>(
        createReadStream(filePath, { start, end }),
        (err) => mapReadError(err, filePath),
      ),
    ),

  readdir: (dirPath: string) =>
    Effect.tryPromise({
      try: () => fs.readdir(dirPath),
      catch: (err) => new FileReadError({ path: dirPath, cause: err }),
    }),

  readdirWithTypes: (dirPath: string) =>
    Effect.tryPromise({
      try: async () => {
        const entries = await fs.readdir(dirPath, { withFileTypes: true })
        return entries.map((e) => ({
          name: e.name,
          isFile: e.isFile(),
          isDirectory: e.isDirectory(),
        }))
      },
      catch: (err) => new FileReadError({ path: dirPath, cause: err }),
    }),

  stat: (filePath: string) =>
    Effect.tryPromise({
      try: async () => {
        // As bigints: an index node number may pass Number.MAX_SAFE_INTEGER.
        const s = await fs.stat(filePath, { bigint: true })
        return {
          size: Number(s.size),
          isFile: s.isFile(),
          isDirectory: s.isDirectory(),
          mtime: s.mtime,
          // Node makes up permission bits on Windows from the read-only flag.
          mode: process.platform === "win32" ? Option.none() : Option.some(Number(s.mode) & 0o777),
          identity: s.ino === 0n ? Option.none() : Option.some(`${s.dev}:${s.ino}`),
        }
      },
      catch: (err) => mapReadError(err, filePath),
    }),

  isSymbolicLink: (filePath: string) =>
    Effect.tryPromise({
      try: async () => (await fs.lstat(filePath)).isSymbolicLink(),
      catch: (err) => mapReadError(err, filePath),
    }),

  exists: (filePath: string) =>
    neverRejects("the check that a path exists", () =>
      fs.access(filePath).then(
        () => true,
        () => false,
      ),
    ),

  writeFile: (filePath: string, content: string | Buffer, options?: CreateOptions) =>
    Effect.tryPromise({
      try: () =>
        fs.writeFile(filePath, content, options?.mode === undefined ? {} : { mode: options.mode }),
      catch: (err) => new FileWriteError({ path: filePath, cause: err }),
    }),

  appendFile: (filePath: string, content: string) =>
    Effect.tryPromise({
      try: () => fs.appendFile(filePath, content),
      catch: (err) => new FileWriteError({ path: filePath, cause: err }),
    }),

  mkdir: (dirPath: string, options?: { readonly recursive?: boolean } & CreateOptions) =>
    Effect.tryPromise({
      try: () => fs.mkdir(dirPath, options).then(() => undefined),
      catch: (err) => new FileWriteError({ path: dirPath, cause: err }),
    }),

  rm: (filePath: string, options?: Parameters<FileSystemShape["rm"]>[1]) =>
    Effect.tryPromise({
      try: () =>
        fs.rm(filePath, options).catch(async (error: unknown) => {
          if (options?.evenReadOnly !== true) throw error
          await openToOwner(filePath)
          await fs.rm(filePath, options)
        }),
      catch: (err) => new FileWriteError({ path: filePath, cause: err }),
    }),

  rename: (from: string, to: string) =>
    Effect.tryPromise({
      try: () => fs.rename(from, to),
      catch: (err) =>
        Predicate.hasProperty(err, "code") && err.code === "ENOENT"
          ? new FileNotFoundError({ path: from })
          : new FileWriteError({ path: to, cause: err }),
    }),

  copyFile: (src: string, dest: string) =>
    Effect.tryPromise({
      try: async () => {
        await fs.mkdir(path.dirname(dest), { recursive: true })
        await fs.copyFile(src, dest)
      },
      catch: (err) => new FileWriteError({ path: dest, cause: err }),
    }),

  mkdtemp: (prefix: string) =>
    Effect.tryPromise({
      try: () => fs.mkdtemp(path.join(os.tmpdir(), prefix)),
      catch: (err) => new FileWriteError({ path: prefix, cause: err }),
    }),

  realpath: (filePath: string) =>
    Effect.tryPromise({
      try: () => fs.realpath(filePath),
      catch: (err) => mapReadError(err, filePath),
    }),

  canonicalPath: (filePath: string) =>
    Effect.tryPromise({
      try: () => canonicalizePath(filePath),
      catch: (cause) => new FileReadError({ path: filePath, cause }),
    }),

  isContainedInReal: (filePath: string, container: string) =>
    neverRejects("the check that a path is inside a folder", () =>
      isContainedInReal(filePath, container),
    ),

  walk: (dir: string) => walkFolder(dir),
  folderUse: (dir, bounds) =>
    neverRejects("the measure of a folder", (signal) => folderUse(dir, bounds, fs, signal)),

  watch: (paths: string[], options?: WatchOptions) =>
    Stream.callback<WatchEvent, FileWatchError | FileWatchLimitError>((queue) =>
      Effect.acquireRelease(
        Effect.gen(function* () {
          // With skipped names no link is followed, so a root that is one is watched where it leads.
          const roots =
            options?.skipNames === undefined
              ? paths
              : yield* neverRejects("the real paths of the folders to watch", () =>
                  Promise.all(paths.map((root) => fs.realpath(root).catch(() => root))),
                )
          const reportedAs =
            options?.skipNames === undefined ? (at: string) => at : asNamed(paths, roots)
          const fail = (err: unknown) => Queue.failCauseUnsafe(queue, Cause.fail(watchErrorOf(err)))
          const tell = () => void Queue.offerUnsafe(queue, { type: "ready", again: true })
          let watcher: ReturnType<typeof chokidarWatch> | null = null
          try {
            watcher = chokidarWatch(roots, {
              ignoreInitial: true,
              ...(options?.depth !== undefined && { depth: options.depth }),
              ...(options?.skipNames !== undefined && {
                followSymlinks: false,
                ignored: skippedBy(roots, new Set(options.skipNames)),
              }),
            })

            const handler = (type: FileChangeEvent["type"]) => (filePath: string) => {
              Queue.offerUnsafe(queue, { type, path: reportedAs(filePath) })
            }

            watcher.on("add", handler("add"))
            watcher.on("change", handler("change"))
            watcher.on("unlink", handler("unlink"))
            watcher.on("ready", () => {
              Queue.offerUnsafe(queue, { type: "ready" })
              liveWatches.add(tell)
              tellOtherWatches(tell)
            })
            watcher.on("error", fail)
          } catch (err) {
            fail(err)
          }
          return { watcher, tell }
        }),
        ({ watcher, tell }) =>
          Effect.tryPromise({
            try: () => {
              liveWatches.delete(tell)
              return watcher?.close() ?? Promise.resolve()
            },
            catch: errorMessage,
          }).pipe(
            Effect.catch((message) =>
              Effect.logWarning(`A file watcher did not close: ${message}`),
            ),
            Effect.andThen(Effect.sync(() => tellOtherWatches(tell))),
          ),
      ),
    ),
}

export const NodeFileSystemLive = Layer.succeed(FileSystem, impl)
