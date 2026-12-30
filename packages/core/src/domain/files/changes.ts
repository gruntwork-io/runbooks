import { Effect, Order, Stream } from "effect"
import { cutText } from "../../cut-text.ts"
import { MAX_FILES_LISTED, MAX_NESTED_LISTED, MAX_NESTED_PATH_CHARS } from "./changeLimits.ts"
import { lineDiff } from "./lineDiff.ts"
import {
  type DiffLine,
  type RepositoryChange,
  type RepositoryChanges,
  type RepositoryDiff,
  RepositoryUnreadable,
} from "./shapes.ts"
import { LIMITS } from "../../limits.ts"
import { FileSystem } from "../../services/FileSystem.ts"
import {
  type DiffCount,
  type DiffEntry,
  GitClient,
  type StatusEntry,
} from "../../services/GitClient.ts"
import { joinedPath } from "../boilerplate/formSpec.ts"
import { embeddedFolders } from "../git/embeddedFolders.ts"
import { commitsAheadOfBase } from "../git/operations.ts"
import { unreadableByGit } from "./unreadableByGit.ts"

type Change = RepositoryChange["change"]

interface Listed {
  readonly path: string
  readonly change: Change
  /** git lists an untracked nested repository as one entry, `/` at its end, even with -uall. */
  readonly folder: boolean
  readonly untracked: boolean
}

const changeOf = (status: string): Change =>
  status === "??" || status.startsWith("A")
    ? "created"
    : status.includes("D")
      ? "deleted"
      : "modified"

export const listedOf = (entries: ReadonlyArray<StatusEntry>): ReadonlyArray<Listed> =>
  entries.flatMap(({ path: at, status, origPath }): ReadonlyArray<Listed> => {
    const folder = at.endsWith("/")
    const file = { path: folder ? at.slice(0, -1) : at, folder, untracked: status === "??" }
    if (!/^[RC]/.test(status)) return [{ ...file, change: changeOf(status) }]
    const created = { ...file, change: "created" as const }
    return status.startsWith("R") && origPath !== undefined
      ? [created, { path: origPath, change: "deleted", folder: false, untracked: false }]
      : [created]
  })

export const isInEmbedded = (
  file: { readonly path: string; readonly untracked: boolean },
  embedded: ReadonlyArray<string>,
): boolean =>
  file.untracked && embedded.some((at) => file.path === at || file.path.startsWith(`${at}/`))

const leavingOutEmbedded = (folder: string, listed: ReadonlyArray<Listed>) =>
  Effect.gen(function* () {
    const untracked = listed
      .filter((file) => file.untracked)
      .slice(0, LIMITS.maxRepositoryChanges)
      .map((file) => (file.folder ? `${file.path}/` : file.path))
    const embedded = yield* embeddedFolders(folder, untracked)
    return [
      ...listed.filter((file) => !isInEmbedded(file, embedded)),
      ...embedded.map((path): Listed => ({
        path,
        change: "created",
        folder: true,
        untracked: true,
      })),
    ]
  })

const byPath = Order.mapInput(Order.String, (file: Listed) => file.path)

/** In a blobless clone git fails a whole diff when it can't fetch one file's committed version. */
const committedOf = (folder: string, paths: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const git = yield* GitClient
    const all = yield* git.diff(folder, paths).pipe(Effect.option)
    const entries =
      all._tag === "Some"
        ? all.value
        : yield* Effect.forEach(paths, (at) =>
            git.diff(folder, [at]).pipe(Effect.orElseSucceed((): DiffEntry[] => [])),
          ).pipe(Effect.map((each) => each.flat()))
    return new Map(entries.map((entry) => [entry.path, entry]))
  })

const kept = (diff: RepositoryDiff, entry: DiffEntry | undefined) => ({
  diff,
  additions: entry === undefined || entry.isBinary ? 0 : entry.additions,
  deletions: entry === undefined || entry.isBinary ? 0 : entry.deletions,
})

const unreadable = (reason: string, entry: DiffEntry | undefined) =>
  kept({ _tag: "Unreadable", reason }, entry)

const count = (lines: ReadonlyArray<DiffLine>, kind: DiffLine["kind"]): number =>
  lines.reduce((total, line) => (line.kind === kind ? total + 1 : total), 0)

const linesChars = (lines: ReadonlyArray<DiffLine>): number =>
  lines.reduce((chars, line) => chars + line.text.length + 1, 0)

