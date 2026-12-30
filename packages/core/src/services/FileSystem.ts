import { Context, Effect, type Option, type Scope, Stream } from "effect"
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
  readonly mode: Option.Option<number>
  readonly identity: Option.Option<string>
}

export interface CreateOptions {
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

/** A second `ready`, with `again`, says that a change may have gone unreported. */
export type WatchEvent = { readonly type: "ready"; readonly again?: true } | FileChangeEvent

export interface WatchOptions {
  readonly depth?: number
  /** Names of entries below a watched path, at any depth, that the watch neither descends into nor reports. With it the watch also follows no symbolic link below a watched path, so it holds what a copy of the folder holds: a watched path that is a link is followed, and its events name the path as given. */
  readonly skipNames?: ReadonlyArray<string>
}

export interface FolderUse {
  readonly bytes: number
  readonly entries: number
}

export interface FolderMeasure extends FolderUse {
  readonly tooLong: Option.Option<string>
}

export interface FileHead {
  readonly text: string
  readonly truncated: boolean
}

export interface FileSystemShape {
  readonly readFile: (path: string) => Effect.Effect<string, FileNotFoundError | FileReadError>
  readonly readFileUpTo: (
    path: string,
    maxBytes: number,
  ) => Effect.Effect<FileHead, FileNotFoundError | FileReadError>
  /** With `bounded`, a link at the path's last component isn't followed, a pipe isn't waited on, a file that isn't a regular file fails with FileReadError, and at most `upTo` bytes are read. */
  readonly readFileBuffer: (
    path: string,
    bounded?: { readonly upTo: number },
  ) => Effect.Effect<Buffer, FileNotFoundError | FileReadError>
  readonly readFileRange: (
    path: string,
    start: number,
    end: number,
  ) => Stream.Stream<Uint8Array, FileNotFoundError | FileReadError>
  readonly readdir: (path: string) => Effect.Effect<string[], FileReadError>
  readonly readdirWithTypes: (
    path: string,
  ) => Effect.Effect<Array<{ name: string; isFile: boolean; isDirectory: boolean }>, FileReadError>
  readonly stat: (path: string) => Effect.Effect<FileStat, FileNotFoundError | FileReadError>
  readonly isSymbolicLink: (
    path: string,
  ) => Effect.Effect<boolean, FileNotFoundError | FileReadError>
  readonly exists: (path: string) => Effect.Effect<boolean>
  readonly writeFile: (
    path: string,
    content: string | Buffer,
    options?: CreateOptions,
  ) => Effect.Effect<void, FileWriteError>
  readonly appendFile: (path: string, content: string) => Effect.Effect<void, FileWriteError>
  readonly mkdir: (
    path: string,
    options?: { readonly recursive?: boolean } & CreateOptions,
  ) => Effect.Effect<void, FileWriteError>
  /** With `evenReadOnly`, a delete that fails is tried again once each folder of the tree gives its owner every permission. No link is followed. */
  readonly rm: (
    path: string,
    options?: { recursive?: boolean; force?: boolean; evenReadOnly?: boolean },
  ) => Effect.Effect<void, FileWriteError>
  readonly rename: (
    from: string,
    to: string,
  ) => Effect.Effect<void, FileNotFoundError | FileWriteError>
  readonly copyFile: (src: string, dest: string) => Effect.Effect<void, FileWriteError>
  readonly mkdtemp: (prefix: string) => Effect.Effect<string, FileWriteError>
  readonly realpath: (path: string) => Effect.Effect<string, FileNotFoundError | FileReadError>
  readonly canonicalPath: (path: string) => Effect.Effect<string, FileReadError>
  readonly isContainedInReal: (filePath: string, container: string) => Effect.Effect<boolean>
  readonly walk: (dir: string) => Stream.Stream<WalkEntry, FileReadError>
  readonly folderUse: (dir: string, bounds: FolderUse) => Effect.Effect<FolderMeasure>
  readonly watch: (
    paths: string[],
    options?: WatchOptions,
  ) => Stream.Stream<WatchEvent, FileWatchError | FileWatchLimitError>
}

export class FileSystem extends Context.Service<FileSystem, FileSystemShape>()("FileSystem") {}

/** A folder of Runbooks' own, deleted when the scope closes. A script may have made a folder in it read-only. */
export const temporaryFolder = (
  prefix: string,
): Effect.Effect<string, FileWriteError, FileSystem | Scope.Scope> =>
  Effect.flatMap(FileSystem, (fs) =>
    Effect.acquireRelease(fs.mkdtemp(prefix), (folder) =>
      Effect.ignore(fs.rm(folder, { recursive: true, force: true, evenReadOnly: true })),
    ),
  )
