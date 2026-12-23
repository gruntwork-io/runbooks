import { createHash } from "node:crypto"
import path from "node:path"
import { Effect, Option, Order, Result, Schema } from "effect"
import {
  PermissionBits,
  type RunbookFile,
  type RunbookFiles,
  type RunbookPath,
} from "@runbooks/blocks-core/contract"
import { gitFolderPart } from "../domain/git/git-folder.ts"
import type { FileNotFoundError, FileReadError } from "../errors/index.ts"
import { isContainedIn } from "../path-validation.ts"
import { type FileStat, FileSystem } from "../services/FileSystem.ts"
import { ContentHash } from "./contentHash.ts"

export interface FileText {
  readonly path: string
  readonly text: string
  readonly bytes: Uint8Array
  readonly mode: PermissionBits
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
  inputs: 1000,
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
    // Workaround: Bun 1.4.3's realpath on macOS opens the file, so it fails with EACCES on one its user can't read (https://github.com/oven-sh/bun/pull/47106).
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
    const read = yield* fs
      .readFileBuffer(at, { upTo: RUNBOOK_FILE_LIMITS.fileBytes + 1 })
      .pipe(Effect.result)
    if (read._tag === "Failure")
      return { _tag: "NotRead", fact: { _tag: "Unreadable", path: shown } }
    // It may have grown since `stat`.
    if (read.success.length > RUNBOOK_FILE_LIMITS.fileBytes) return over
    return { _tag: "Read", bytes: read.success }
  })

const linkOrSpecial = (at: string): Effect.Effect<"link" | "special", never, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const link = yield* fs.isSymbolicLink(at).pipe(Effect.option)
    return Option.contains(link, true) ? "link" : "special"
  })

/** Why a read of `at` failed: it has become a link or something that isn't a file, or it can't be read. */
const failedAs = (
  at: string,
): Effect.Effect<"link" | "special" | "unreadable", never, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const link = yield* fs.isSymbolicLink(at).pipe(Effect.option)
    if (Option.contains(link, true)) return "link"
    const stat = yield* fs.stat(at).pipe(Effect.option)
    return Option.isSome(stat) && !stat.value.isFile ? "special" : "unreadable"
  })

type Refusal = Extract<FileFact, { readonly _tag: "NotAFile" | "Unreadable" | "OverLimit" }>

export type FolderLimit = Exclude<LoadedFileLimit, "fileBytes">

interface FolderOverLimit {
  readonly _tag: "OverLimit"
  readonly limit: "entries" | "depth"
  readonly path: string
}

interface FolderFile {
  readonly path: string
  readonly mode: PermissionBits
  readonly bytes: Uint8Array
}

interface FolderWalk<Stop> {
  readonly skip: ReadonlySet<string>
  readonly shown: (relative: string) => string
  readonly unlisted: (relative: string) => Effect.Effect<Stop | undefined>
  readonly other: (relative: string) => Effect.Effect<Stop | undefined, never, FileSystem>
  readonly file: (relative: string) => Effect.Effect<Stop | undefined, never, FileSystem>
}

const walkFolder = <Stop>(
  real: string,
  visit: FolderWalk<Stop>,
): Effect.Effect<Stop | FolderOverLimit | undefined, never, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    let entries = 0

    const walk = (
      relative: string,
      depth: number,
    ): Effect.Effect<Stop | FolderOverLimit | undefined, never, FileSystem> =>
      Effect.gen(function* () {
        const listed = yield* fs.readdirWithTypes(path.join(real, relative)).pipe(Effect.option)
        if (Option.isNone(listed)) return yield* visit.unlisted(relative)
        for (const entry of [...listed.value].sort(byName)) {
          if (visit.skip.has(entry.name)) continue
          const child = relative === "" ? entry.name : `${relative}/${entry.name}`
          entries += 1
          if (entries > RUNBOOK_FILE_LIMITS.entries) {
            return { _tag: "OverLimit", limit: "entries", path: visit.shown("") }
          }
          if (entry.isDirectory) {
            if (depth + 1 > RUNBOOK_FILE_LIMITS.depth) {
              return { _tag: "OverLimit", limit: "depth", path: visit.shown(child) }
            }
            const problem = yield* walk(child, depth + 1)
            if (problem !== undefined) return problem
            continue
          }
          const problem = yield* entry.isFile ? visit.file(child) : visit.other(child)
          if (problem !== undefined) return problem
        }
        return undefined
      })

    return yield* walk("", 0)
  })

