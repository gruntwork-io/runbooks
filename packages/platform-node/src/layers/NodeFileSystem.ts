/**
 * Live implementation of the FileSystem service using Node.js fs/promises and chokidar.
 */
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

/**
 * How many entries a walk holds for its reader before it waits for the
 * reader to take some. A reader that copies each entry, as the copy from
 * $GENERATED_FILES does, is slower than the walk, so without a bound a
 * folder a script fills would sit in memory whole.
 */
export const WALK_BUFFER = 256

function mapReadError(err: unknown, filePath: string): FileNotFoundError | FileReadError {
  if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") {
    return new FileNotFoundError({ path: filePath })
  }
  return new FileReadError({ path: filePath, cause: err })
}

/**
 * What a watch that failed with `err` fails with: one past the OS's limit on
 * file watches, by its code (ENOSPC, past Linux's `fs.inotify.max_user_watches`),
 * or any other.
 */
export const watchErrorOf = (err: unknown): FileWatchError | FileWatchLimitError =>
  Predicate.hasProperty(err, "code") && err.code === "ENOSPC"
    ? new FileWatchLimitError({ cause: err })
    : new FileWatchError({ cause: err })

/**
 * At most `maxBytes` of the regular file at `filePath`, and whether it holds
 * more. It opens non-blocking, so a named pipe in its place fails the read
 * instead of waiting for a writer; then only a regular file is read. The
 * file system's `readFileUpTo` and the settings file read with it.
 */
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

/**
 * What a walk reads mid-walk when something has gone from under it: the
 * entry (ENOENT), or a folder on its path now a file (ENOTDIR).
 */
const GONE: ReadonlySet<unknown> = new Set(["ENOENT", "ENOTDIR"])

/** How a walk reads a folder: node:fs's promises, or a test's stand-in. */
export interface WalkReader {
  readonly readdir: (
    dir: string,
    options: { readonly withFileTypes: true },
  ) => Promise<ReadonlyArray<{ readonly name: string; isFile(): boolean; isDirectory(): boolean }>>
  readonly lstat: (at: string) => Promise<{ readonly size: number }>
}

/**
 * The file system's `walk`, reading through `reader`. An entry removed while
 * the walk goes (a script's temporary file) is skipped: a file or folder
 * gone between its folder's read and its lstat, and a folder gone between
 * its lstat and its own read. So is what was in a folder replaced by a file
 * at either point (ENOTDIR). `dir` not there or not a folder, and any other
 * error, fail it.
 */
