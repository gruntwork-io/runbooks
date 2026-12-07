/**
 * Reads a repository's changed files for the Files panel
 * (`GetRepositoryChanges`): what git says changed against the commit
 * (`HEAD`), staged or not, and the files it neither tracks nor ignores,
 * each with a line diff of its committed version and the one on disk,
 * within the protocol's bounds. git runs through `GitClient`, which runs
 * no command the repository's own config names, and a read writes nothing
 * to the repository: `status` and `diff` take no index lock, so a person's
 * own git, started while the changes are read every few seconds, never
 * finds `index.lock` held. `repositoryChangeSummary` is what those changes
 * come to, for a block's form: a block may load this module (it loads no
 * Node built-in).
 */
import { Effect } from "effect"
import { cutText } from "../../cut-text.ts"
import { lineDiff } from "./lineDiff.ts"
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
import {
  type DiffCount,
  type DiffEntry,
  GitClient,
  type StatusEntry,
} from "../../services/GitClient.ts"
import { joinedPath } from "../boilerplate/formSpec.ts"
import { commitsAheadOfBase } from "../git/operations.ts"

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
  /** git lists it as `??`: no commit and no index entry has it, so git's diff against the commit has no counts for it. */
  readonly untracked: boolean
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
    const file = { path: folder ? at.slice(0, -1) : at, folder, untracked: status === "??" }
    if (!/^[RC]/.test(status)) return [{ ...file, change: changeOf(status) }]
    const created = { ...file, change: "created" as const }
    return status.startsWith("R") && origPath !== undefined
      ? [created, { path: origPath, change: "deleted", folder: false, untracked: false }]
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
      const at = joinedPath(folder, file.path)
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
 * Every changed file of the repository at `folder`, as git lists them: in
 * path order, each path once, a folder that is a repository of its own among
 * them as one entry (`Listed.folder`).
 */
const listChanges = (
  folder: string,
): Effect.Effect<ReadonlyArray<Listed>, RepositoryUnreadable, GitClient> =>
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
    return [...listedOf(status)].sort(byPath).filter(({ path: at }) => {
      if (seen.has(at)) return false
      seen.add(at)
      return true
    })
  })

/**
 * The first `LIMITS.maxRepositoryChanges` of `listed`, read in that order:
 * each with its line diff of its committed version and the one on disk. A
 * file whose lines would take the answer past `LIMITS.maxRepositoryDiffChars`
 * goes without them (`Skipped`), so a later, smaller one may still have
 * its lines.
 */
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

/**
 * The changed files of the repository at `folder`, its top folder,
 * absolute, as `GetRepositoryChanges` gives them: the first
 * `LIMITS.maxRepositoryChanges` in path order, read in that order, as
 * `readListed` reads them.
 */
export const readRepositoryChanges = (
  folder: string,
): Effect.Effect<RepositoryChanges, RepositoryUnreadable, FileSystem | GitClient> =>
  Effect.gen(function* () {
    const listed = yield* listChanges(folder)
    const files = yield* readListed(folder, listed)
    return { folder, files, total: listed.length }
  })

/** The most nested repositories a summary names, and the most characters it keeps of each path. */
export const MAX_NESTED_LISTED = 20
export const MAX_NESTED_PATH_CHARS = 255

/**
 * What a repository's changes come to, for the summary of what a pull
 * request would commit: the Changed files tab's numbers, and the commits
 * the branch already has.
 */
export interface RepositoryChangeSummary {
  /** The files the commit would carry: every changed file, past the bound too, a repository of its own left out (the run skips it). */
  readonly files: number
  /** How many of them `additions` and `deletions` count the lines of: the first `LIMITS.maxRepositoryChanges`, in path order. */
  readonly counted: number
  readonly additions: number
  readonly deletions: number
  /** The first `MAX_NESTED_LISTED` folders that are repositories of their own, in path order, each cut to `MAX_NESTED_PATH_CHARS` characters. */
  readonly nested: ReadonlyArray<string>
  /** How many such folders there are, whether `nested` names them or not. */
  readonly nestedCount: number
  /** The commits `HEAD` has that the base branch doesn't: none when git can't tell, and none without a base. */
  readonly ahead: number
}

