/** Each file a block names is read once, so its hash and its text come from the same bytes. */
import { createHash } from "node:crypto"
import path from "node:path"
import { Effect, Option, Result, Schema } from "effect"
import type { RunbookPath } from "@runbooks/blocks-core/contract"
import { gitFolderPart } from "../domain/git/git-folder.ts"
import type { FileNotFoundError, FileReadError } from "../errors/index.ts"
import { isContainedIn } from "../path-validation.ts"
import { type FileStat, FileSystem } from "../services/FileSystem.ts"
import { ContentHash } from "./contentHash.ts"

export interface FileText {
  readonly path: string
  readonly text: string
  readonly bytes: Uint8Array
  readonly mode: number
  readonly notText?: NotText
}

export type NotText = "nul" | "notUtf8"

export type FileFact =
  | {
      readonly _tag: "Found"
      readonly hash: ContentHash
      readonly texts: ReadonlyArray<FileText>
    }
  | { readonly _tag: "Missing" }
  | { readonly _tag: "Outside" }
  | { readonly _tag: "GitFolder" }
  | { readonly _tag: "NotAFile"; readonly path: string }
  | { readonly _tag: "Unreadable"; readonly path: string }
  | { readonly _tag: "OverLimit"; readonly limit: LoadedFileLimit; readonly path: string }

export const RUNBOOK_FILE_LIMITS = {
  fileBytes: 1024 * 1024,
  folderBytes: 8 * 1024 * 1024,
  entries: 2000,
  depth: 16,
  /** Stays far above the inputs any template folder under testdata/ reads. */
  inputs: 1000,
  /** Stays far above the inputs any repository runbook's blocks read between them. */
  runbookInputs: 10_000,
} as const

export type RunbookFileLimit = keyof typeof RUNBOOK_FILE_LIMITS

export type LoadedFileLimit = Exclude<RunbookFileLimit, "inputs" | "runbookInputs">

const VCS_DIRS: ReadonlySet<string> = new Set([".git", ".svn", ".hg"])

const toHash = Schema.decodeSync(ContentHash)
const MISSING: FileFact = { _tag: "Missing" }
const OUTSIDE: FileFact = { _tag: "Outside" }
const GIT_FOLDER: FileFact = { _tag: "GitFolder" }
const notRead = (error: FileNotFoundError | FileReadError, shown: string): FileFact =>
  error._tag === "FileNotFoundError" ? MISSING : { _tag: "Unreadable", path: shown }
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const strictDecoder = new TextDecoder("utf-8", { fatal: true })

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
    // Workaround: Bun 1.4.3's realpath fails with EACCES on an existing file its user can't read.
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

type ReadBytes =
  | { readonly _tag: "Read"; readonly bytes: Uint8Array }
  | {
      readonly _tag: "NotRead"
      readonly fact: Extract<FileFact, { readonly _tag: "OverLimit" | "Unreadable" }>
    }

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

type Refusal = Extract<FileFact, { readonly _tag: "NotAFile" | "Unreadable" | "OverLimit" }>

interface FolderFile {
  readonly path: string
  readonly mode: number
  readonly bytes: Uint8Array
}

const readFolder = (real: string, named: RunbookPath): Effect.Effect<FileFact, never, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const files: FolderFile[] = []
    let entries = 0
    let bytes = 0
    const shown = (relative: string) => (relative === "" ? named : path.posix.join(named, relative))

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

/** Neither tag starts the other, so a file never hashes as a folder does. */
const FILE_TAG = "file\n"
const FOLDER_TAG = "folder\n"

export function fileHash(bytes: Uint8Array): ContentHash {
  return toHash(`sha256:${createHash("sha256").update(FILE_TAG).update(bytes).digest("hex")}`)
}

/** A length goes before each path and file's bytes, so "a" + "bc" and "ab" + "c" hash apart. */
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

const NO_PERMISSIONS = 0o644

function permissionsOf(stat: FileStat): number {
  return Option.getOrElse(stat.mode, () => NO_PERMISSIONS)
}

/** Only the owner's execute bit: git keeps it, and the others follow each clone's umask. */
function isExecutable(mode: number): boolean {
  return (mode & 0o100) !== 0
}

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
