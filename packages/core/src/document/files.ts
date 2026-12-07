/**
 * The files a runbook's blocks name: whether each is inside the runbook's
 * folder, its hash, and its text, for the template references in it and for
 * a run. Each file is read once: its hash and its text come from the same
 * bytes, so a run gets what the person trusted.
 */
import { createHash } from "node:crypto"
import path from "node:path"
import { Effect, Option, Result, Schema } from "effect"
import type { RunbookPath } from "@runbooks/blocks-core/contract"
import { gitFolderPart } from "../domain/git/git-folder.ts"
import type { FileNotFoundError, FileReadError } from "../errors/index.ts"
import { isContainedIn } from "../path-validation.ts"
import { type FileStat, FileSystem } from "../services/FileSystem.ts"
import { ContentHash } from "./contentHash.ts"

/** One file's text, by its path relative to the runbook's folder, and its bytes. */
export interface FileText {
  readonly path: string
  readonly text: string
  /** The bytes `text` decodes, as read: what a run that copies the file copies. */
  readonly bytes: Uint8Array
  /**
   * Its permission bits (`permissionsOf`), of which the hash of a folder's
   * file notes only whether its owner may run it.
   */
  readonly mode: number
  /**
   * Why the file's bytes are not text, when they are not: `"nul"` for a NUL
   * byte in them, `"notUtf8"` for a sequence that is not UTF-8, which
   * `text` holds replaced. The parser refuses a script file either way
   * (`badFile`), since a run would run a text that is not the file's; a
   * template folder may hold any bytes.
   */
  readonly notText?: NotText
}

/** Why a file's bytes are not text (`FileText.notText`). */
export type NotText = "nul" | "notUtf8"

/**
 * What is at one path a block names. Each `path` in it is relative to the
 * runbook's folder, as `FileText.path` is.
 */
export type FileFact =
  | {
      readonly _tag: "Found"
      /**
       * A file's: its bytes. A folder's: each file's path in it, executable
       * bit and bytes, so a change to any of them changes the hash. Each is
       * tagged with its kind, so a file never hashes as a folder does.
       */
      readonly hash: ContentHash
      /** The file, or each file in the folder: the text of the bytes hashed, and those bytes. */
      readonly texts: ReadonlyArray<FileText>
    }
  | { readonly _tag: "Missing" }
  /** Outside the runbook's folder, written so or through a symbolic link. */
  | { readonly _tag: "Outside" }
  /**
   * In a folder git reads as a repository's own (`.git`, `gitFolderPart`),
   * written so or through a symbolic link, as a run's paths may not be. It
   * is not read.
   */
  | { readonly _tag: "GitFolder" }
  /**
   * Neither a file nor a folder: a symbolic link in the folder, a named
   * pipe, a socket, a device. It is not read.
   */
  | { readonly _tag: "NotAFile"; readonly path: string }
  /** A file or folder that can't be read. */
  | { readonly _tag: "Unreadable"; readonly path: string }
  /**
   * Over one of `RUNBOOK_FILE_LIMITS` the loader counts, at `path`: the file
   * or the folder too deep, or the folder named, for its file count or total
   * bytes. Nothing of it is kept.
   */
  | { readonly _tag: "OverLimit"; readonly limit: LoadedFileLimit; readonly path: string }

/**
 * The most a path a block names may hold. A runbook is its author's, so a
 * path over a limit is refused, never cut short: the hash covers all a run
 * gets.
 */
export const RUNBOOK_FILE_LIMITS = {
  /** Bytes in one file. */
  fileBytes: 1024 * 1024,
  /** Bytes in all of one folder's files. */
  folderBytes: 8 * 1024 * 1024,
  /** Files and folders in one folder, at any depth. */
  entries: 2000,
  /** Folders inside the one named, one in another. */
  depth: 16,
  /**
   * Distinct inputs (`{{ .inputs.<name> }}`) the files a block names read
   * between them, which the parse makes of the files, not the loader. A
   * file holds tens of thousands, each its own, and a runbook any number
   * of blocks. The most a template folder in testdata/ reads is 10, and the
   * most entries under `variables:` in a boilerplate.yml there is 39
   * (demo2/_infra-live-root), so this is over 25 times the larger.
   */
  inputs: 1000,
  /**
   * Inputs the files of all of a runbook's blocks read between them, each
   * block counting the distinct ones its own files read, so that many blocks
   * naming one folder add up: each holds an entry for each input, and 4,000
   * blocks on a folder of 1,000 took 2.9 GiB and 52 s. The most a runbook
   * among the 216 Markdown files under testdata/, blocks/, e2e/, docs/,
   * scripts/, baseline/ and packages/ reads is 11 (testdata/sample-runbooks/demo3,
   * two blocks reading 8 and 3), and the most a block reads is 9
   * (testdata/sample-runbooks/lambda), so this is over 900 times the largest total.
   */
  runbookInputs: 10_000,
} as const

