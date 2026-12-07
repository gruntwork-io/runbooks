/**
 * Reads a repository's changed files for the Files panel
 * (`GetRepositoryChanges`): what git says changed against the commit
 * (`HEAD`), staged or not, and the files it neither tracks nor ignores,
 * each with a line diff of its committed version and the one on disk,
 * within the protocol's bounds. git runs through `GitClient`, which runs
 * no command the repository's own config names, and a read writes nothing.
 */
import path from "node:path"
import { Effect } from "effect"
import { lineDiff } from "../../engine/filesOnDisk.ts"
import {
  type DiffLine,
  LIMITS,
  type RepositoryChange,
  type RepositoryChanges,
  type RepositoryDiff,
  RepositoryUnreadable,
} from "../../engine/protocol.ts"
import type { GitError, SpawnError } from "../../errors/index.ts"
import { FileSystem } from "../../services/FileSystem.ts"
import { type DiffEntry, GitClient, type StatusEntry } from "../../services/GitClient.ts"

type Change = RepositoryChange["change"]

/** A file git listed as changed. */
interface Listed {
  readonly path: string
  readonly change: Change
  /**
   * git lists a folder it doesn't track, with nothing tracked in it, as
   * one entry, `/` at its end, when the folder is a repository of its own.
   */
  readonly folder: boolean
}

/** Porcelain v1's XY code, trimmed, as a change against the commit. */
const changeOf = (status: string): Change =>
  status === "??" || status.startsWith("A")
    ? "created"
    : status.includes("D")
      ? "deleted"
      : "modified"

/**
 * What changed, against the commit. git diffs without renames, so a
 * rename in the index is its new path created and its old path deleted,
 * and a copy its new path created.
 */
const listedOf = (entries: ReadonlyArray<StatusEntry>): ReadonlyArray<Listed> =>
  entries.flatMap(({ path: at, status, origPath }): ReadonlyArray<Listed> => {
    const folder = at.endsWith("/")
    const file = { path: folder ? at.slice(0, -1) : at, folder }
    if (!/^[RC]/.test(status)) return [{ ...file, change: changeOf(status) }]
    const created = { ...file, change: "created" as const }
    return status.startsWith("R") && origPath !== undefined
      ? [created, { path: origPath, change: "deleted", folder: false }]
      : [created]
  })

/** Code unit order, the same on every system. */
const byPath = (a: Listed, b: Listed): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)

/**
 * Each of `paths`' committed text and git's counts, by path: one diff of
 * those paths alone, so git reads the committed version of no file the
 * answer leaves out, or, should that fail, one diff per path, so only a
 * path git can't diff goes without them. A blobless sparse clone fails the
 * diff when it can't fetch one file's committed version, as for a file
 * edited outside its folder.
 */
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

/** What a diff's lines take of `LIMITS.maxRepositoryDiffChars`: each line's text and its ending. */
const linesChars = (lines: ReadonlyArray<DiffLine>): number =>
  lines.reduce((chars, line) => chars + line.text.length + 1, 0)

/**
 * A changed file's diff and counts: its lines if both versions are text of
 * at most `LIMITS.maxRepositoryFileBytes` and the lines fit `room`.
 */
const diffOf = (folder: string, file: Listed, entry: DiffEntry | undefined, room: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    if (file.folder)
      return unreadable("It is a folder git lists as one entry: a repository of its own.", entry)
    if (entry?.isBinary === true) return kept({ _tag: "Binary" }, entry)
    // git's diff held none of a committed text this long, which the window doesn't show.
    if (entry?.originalTooLarge === true) return kept({ _tag: "TooLarge" }, entry)
    const before = file.change === "created" ? "" : entry?.originalContent
    if (before === undefined) return unreadable("git could not give its committed version.", entry)
    if (Buffer.byteLength(before) > LIMITS.maxRepositoryFileBytes)
      return kept({ _tag: "TooLarge" }, entry)
    if (before.includes("\0")) return kept({ _tag: "Binary" }, entry)
    let after = ""
    if (file.change !== "deleted") {
      const at = path.join(folder, ...file.path.split("/"))
      // A link the repository holds may lead anywhere: none is read past its folder.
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

const gitFailure = (error: GitError | SpawnError): string =>
  error._tag === "GitError" && error.stderr !== "" ? `: ${error.stderr}` : "."

/**
 * The changed files of the repository at `folder`, its top folder,
 * absolute, as `GetRepositoryChanges` gives them: the first
 * `LIMITS.maxRepositoryChanges` in path order, read in that order. A file
 * whose lines would take the answer past `LIMITS.maxRepositoryDiffChars`
 * goes without them (`Skipped`), so a later, smaller one may still have
 * its lines.
 */
export const readRepositoryChanges = (
  folder: string,
): Effect.Effect<RepositoryChanges, RepositoryUnreadable, FileSystem | GitClient> =>
  Effect.gen(function* () {
    const git = yield* GitClient
    const status = yield* git.status(folder).pipe(
      Effect.mapError(
        (error) =>
          new RepositoryUnreadable({
            folder,
            message: `git could not list the changes in ${folder}${gitFailure(error)}`,
          }),
      ),
    )
    const seen = new Set<string>()
    const listed = [...listedOf(status)].sort(byPath).filter(({ path: at }) => {
      if (seen.has(at)) return false
      seen.add(at)
      return true
    })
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
    return { folder, files, total: listed.length }
  })
