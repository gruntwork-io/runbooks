import { Context, Effect, type Option, Stream } from "effect"
import type {
  FileNotFoundError,
  FileReadError,
  FileWriteError,
  FileWatchError,
  FileWatchLimitError,
} from "../errors/index.ts"

export interface FileStat {
  readonly size: number
  readonly isFile: boolean
  readonly isDirectory: boolean
  readonly mtime: Date
  /** The permission bits (`0o777` at most), where the OS keeps them: none on Windows. */
  readonly mode: Option.Option<number>
  /**
   * Which file it is: the device and the index node the system gives it, so
   * two paths have an equal one exactly when they are one file. A link
   * followed, a hard link, and on a file system that ignores case or
   * Unicode normalization (macOS's and Windows's) a name with other letters
   * are each the one file. None where the system gives no index node.
   */
  readonly identity: Option.Option<string>
}

/** A file or folder to create readable by its owner only, or as the process's umask allows. */
export interface CreateOptions {
  /** Applied when the call creates it, never to one that is there already. */
  readonly mode?: number
}

export interface WalkEntry {
  readonly path: string
  readonly relativePath: string
  readonly isFile: boolean
  readonly isDirectory: boolean
  readonly size: number
}

export interface FileChangeEvent {
  readonly type: "add" | "change" | "unlink"
  readonly path: string
}

/**
 * What a watch reports: first, once, that it watches every path it was
 * given (`ready`), then each change. A change before `ready` may go
 * unreported, so a watcher that holds what it read before reads again
 * then to see what changed meanwhile.
 */
export type WatchEvent = { readonly type: "ready" } | FileChangeEvent

export interface WatchOptions {
  /**
   * How many levels of subdirectories to watch below each watched directory.
   * 0 watches only the directory's own entries. Unset watches the whole tree.
   */
  readonly depth?: number
}

/** What a folder holds, all the way down (`FileSystemShape.folderUse`), or the most of each a caller takes. */
export interface FolderUse {
  /** The sum of its files' sizes, each link counted as itself. */
  readonly bytes: number
  /** Its files, folders and links. */
  readonly entries: number
}

/** A folder's measure (`FileSystemShape.folderUse`): what it holds, and whether all of it could be read. */
export interface FolderMeasure extends FolderUse {
  /**
   * The first path in it too long for the system to open (ENAMETOOLONG),
   * counted as an entry of 0 bytes. What is under it isn't counted, so the
   * folder may hold any amount more.
   */
  readonly tooLong: Option.Option<string>
}

/** The start of a file, and whether it held more. */
export interface FileHead {
  readonly text: string
  /** The file held more than the bytes asked for; `text` is cut off. */
  readonly truncated: boolean
}

/**
 * Each method reads or writes when the Effect or Stream it gives runs,
 * never when it is made, so one made once reads what is there at each run
 * (`fileSystemContract` holds both layers to it).
 */