const diffOf = (folder: string, file: Listed, entry: DiffEntry | undefined, room: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    if (file.folder)
      return unreadable("It is a folder git lists as one entry: a repository of its own.", entry)
    if (entry?.isBinary === true) return kept({ _tag: "Binary" }, entry)
    if (entry?.originalTooLarge === true) return kept({ _tag: "TooLarge" }, entry)
    const before = file.change === "created" ? "" : entry?.originalContent
    if (before === undefined) return unreadable("git could not give its committed version.", entry)
    if (Buffer.byteLength(before) > LIMITS.maxRepositoryFileBytes)
      return kept({ _tag: "TooLarge" }, entry)
    if (before.includes("\0")) return kept({ _tag: "Binary" }, entry)
    let after = ""
    if (file.change !== "deleted") {
      const at = joinedPath(folder, file.path)
      if (!(yield* fs.isContainedInReal(at, folder)))
        return unreadable("It leads outside the repository.", entry)
      const head = yield* fs.readFileUpTo(at, LIMITS.maxRepositoryFileBytes)
      if (head.truncated) return kept({ _tag: "TooLarge" }, entry)
      if (head.text.includes("\0")) return kept({ _tag: "Binary" }, entry)
      after = head.text
    }
    const lines = lineDiff(before, after)
    return {
      diff:
        linesChars(lines) > room
          ? ({ _tag: "Skipped" } as const)
          : ({ _tag: "Lines", lines } as const),
      additions: count(lines, "addition"),
      deletions: count(lines, "deletion"),
    }
  }).pipe(
    Effect.catchTags({
      FileNotFoundError: () => Effect.succeed(unreadable("It is no longer there.", entry)),
      FileReadError: () => Effect.succeed(unreadable("It could not be read.", entry)),
    }),
  )

const listChanges = (
  folder: string,
): Effect.Effect<ReadonlyArray<Listed>, RepositoryUnreadable, FileSystem | GitClient> =>
  Effect.gen(function* () {
    const git = yield* GitClient
    const status = yield* git
      .status(folder)
      .pipe(
        Effect.mapError((error) =>
          unreadableByGit(folder, error, `git could not list the changes in ${folder}`),
        ),
      )
    const listed = yield* leavingOutEmbedded(folder, listedOf(status)).pipe(
      Effect.mapError((error) =>
        unreadableByGit(folder, error, `git could not list the changes in ${folder}`),
      ),
    )
    const seen = new Set<string>()
    return [...listed].sort(byPath).filter(({ path: at }) => {
      if (seen.has(at)) return false
      seen.add(at)
      return true
    })
  })

const readListed = (folder: string, listed: ReadonlyArray<Listed>) =>
  Effect.gen(function* () {
    const shown = listed.slice(0, LIMITS.maxRepositoryChanges)
    const tracked = shown.filter((file) => file.change !== "created" && !file.folder)
    const committed =
      tracked.length === 0
        ? new Map<string, DiffEntry>()
        : yield* committedOf(
            folder,
            tracked.map((file) => file.path),
          )
    const files: RepositoryChange[] = []
    let chars = 0
    for (const file of shown) {
      const read = yield* diffOf(
        folder,
        file,
        committed.get(file.path),
        LIMITS.maxRepositoryDiffChars - chars,
      )
      if (read.diff._tag === "Lines") chars += linesChars(read.diff.lines)
      files.push({ path: file.path, change: file.change, ...read })
    }
    return files
  })

export const readRepositoryChanges = (
  folder: string,
): Effect.Effect<RepositoryChanges, RepositoryUnreadable, FileSystem | GitClient> =>
  Effect.gen(function* () {
    const listed = yield* listChanges(folder)
    const files = yield* readListed(folder, listed)
    return { folder, files, total: listed.length }
  })

export interface ListedChange {
  readonly path: string
  readonly change: Change
}

export interface RepositoryChangeSummary {
  readonly files: number
  readonly counted: number
  readonly additions: number
  readonly deletions: number
  readonly nested: ReadonlyArray<string>
  readonly nestedCount: number
  readonly listed: ReadonlyArray<ListedChange>
  readonly ahead: number
}

const MAX_COUNTED_FILE_BYTES = 8 * 1024 * 1024
const MAX_COUNTED_BYTES = 32 * 1024 * 1024

const cutPath = (path: string): string =>
  path.length <= MAX_NESTED_PATH_CHARS ? path : `${cutText(path, MAX_NESTED_PATH_CHARS - 1)}…`