/**
 * The most bytes of one untracked file the summary reads to count its lines,
 * and of all the files it reads together in one answer: it counts the lines
 * of the first files in path order and says how many (`counted`) when the
 * next would pass either. A file git has counts for is not read. 32 MiB in
 * all is about 0.03 seconds of counting line breaks, asked every few
 * seconds.
 */
export const MAX_COUNTED_FILE_BYTES = 8 * 1024 * 1024
export const MAX_COUNTED_BYTES = 32 * 1024 * 1024

/** `path`, cut to `MAX_NESTED_PATH_CHARS` characters with `…` as the last when it was cut. */
const cutPath = (path: string): string =>
  path.length <= MAX_NESTED_PATH_CHARS ? path : `${cutText(path, MAX_NESTED_PATH_CHARS - 1)}…`

/**
 * git's line counts of `paths`, tracked files that changed, by path: one
 * git that counts them, reading the text of none, or, should that fail (a
 * blobless clone that can't fetch one file's committed version), one git
 * for each path, so only a path git can't count goes without.
 */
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

/**
 * The lines `file` adds and deletes: git's own counts for a file it has
 * counts for, which is any tracked file that changed (none for a binary
 * file, which git counts with `-`), else, for a file created that git has
 * no counts for (an untracked one), its lines read from the file. Any other
 * file, one git could not count, has none.
 */
const linesOf = (folder: string, file: Listed, stat: DiffCount | undefined) =>
  Effect.gen(function* () {
    if (stat !== undefined) return { additions: stat.additions, deletions: stat.deletions }
    if (file.change !== "created") return { additions: 0, deletions: 0 }
    const { additions, deletions } = yield* diffOf(
      folder,
      file,
      undefined,
      LIMITS.maxRepositoryDiffChars,
    )
    return { additions, deletions }
  })

/**
 * What the changes of the repository at `folder` come to: the first
 * `LIMITS.maxRepositoryChanges` files, in path order, have their lines
 * counted, a tracked file's as git counts them (`GitClient.diffCounts`, one
 * git for all of them: no file's text is read or diffed here, so 500 files
 * of any size cost what git costs), an untracked file's from the file as
 * `readRepositoryChanges` reads it. The commits ahead of `base` are counted
 * as the run decides whether there is anything to commit
 * (`commitsAheadOfBase`); with no `base`, or when git can't count them, none.
 */
export const repositoryChangeSummary = (
  folder: string,
  base: string | undefined,
): Effect.Effect<RepositoryChangeSummary, RepositoryUnreadable, FileSystem | GitClient> =>
  Effect.gen(function* () {
    const listed = yield* listChanges(folder)
    const shown = listed.slice(0, LIMITS.maxRepositoryChanges).filter((file) => !file.folder)
    const tracked = shown.filter((file) => !file.untracked)
    const counts =
      tracked.length === 0
        ? new Map<string, DiffCount>()
        : yield* countsOf(
            folder,
            tracked.map((file) => file.path),
          )
    const lines = yield* Effect.forEach(shown, (file) =>
      linesOf(folder, file, counts.get(file.path)),
    )
    const nested = listed.filter((file) => file.folder).map((file) => file.path)
    const ahead = base === undefined ? 0 : yield* commitsAheadOfBase(folder, base)
    return {
      files: listed.length - nested.length,
      counted: shown.length,
      additions: lines.reduce((total, each) => total + each.additions, 0),
      deletions: lines.reduce((total, each) => total + each.deletions, 0),
      nested: nested.slice(0, MAX_NESTED_LISTED).map(cutPath),
      nestedCount: nested.length,
      ahead: Number.isInteger(ahead) && ahead >= 0 ? ahead : 0,
    }
  })