export type RunbookFileLimit = keyof typeof RUNBOOK_FILE_LIMITS

/** The limits the loader counts: all but `inputs` and `runbookInputs`, which the parse does (`BadFileFact`). */
export type LoadedFileLimit = Exclude<RunbookFileLimit, "inputs" | "runbookInputs">

/** Version control folders: neither hashed nor given to a run. */
const VCS_DIRS: ReadonlySet<string> = new Set([".git", ".svn", ".hg"])

const toHash = Schema.decodeSync(ContentHash)
const MISSING: FileFact = { _tag: "Missing" }
const OUTSIDE: FileFact = { _tag: "Outside" }
const GIT_FOLDER: FileFact = { _tag: "GitFolder" }
/** Missing where nothing is; unreadable, shown as `shown`, where something is but can't be read. */
const notRead = (error: FileNotFoundError | FileReadError, shown: string): FileFact =>
  error._tag === "FileNotFoundError" ? MISSING : { _tag: "Unreadable", path: shown }
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const strictDecoder = new TextDecoder("utf-8", { fatal: true })

/** What is at `file`, a path relative to `folder`, the runbook's folder. */
export const readRunbookFile = (
  folder: string,
  file: RunbookPath,
): Effect.Effect<FileFact, never, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const resolved = path.resolve(folder, file)
    if (!isContainedIn(resolved, folder)) return OUTSIDE
    if (gitFolderPart(file) !== undefined) return GIT_FOLDER
    const stat = yield* Effect.result(fs.stat(resolved))
    if (Result.isFailure(stat)) return notRead(stat.failure, file)
    const real = yield* fs.realpath(resolved).pipe(Effect.option)
    const realFolder = yield* Effect.result(fs.realpath(folder))
    if (Result.isFailure(realFolder)) return notRead(realFolder.failure, file)
    // It exists: macOS resolves no path to a file its user can't read.
    if (Option.isNone(real)) return { _tag: "Unreadable", path: file }
    if (!isContainedIn(real.value, realFolder.success)) return OUTSIDE
    if (gitFolderPart(path.relative(realFolder.success, real.value)) !== undefined)
      return GIT_FOLDER

    if (stat.success.isDirectory) return yield* readFolder(real.value, file)
    if (!stat.success.isFile) return { _tag: "NotAFile", path: file }
    const read = yield* readBytes(real.value, file, stat.success)
    if (read._tag !== "Read") return read.fact
    return {
      _tag: "Found",
      hash: fileHash(read.bytes),
      texts: [fileText(file, read.bytes, permissionsOf(stat.success))],
    }
  })

/** A file's bytes, or why they weren't read: it is over the limit, or can't be read. */
type ReadBytes =
  | { readonly _tag: "Read"; readonly bytes: Uint8Array }
  | {
      readonly _tag: "NotRead"
      readonly fact: Extract<FileFact, { readonly _tag: "OverLimit" | "Unreadable" }>
    }

/** The bytes of the regular file at `at`, shown as `shown`, read whole once. */
const readBytes = (
  at: string,
  shown: string,
  stat: FileStat,
): Effect.Effect<ReadBytes, never, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const over: ReadBytes = {
      _tag: "NotRead",
      fact: { _tag: "OverLimit", limit: "fileBytes", path: shown },
    }
    if (stat.size > RUNBOOK_FILE_LIMITS.fileBytes) return over
    const read = yield* fs.readFileBuffer(at).pipe(Effect.result)
    if (read._tag === "Failure")
      return { _tag: "NotRead", fact: { _tag: "Unreadable", path: shown } }
    // It may have grown since `stat`.
    if (read.success.length > RUNBOOK_FILE_LIMITS.fileBytes) return over
    return { _tag: "Read", bytes: read.success }
  })

/** Why a path inside the runbook's folder can't be taken whole. */
type Refusal = Extract<FileFact, { readonly _tag: "NotAFile" | "Unreadable" | "OverLimit" }>

/** One file a folder holds, as read. */
interface FolderFile {
  /** Relative to the folder, with `/` between names. */
  readonly path: string
  readonly mode: number
  readonly bytes: Uint8Array
}

/**
 * The folder at `real`, which the block names as `named`: each file in it,
 * hashed and kept, or the first reason it can't be taken whole. A symbolic
 * link in it is not followed, and nothing is read past a limit.
 */