const countsOf = (folder: string, paths: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const git = yield* GitClient
    const all = yield* git.diffCounts(folder, paths).pipe(Effect.option)
    const counts =
      all._tag === "Some"
        ? all.value
        : yield* Effect.forEach(paths, (at) =>
            git.diffCounts(folder, [at]).pipe(Effect.orElseSucceed((): DiffCount[] => [])),
          ).pipe(Effect.map((each) => each.flat()))
    return new Map(counts.map((stat) => [stat.path, stat]))
  })

/** git takes a file for binary when a NUL is in its first 8,000 bytes (`buffer_is_binary`). */
const GIT_BINARY_BYTES = 8_000

interface Counting {
  readonly lines: number
  readonly last: number
  readonly seen: number
  readonly binary: boolean
}

const LINE_BREAK = 0x0a

const seeing = (counting: Counting, chunk: Uint8Array): Counting => {
  if (counting.binary || chunk.length === 0) return counting
  const head = chunk.subarray(0, Math.max(0, GIT_BINARY_BYTES - counting.seen))
  if (head.includes(0)) return { ...counting, binary: true }
  let lines = counting.lines
  for (let at = chunk.indexOf(LINE_BREAK); at !== -1; at = chunk.indexOf(LINE_BREAK, at + 1))
    lines++
  return {
    lines,
    last: chunk[chunk.length - 1] ?? counting.last,
    seen: counting.seen + chunk.length,
    binary: false,
  }
}

/** git counts an added file's line breaks, a last line with none, and a link as one line. */
const untrackedLines = (folder: string, file: Listed, room: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const at = joinedPath(folder, file.path)
    if (yield* fs.isSymbolicLink(at)) return { lines: 1, bytes: 0 }
    if (!(yield* fs.isContainedInReal(at, folder))) return { lines: 0, bytes: 0 }
    const { size, isFile } = yield* fs.stat(at)
    if (!isFile || size === 0) return { lines: 0, bytes: 0 }
    if (size > MAX_COUNTED_FILE_BYTES || size > room) return undefined
    const seen = yield* fs
      .readFileRange(at, 0, size - 1)
      .pipe(
        Stream.runFold(
          (): Counting => ({ lines: 0, last: LINE_BREAK, seen: 0, binary: false }),
          seeing,
        ),
      )
    return {
      lines: seen.binary ? 0 : seen.lines + (seen.last === LINE_BREAK ? 0 : 1),
      bytes: size,
    }
  }).pipe(
    Effect.catchTags({
      FileNotFoundError: () => Effect.succeed({ lines: 0, bytes: 0 }),
      FileReadError: () => Effect.succeed({ lines: 0, bytes: 0 }),
    }),
  )

export const repositoryChangeSummary = (
  folder: string,
  base: string | undefined,
): Effect.Effect<RepositoryChangeSummary, RepositoryUnreadable, FileSystem | GitClient> =>
  Effect.gen(function* () {
    const listed = yield* listChanges(folder)
    const shown = listed.slice(0, LIMITS.maxRepositoryChanges).filter((file) => !file.folder)
    const tracked = shown.filter((file) => !file.untracked)
    const known =
      tracked.length === 0
        ? new Map<string, DiffCount>()
        : yield* countsOf(
            folder,
            tracked.map((file) => file.path),
          )
    let counted = 0
    let additions = 0
    let deletions = 0
    let room = MAX_COUNTED_BYTES
    for (const file of shown) {
      const stat = known.get(file.path)
      if (stat !== undefined) {
        additions += stat.additions
        deletions += stat.deletions
      } else if (file.change === "created") {
        const read = yield* untrackedLines(folder, file, room)
        if (read === undefined) break
        additions += read.lines
        room -= read.bytes
      }
      counted++
    }
    const nested = listed.filter((file) => file.folder).map((file) => file.path)
    const named = listed
      .filter((file) => !file.folder)
      .slice(0, MAX_FILES_LISTED)
      .map(({ path, change }): ListedChange => ({ path: cutPath(path), change }))
    const ahead =
      base === undefined
        ? 0
        : yield* commitsAheadOfBase(folder, base).pipe(
            Effect.mapError((error) => unreadableByGit(folder, error, `${error.command} failed`)),
          )
    return {
      files: listed.length - nested.length,
      counted,
      additions,
      deletions,
      nested: nested.slice(0, MAX_NESTED_LISTED).map(cutPath),
      nestedCount: nested.length,
      listed: named,
      ahead: Number.isInteger(ahead) && ahead >= 0 ? ahead : 0,
    }
  })