const readFolder = (real: string, named: RunbookPath): Effect.Effect<FileFact, never, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const files: FolderFile[] = []
    let bytes = 0
    const shown = (relative: string) => (relative === "" ? named : path.posix.join(named, relative))

    const problem = yield* walkFolder<Refusal>(real, {
      skip: VCS_DIRS,
      shown,
      unlisted: (relative) => Effect.succeed({ _tag: "Unreadable", path: shown(relative) }),
      other: (relative) => Effect.succeed({ _tag: "NotAFile", path: shown(relative) }),
      file: (relative) =>
        Effect.gen(function* () {
          const at = path.join(real, relative)
          const stat = yield* fs.stat(at).pipe(Effect.option)
          if (Option.isNone(stat)) return { _tag: "Unreadable", path: shown(relative) }
          if (!stat.value.isFile) return { _tag: "NotAFile", path: shown(relative) }
          const overFolder: Refusal = { _tag: "OverLimit", limit: "folderBytes", path: named }
          if (bytes + stat.value.size > RUNBOOK_FILE_LIMITS.folderBytes) return overFolder
          const read = yield* readBytes(at, shown(relative), stat.value)
          if (read._tag !== "Read") {
            if (read.fact._tag !== "Unreadable") return read.fact
            const why = yield* failedAs(at)
            return why === "unreadable" ? read.fact : { _tag: "NotAFile", path: shown(relative) }
          }
          bytes += read.bytes.length
          if (bytes > RUNBOOK_FILE_LIMITS.folderBytes) return overFolder
          files.push({ path: relative, mode: permissionsOf(stat.value), bytes: read.bytes })
          return undefined
        }),
    })
    if (problem !== undefined) return problem
    return {
      _tag: "Found",
      hash: folderHash(files),
      texts: files.map((file) => fileText(shown(file.path), file.bytes, file.mode)),
    }
  })

export const COPY_SKIPPED_NAMES = [
  "node_modules",
  ".terraform",
  ".terragrunt-cache",
  ".venv",
  "__pycache__",
  ".direnv",
  ".DS_Store",
] as const

/** The names of the folders and files a script's copy leaves out, at any depth. */
export const NOT_COPIED: ReadonlySet<string> = new Set([...VCS_DIRS, ...COPY_SKIPPED_NAMES])

export interface LeftOut {
  readonly path: string
  readonly why: "link" | "special" | "unreadable" | "fileBytes"
}

export type RunbookFolderRead =
  | {
      readonly _tag: "Read"
      readonly files: RunbookFiles
      readonly leftOut: ReadonlyArray<LeftOut>
    }
  | { readonly _tag: "OverLimit"; readonly limit: FolderLimit; readonly path: string }
  | { readonly _tag: "NotWalked"; readonly why: "home" | "root" }
  | { readonly _tag: "Unreadable" }

export function sameCopy(
  a: RunbookFolderRead | undefined,
  b: RunbookFolderRead | undefined,
): boolean {
  if (a === b) return true
  if (a?._tag !== "Read" || b?._tag !== "Read") return a?._tag !== "Read" && b?._tag !== "Read"
  if (a.files.size !== b.files.size) return false
  for (const [name, file] of a.files) {
    const other = b.files.get(name)
    if (
      other === undefined ||
      other.mode !== file.mode ||
      other.bytes.length !== file.bytes.length ||
      !Buffer.from(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength).equals(
        other.bytes,
      )
    )
      return false
  }
  return true
}

export const homeFoldersOf = (
  variable: (name: string) => string | undefined,
): ReadonlyArray<string> => [
  ...new Set(
    [variable("HOME"), variable("USERPROFILE")].filter(
      (folder): folder is string => folder !== undefined && folder !== "",
    ),
  ),
]