const readFolder = (real: string, named: RunbookPath): Effect.Effect<FileFact, never, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const files: FolderFile[] = []
    let entries = 0
    let bytes = 0
    const shown = (relative: string) => (relative === "" ? named : path.posix.join(named, relative))

    /** Reads the folder at `relative`, `depth` below the named one, into `files`: a problem stops it. */
    const walk = (
      relative: string,
      depth: number,
    ): Effect.Effect<Refusal | undefined, never, FileSystem> =>
      Effect.gen(function* () {
        const listed = yield* fs.readdirWithTypes(path.join(real, relative)).pipe(Effect.option)
        if (Option.isNone(listed)) return { _tag: "Unreadable", path: shown(relative) }
        for (const entry of [...listed.value].sort(byName)) {
          if (VCS_DIRS.has(entry.name)) continue
          const child = relative === "" ? entry.name : `${relative}/${entry.name}`
          entries += 1
          if (entries > RUNBOOK_FILE_LIMITS.entries) {
            return { _tag: "OverLimit", limit: "entries", path: named }
          }
          if (entry.isDirectory) {
            if (depth + 1 > RUNBOOK_FILE_LIMITS.depth) {
              return { _tag: "OverLimit", limit: "depth", path: shown(child) }
            }
            const problem = yield* walk(child, depth + 1)
            if (problem !== undefined) return problem
            continue
          }
          if (!entry.isFile) return { _tag: "NotAFile", path: shown(child) }
          const at = path.join(real, child)
          const stat = yield* fs.stat(at).pipe(Effect.option)
          if (Option.isNone(stat)) return { _tag: "Unreadable", path: shown(child) }
          const overFolder: Refusal = { _tag: "OverLimit", limit: "folderBytes", path: named }
          if (bytes + stat.value.size > RUNBOOK_FILE_LIMITS.folderBytes) return overFolder
          const read = yield* readBytes(at, shown(child), stat.value)
          if (read._tag !== "Read") return read.fact
          bytes += read.bytes.length
          if (bytes > RUNBOOK_FILE_LIMITS.folderBytes) return overFolder
          files.push({ path: child, mode: permissionsOf(stat.value), bytes: read.bytes })
        }
        return undefined
      })

    const problem = yield* walk("", 0)
    if (problem !== undefined) return problem
    return {
      _tag: "Found",
      hash: folderHash(files),
      texts: files.map((file) => fileText(shown(file.path), file.bytes, file.mode)),
    }
  })

/**
 * The tag each hash starts with. Neither starts the other, so a file whose
 * bytes are some folder's framing still hashes apart from that folder.
 */
const FILE_TAG = "file\n"
const FOLDER_TAG = "folder\n"

/** SHA-256 over the file tag and a named file's bytes. */
export function fileHash(bytes: Uint8Array): ContentHash {
  return toHash(`sha256:${createHash("sha256").update(FILE_TAG).update(bytes).digest("hex")}`)
}

/**
 * SHA-256 over the folder tag, then each file's path, executable bit and
 * bytes, in the order read. A length goes before the path and the bytes, so
 * "a" + "bc" and "ab" + "c" hash apart.
 */
function folderHash(files: ReadonlyArray<FolderFile>): ContentHash {
  const hash = createHash("sha256").update(FOLDER_TAG)
  for (const file of files) {
    const name = encoder.encode(file.path)
    hash.update(`${name.length}:`).update(name)
    hash.update(isExecutable(file.mode) ? "x" : "-")
    hash.update(`${file.bytes.length}:`).update(file.bytes)
  }
  return toHash(`sha256:${hash.digest("hex")}`)
}

/** What a file's permission bits are taken to be where the system keeps none: Windows. */
const NO_PERMISSIONS = 0o644

/** The permission bits of a file, `NO_PERMISSIONS` where the system keeps none. */
function permissionsOf(stat: FileStat): number {
  return Option.getOrElse(stat.mode, () => NO_PERMISSIONS)
}

/**
 * Whether the owner may run a file of permission bits `mode`, the bit git
 * keeps: the others follow the umask, which differs from one clone to the
 * next. The hash covers only this.
 */
function isExecutable(mode: number): boolean {
  return (mode & 0o100) !== 0
}

/**
 * The file at `at` as text: its bytes as UTF-8, a sequence that isn't
 * UTF-8 replaced, and why they are not text, if they are not
 * (`FileText.notText`), a NUL told first; and the bytes, with `mode`.
 */
function fileText(at: string, bytes: Uint8Array, mode: number): FileText {
  const strict = Result.try(() => strictDecoder.decode(bytes))
  const text = Result.isSuccess(strict) ? strict.success : decoder.decode(bytes)
  const notText: NotText | undefined = bytes.includes(0)
    ? "nul"
    : Result.isSuccess(strict)
      ? undefined
      : "notUtf8"
  const read = { path: at, text, bytes, mode }
  return notText === undefined ? read : { ...read, notText }
}

const byName = (a: { readonly name: string }, b: { readonly name: string }) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0