export const walkFolder = (
  dir: string,
  reader: WalkReader = fs,
): Stream.Stream<WalkEntry, FileReadError> =>
  // The walk runs in a fiber of the stream's own, so entries are pulled
  // while it is still going. It holds up to WALK_BUFFER entries for the
  // reader, and each offer past that waits for the reader to take some.
  Stream.callback<WalkEntry, FileReadError>(
    (queue) => {
      const read = <A>(evaluate: () => Promise<A>) =>
        Effect.tryPromise({
          try: evaluate,
          catch: (cause) => new FileReadError({ path: dir, cause }),
        })
      /** What `evaluate` reads, or none when it, or a folder on its path, has gone. */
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
            // lstat, not stat: entries are classified by their Dirent (so
            // symlinks are neither files nor directories here), and following a
            // dangling or looping link would fail the whole walk.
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

/**
 * How many folders folderUse reads at once, and how many of each
 * one's files it stats at once: 8, so no more than 64 stats are in flight.
 * It measures 100,000 empty files in about 0.2 seconds spread over 100
 * folders, and 0.4 in one; one folder and one file at a time took about
 * 1.2, and 32 folders at once were no faster than 8.
 */
export const MEASURE_POOL = 8

/** How folderUse reads a folder: node:fs's promises, or a test's stand-in. */
export interface FolderReader {
  readonly opendir: (
    dir: string,
  ) => Promise<AsyncIterable<{ readonly name: string; isDirectory(): boolean }>>
  readonly lstat: (at: string) => Promise<{ readonly size: number }>
}

/**
 * What `dir` holds, all the way down: `bytes`, the sum of its files'
 * sizes, links counted as themselves, and `entries`, its files, folders and
 * links. It streams each folder (opendir), MEASURE_POOL folders at once,
 * each statting MEASURE_POOL files at once, so a wide folder or a deep one
 * holds no more than a path for each folder still to read. It stops once
 * either count is over its bound, at the first path too long to open
 * (`tooLong`), or once `signal` aborts, giving what it counted by then.
 * A folder not there yet holds nothing; an entry that goes while it is
 * walked (git renames its temporary files), or that it may not read,
 * counts as an entry of 0 bytes.
 *
 * Each folder and file is opened by its whole path: node:fs opens nothing
 * relative to an open folder, and changing the process's folder would move
 * every other caller's relative paths. So a path past the system's longest
 * (ENAMETOOLONG: 1,024 bytes on macOS, 4,096 on Linux) can't be read, and
 * the measure names it rather than count what is under it as nothing.
 */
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
  /** Notes `at`, the first path found too long to open, when `error` says so. */
  const noteTooLong = (at: string, error: unknown) => {
    if (Predicate.hasProperty(error, "code") && error.code === "ENAMETOOLONG") tooLong ??= at
  }

  /** Adds the sizes of `files`, statted at once. */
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
    // Added after the wait: `bytes += await` would add to the count from
    // before it, losing what other folders added meanwhile.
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
      // Leaving the loop closes the folder.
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

  readFileBuffer: (filePath: string) =>
    Effect.tryPromise({
      try: () => fs.readFile(filePath),
      catch: (err) => mapReadError(err, filePath),
    }) as Effect.Effect<Buffer, FileNotFoundError | FileReadError>,

  readFileRange: (filePath: string, start: number, end: number) =>
    // Opened when the stream is run, and destroyed by the iterator's return
    // when the stream ends early.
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
        // As bigints: an index node may pass what a number holds exactly.
        const s = await fs.stat(filePath, { bigint: true })
        return {
          size: Number(s.size),
          isFile: s.isFile(),
          isDirectory: s.isDirectory(),
          mtime: s.mtime,
          // Node makes up permission bits on Windows from the read-only flag.
          mode: process.platform === "win32" ? Option.none() : Option.some(Number(s.mode) & 0o777),
          // A system that gives no index node reports 0.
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
    Effect.tryPromise({
      try: () =>
        fs.access(filePath).then(
          () => true,
          () => false,
        ),
      catch: () => false as never,
    }),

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

  rm: (filePath: string, options?: { recursive?: boolean; force?: boolean }) =>
    Effect.tryPromise({
      try: () => fs.rm(filePath, options),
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

  // It answers false, never fails, when a path cannot be resolved.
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
        Effect.sync(() => {
          const fail = (err: unknown) => Queue.failCauseUnsafe(queue, Cause.fail(watchErrorOf(err)))
          let watcher: ReturnType<typeof chokidarWatch> | null = null
          try {
            watcher = chokidarWatch(paths, {
              ignoreInitial: true,
              ...(options?.depth !== undefined && { depth: options.depth }),
            })

            const handler = (type: FileChangeEvent["type"]) => (filePath: string) => {
              Queue.offerUnsafe(queue, { type, path: filePath })
            }

            watcher.on("add", handler("add"))
            watcher.on("change", handler("change"))
            watcher.on("unlink", handler("unlink"))
            // Once chokidar has scanned what it watches: it reports each change after.
            watcher.on("ready", () => Queue.offerUnsafe(queue, { type: "ready" }))
            watcher.on("error", fail)
          } catch (err) {
            fail(err)
          }
          return watcher
        }),
        // Close the watcher when the stream terminates.
        // A watcher that fails to close is left to the process's end: nothing a person can act on.
        (watcher) =>
          Effect.tryPromise({
            try: () => watcher?.close() ?? Promise.resolve(),
            catch: errorMessage,
          }).pipe(
            Effect.catch((message) =>
              Effect.logWarning(`A file watcher did not close: ${message}`),
            ),
          ),
      ),
    ),
}

export const NodeFileSystemLive = Layer.succeed(FileSystem, impl)