interface Listed {
  readonly path: string
  readonly stat: FileStat
}

/** Reads the runbook's own folder for the scripts' copy. The folder-wide limits refuse it before any file is read; an entry that can't be copied is left out with its reason. */
export const readRunbookFolder = (
  folder: string,
  options: { readonly homeFolders?: ReadonlyArray<string> | undefined },
): Effect.Effect<RunbookFolderRead, never, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const real = yield* fs.realpath(folder).pipe(Effect.option)
    if (Option.isNone(real)) return { _tag: "Unreadable" }
    if (path.dirname(real.value) === real.value) return { _tag: "NotWalked", why: "root" }
    const homes = yield* Effect.forEach(options.homeFolders ?? [], (home) =>
      fs.realpath(home).pipe(Effect.option),
    )
    if (homes.some((home) => Option.contains(home, real.value)))
      return { _tag: "NotWalked", why: "home" }

    const listed: Listed[] = []
    const leftOut: LeftOut[] = []
    let listedBytes = 0
    const problem = yield* walkFolder<Extract<RunbookFolderRead, { readonly _tag: "Unreadable" }>>(
      real.value,
      {
        skip: NOT_COPIED,
        shown: (relative) => relative,
        unlisted: (relative) => {
          if (relative === "") return Effect.succeed({ _tag: "Unreadable" })
          leftOut.push({ path: relative, why: "unreadable" })
          return Effect.succeed(undefined)
        },
        other: (relative) =>
          Effect.gen(function* () {
            leftOut.push({
              path: relative,
              why: yield* linkOrSpecial(path.join(real.value, relative)),
            })
            return undefined
          }),
        file: (relative) =>
          Effect.gen(function* () {
            const stat = yield* fs.stat(path.join(real.value, relative)).pipe(Effect.option)
            if (Option.isNone(stat)) leftOut.push({ path: relative, why: "unreadable" })
            else if (!stat.value.isFile)
              leftOut.push({
                path: relative,
                why: yield* linkOrSpecial(path.join(real.value, relative)),
              })
            else if (stat.value.size > RUNBOOK_FILE_LIMITS.fileBytes)
              leftOut.push({ path: relative, why: "fileBytes" })
            else {
              listed.push({ path: relative, stat: stat.value })
              listedBytes += stat.value.size
            }
            return undefined
          }),
      },
    )
    if (problem !== undefined) return problem
    if (listedBytes > RUNBOOK_FILE_LIMITS.folderBytes)
      return { _tag: "OverLimit", limit: "folderBytes", path: "" }

    const files = new Map<string, RunbookFile>()
    let readBytesTotal = 0
    for (const { path: relative, stat } of listed) {
      const read = yield* readBytes(path.join(real.value, relative), relative, stat)
      if (read._tag === "NotRead") {
        leftOut.push({
          path: relative,
          why:
            read.fact._tag === "OverLimit"
              ? "fileBytes"
              : yield* failedAs(path.join(real.value, relative)),
        })
        continue
      }
      readBytesTotal += read.bytes.length
      if (readBytesTotal > RUNBOOK_FILE_LIMITS.folderBytes)
        return { _tag: "OverLimit", limit: "folderBytes", path: "" }
      files.set(relative, { bytes: read.bytes, mode: permissionsOf(stat) })
    }
    return {
      _tag: "Read",
      files,
      leftOut: leftOut.sort(
        Order.mapInput(Order.String, (file: { readonly path: string }) => file.path),
      ),
    }
  })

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

const NO_PERMISSIONS = PermissionBits.make(0o644)

function permissionsOf(stat: FileStat): PermissionBits {
  return Option.match(stat.mode, {
    onNone: () => NO_PERMISSIONS,
    onSome: (mode) => PermissionBits.make(mode & 0o777),
  })
}

/** Only the owner's execute bit: git keeps it, and the others follow each clone's umask. */
function isExecutable(mode: number): boolean {
  return (mode & 0o100) !== 0
}

function fileText(at: string, bytes: Uint8Array, mode: PermissionBits): FileText {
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

const byName = Order.mapInput(Order.String, (entry: { readonly name: string }) => entry.name)