export interface FileSystemShape {
  readonly readFile: (path: string) => Effect.Effect<string, FileNotFoundError | FileReadError>
  /**
   * At most `maxBytes` of a regular file, for a file something other than
   * Runbooks wrote. It fails rather than wait on a named pipe, and reads
   * nothing from anything else that is not a regular file.
   */
  readonly readFileUpTo: (
    path: string,
    maxBytes: number,
  ) => Effect.Effect<FileHead, FileNotFoundError | FileReadError>
  readonly readFileBuffer: (
    path: string,
  ) => Effect.Effect<Buffer, FileNotFoundError | FileReadError>
  /**
   * The bytes of a file from `start` to `end`, both included, read a chunk
   * at a time as the stream is pulled. Ending the stream closes the file.
   */
  readonly readFileRange: (
    path: string,
    start: number,
    end: number,
  ) => Stream.Stream<Uint8Array, FileNotFoundError | FileReadError>
  readonly readdir: (path: string) => Effect.Effect<string[], FileReadError>
  readonly readdirWithTypes: (
    path: string,
  ) => Effect.Effect<Array<{ name: string; isFile: boolean; isDirectory: boolean }>, FileReadError>
  /**
   * What is at `path`, its links followed. A FileNotFoundError says nothing
   * is there; any other failure, such as a folder on the way it may not
   * search or a cycle of links, is a FileReadError with its cause.
   * `realpath` and `isSymbolicLink` fail the same way.
   */
  readonly stat: (path: string) => Effect.Effect<FileStat, FileNotFoundError | FileReadError>
  /** Whether `path` is a symbolic link itself, which it does not follow. Fails when nothing is there. */
  readonly isSymbolicLink: (
    path: string,
  ) => Effect.Effect<boolean, FileNotFoundError | FileReadError>
  /**
   * Whether something is at `path`. It is false too for a path that can't
   * be read, so a caller for which that differs from a missing path uses
   * `stat`, which fails with a FileReadError there.
   */
  readonly exists: (path: string) => Effect.Effect<boolean>
  readonly writeFile: (
    path: string,
    content: string | Buffer,
    options?: CreateOptions,
  ) => Effect.Effect<void, FileWriteError>
  /** Appends to the file, creating it if missing. */
  readonly appendFile: (path: string, content: string) => Effect.Effect<void, FileWriteError>
  /** With `recursive`, `mode` applies to each parent it creates too. */
  readonly mkdir: (
    path: string,
    options?: { readonly recursive?: boolean } & CreateOptions,
  ) => Effect.Effect<void, FileWriteError>
  readonly rm: (
    path: string,
    options?: { recursive?: boolean; force?: boolean },
  ) => Effect.Effect<void, FileWriteError>
  /**
   * Moves what is at `from` to `to`, in one step: a folder with everything
   * in it. A link at `from` moves as a link. FileNotFoundError when
   * nothing is at `from`; a FileWriteError when something is at `to`
   * that it can't replace, such as a folder with files in it.
   */
  readonly rename: (
    from: string,
    to: string,
  ) => Effect.Effect<void, FileNotFoundError | FileWriteError>
  readonly copyFile: (src: string, dest: string) => Effect.Effect<void, FileWriteError>
  readonly mkdtemp: (prefix: string) => Effect.Effect<string, FileWriteError>
  readonly realpath: (path: string) => Effect.Effect<string, FileNotFoundError | FileReadError>
  /**
   * `path` with every symbolic link in it followed, part by part, as the
   * kernel follows them for a write: a link whose target doesn't exist
   * leads to its target, and the parts past the deepest that exists are
   * kept as written. The walk isContainedInReal compares. Fails on a cycle,
   * too many links in a row, or a part it can't read.
   */
  readonly canonicalPath: (path: string) => Effect.Effect<string, FileReadError>
  /**
   * Whether `filePath` is inside `container` once every symbolic link in
   * either is followed, for a path that does not exist yet too. False when
   * either cannot be resolved.
   */
  readonly isContainedInReal: (filePath: string, container: string) => Effect.Effect<boolean>
  readonly walk: (dir: string) => Stream.Stream<WalkEntry, FileReadError>
  /**
   * What `dir` holds, all the way down, no link followed but `dir` itself.
   * It stops once either count is over its bound in `bounds`, or at the
   * first path too long to open (`tooLong`), giving what it counted by then,
   * so a caller learns that a folder is past a bound without reading the
   * rest of it. A folder not there holds nothing, and an entry that goes
   * while it is read (git renames its temporary files) counts as an entry of
   * 0 bytes: it measures a folder that is still being written. So does one
   * it may not read, which git, writing as the user, doesn't make.
   */
  readonly folderUse: (dir: string, bounds: FolderUse) => Effect.Effect<FolderMeasure>
  readonly watch: (
    paths: string[],
    options?: WatchOptions,
  ) => Stream.Stream<WatchEvent, FileWatchError | FileWatchLimitError>
}

export class FileSystem extends Context.Service<FileSystem, FileSystemShape>()("FileSystem") {}
