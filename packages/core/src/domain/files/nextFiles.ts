/**
 * A task's next files (`NextFiles`): what a run that writes the files a
 * render gave (`TaskBlock.renderOutput` in the block contract) would add,
 * change and remove in its output folder, against what is there now, and
 * which of them a person changed since the block last wrote them
 * (`edited`). The engine renders into a folder of its own, then reads that
 * folder and the output folder here; a read writes nothing.
 *
 * Bounded: the render's files (`LIMITS.maxRenderedFiles`), the bytes of a
 * file whose lines are diffed (`LIMITS.maxNextFileBytes`), the files listed
 * (`LIMITS.maxNextFiles`), the lines listed of one file
 * (`LIMITS.maxNextFileLines`, the rest counted as `more`) and of all
 * (`LIMITS.maxNextFilesLines`), and the characters of those lines
 * (`LIMITS.maxNextFilesChars`). A file past the bytes is still compared, by
 * its hash, read a chunk at a time, so a run never writes over one the
 * diff called the same.
 */
import { createHash } from "node:crypto"
import path from "node:path"
import { Effect, Stream } from "effect"
import { TaskFailed } from "@runbooks/blocks-core/contract"
import { lineDiffHead } from "./lineDiff.ts"
import { type DiffLine, LIMITS, type NextFile, type NextFileDiff } from "../../engine/protocol.ts"
import { FileSystem } from "../../services/FileSystem.ts"
import { sameAsWritten } from "./sameFile.ts"

/**
 * The files a task's runs wrote into its output folder and have not
 * removed since, each by its path there with `/` between its folders, with
 * the hash of the bytes a run last wrote there (`Side`'s `hash`): what a
 * read tells a person's edit by.
 */
export type Owned = ReadonlyMap<string, string>

/** What one read of the render and the output folder found. */
export interface NextFilesRead {
  /**
   * Each file the run would add, change or remove, in path order: the
   * first `LIMITS.maxNextFiles`.
   */
  readonly files: ReadonlyArray<NextFile>
  /** How many files it would add, change or remove: all of them. */
  readonly total: number
  /**
   * Each file the render gives that is not in the output folder as the run
   * would write it, by its path there, in path order: what the run writes,
   * created or changed. Every one `total` counts, not only those `files`
   * lists.
   */
  readonly writes: ReadonlyArray<string>
  /**
   * Each file of `owned` the render no longer gives that is a file in the
   * output folder now, by its path there, in path order: what the run
   * removes. One that is a folder now, or leads out of the folder, or
   * can't be read, stays, and is not listed.
   */
  readonly removed: ReadonlyArray<string>
  /**
   * Each of `writes` and `removed` that is in the output folder now, but
   * not as `owned` has it, in path order: a person changed it since the
   * block last wrote it, or the block never wrote it, or it can't be read.
   * The run writes over or removes each only when a person accepts it.
   */
  readonly edited: ReadonlyArray<string>
  /**
   * Each file the render gave, by its path, with the hash of its bytes:
   * what the block owns of it once a run wrote it.
   */
  readonly rendered: Owned
  /**
   * What the read found in the output folder, as a hash of each file it
   * read there: two reads with the same found every file as the other did.
   */
  readonly disk: string
}

/** One side of a file: the render's, or the output folder's. */
type Side =
  | { readonly _tag: "Absent" }
  | { readonly _tag: "Unreadable"; readonly reason: string }
  | {
      readonly _tag: "Read"
      /** The hash of all its bytes. */
      readonly hash: string
      /** Its bytes when there are at most `LIMITS.maxNextFileBytes` of them. */
      readonly bytes: Buffer | undefined
    }

/** Code unit order, the same on every system. */
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/**
 * The file at `at`, which must stay in `folder`: its hash, read a chunk at
 * a time, and its bytes up to `LIMITS.maxNextFileBytes`. A link is
 * followed only inside `folder`, and nothing but a regular file is read,
 * so a named pipe never holds the read.
 */
const sideOf = (folder: string, at: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const stat = yield* fs.stat(at)
    if (!stat.isFile) return { _tag: "Unreadable", reason: "It is not a file." } as const
    if (!(yield* fs.isContainedInReal(at, folder)))
      return { _tag: "Unreadable", reason: "It leads outside its folder." } as const
    const hash = createHash("sha256")
    const kept: Uint8Array[] = []
    let read = 0
    if (stat.size > 0)
      yield* fs.readFileRange(at, 0, stat.size - 1).pipe(
        Stream.runForEach((chunk) =>
          Effect.sync(() => {
            hash.update(chunk)
            read += chunk.length
            if (read <= LIMITS.maxNextFileBytes) kept.push(chunk)
          }),
        ),
      )
    return {
      _tag: "Read",
      hash: hash.digest("hex"),
      bytes: read <= LIMITS.maxNextFileBytes ? Buffer.concat(kept) : undefined,
    } as const
  }).pipe(
    Effect.catchTags({
      FileNotFoundError: () => Effect.succeed<Side>({ _tag: "Absent" }),
      FileReadError: () =>
        Effect.succeed<Side>({ _tag: "Unreadable", reason: "It could not be read." }),
    }),
  )

/** What the digest of the output folder notes of a file there. */
const noted = (side: Side): string =>
  side._tag === "Read" ? side.hash : side._tag === "Absent" ? "absent" : `unreadable ${side.reason}`

/** Whether a run that writes `rendered` over `disk` changes it. */
const differs = (rendered: Side, disk: Side): boolean =>
  !(rendered._tag === "Read" && disk._tag === "Read" && rendered.hash === disk.hash)

/** What `LIMITS.maxNextFilesChars` counts of a diff's lines: each line's text and its ending. */
const linesChars = (lines: ReadonlyArray<DiffLine>): number =>
  lines.reduce((chars, line) => chars + line.text.length + 1, 0)

// `ignoreBOM` keeps a byte order mark in the text, as a line the diff shows.
const strictDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

/**
 * The text of a side whose lines can be diffed, or the diff that says why
 * not: a NUL in its bytes, or bytes that are not UTF-8, make it binary, as
 * a runbook's file that is not text is (`FileText.notText`), so no line is
 * shown with a character the file doesn't hold.
 */
const textOf = (side: Side): string | NextFileDiff => {
  if (side._tag === "Absent") return ""
  if (side._tag === "Unreadable") return { _tag: "Unreadable", reason: side.reason }
  if (side.bytes === undefined) return { _tag: "TooLarge" }
  if (side.bytes.includes(0)) return { _tag: "Binary" }
  try {
    return strictDecoder.decode(side.bytes)
  } catch {
    return { _tag: "Binary" }
  }
}

/** What is left of the answer's bounds for the lines of the files after the ones listed. */
interface Room {
  readonly chars: number
  readonly lines: number
}

/**
 * A changed file's diff and counts, its lines if they fit `room`: the
 * first `LIMITS.maxNextFileLines` of them, and how many more there are.
 * The counts are of every line.
 */
const diffOf = (rendered: Side, disk: Side, room: Room) => {
  const before = textOf(disk)
  const after = textOf(rendered)
  // The output folder's side says why first: it is the one a person may change.
  if (typeof before !== "string") return { diff: before, additions: 0, deletions: 0 }
  if (typeof after !== "string") return { diff: after, additions: 0, deletions: 0 }
  const { lines, total, additions, deletions } = lineDiffHead(
    before,
    after,
    LIMITS.maxNextFileLines,
  )
  const more = total - lines.length
  return {
    diff:
      lines.length > room.lines || linesChars(lines) > room.chars
        ? ({ _tag: "Skipped" } as const)
        : more === 0
          ? ({ _tag: "Lines", lines } as const)
          : ({ _tag: "Lines", lines, more } as const),
    additions,
    deletions,
  }
}

/** The files the render gave in `rendered`, by their path there with `/`, in path order. */
const renderedFiles = (rendered: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const found: string[] = []
    yield* fs.walk(rendered).pipe(
      Stream.mapError(
        () => new TaskFailed({ message: "Runbooks could not read the files it rendered." }),
      ),
      Stream.runForEach((entry) =>
        // A link the render gave is not written, as the run says.
        !entry.isFile
          ? Effect.void
          : found.length < LIMITS.maxRenderedFiles
            ? Effect.sync(() => found.push(entry.relativePath.split(path.sep).join("/")))
            : Effect.fail(
                new TaskFailed({
                  message: `The render gave more than ${LIMITS.maxRenderedFiles} files, more than Runbooks writes in one run.`,
                }),
              ),
      ),
    )
    return found.sort(byCodeUnit)
  })

/**
 * Whether the file on `disk` is not as the block last wrote it, by
 * `owned`'s hash of it: a person changed it, or the block never wrote it,
 * or it can't be read. A file the render gives under other letters than
 * the one the block wrote, where the file system ignores case, counts as
 * one the block never wrote.
 */
const editedOn = (owned: Owned, at: string, disk: Side): boolean =>
  disk._tag !== "Absent" && !(disk._tag === "Read" && owned.get(at) === disk.hash)

/**
 * What a run that writes the files in `rendered`, a folder of the engine's
 * own, into `output`, and removes each of `owned` the render no longer
 * gives, would change there now, and which of those a person changed
 * since the block wrote them (`edited`). `owned` names the files the
 * block's runs wrote there, by their path in `output` with `/`, and what
 * they wrote. A file whose lines would take the read past
 * `LIMITS.maxNextFilesLines` or `LIMITS.maxNextFilesChars` goes without
 * them (`Skipped`), so a later, smaller one may still have its lines.
 */
export const readNextFiles = (
  rendered: string,
  output: string,
  owned: Owned,
): Effect.Effect<NextFilesRead, TaskFailed, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const written = yield* renderedFiles(rendered)
    const given = new Set(written)
    const previous = Array.from(owned.keys())
    const inOutput = (at: string) => path.join(output, ...at.split("/"))
    // A file the render no longer gives under its old name, that it gives under another: the same file where the file system ignores case.
    const renamed = yield* sameAsWritten(
      fs,
      previous.filter((at) => !given.has(at)).map(inOutput),
      written.map(inOutput),
    )
    const gone = previous
      .filter((at) => !given.has(at) && !renamed.has(inOutput(at)))
      .sort(byCodeUnit)
    const files: NextFile[] = []
    const writes: string[] = []
    const removed: string[] = []
    const edited: string[] = []
    const hashes = new Map<string, string>()
    const digest = createHash("sha256")
    let total = 0
    let chars = 0
    let lines = 0
    const list = (
      at: string,
      change: NextFile["change"],
      rendering: Side,
      disk: Side,
      changed: boolean,
    ) => {
      total++
      if (changed) edited.push(at)
      if (files.length >= LIMITS.maxNextFiles) return
      const read = diffOf(rendering, disk, {
        chars: LIMITS.maxNextFilesChars - chars,
        lines: LIMITS.maxNextFilesLines - lines,
      })
      if (read.diff._tag === "Lines") {
        chars += linesChars(read.diff.lines)
        lines += read.diff.lines.length
      }
      files.push({ path: at, change, ...read, ...(changed ? { edited: true as const } : {}) })
    }
    // In path order across both lists, so the first `maxNextFiles` are the first by path.
    const all = [
      ...written.map((at) => ({ at, gives: true })),
      ...gone.map((at) => ({ at, gives: false })),
    ].sort((a, b) => byCodeUnit(a.at, b.at))
    for (const { at, gives } of all) {
      const disk = yield* sideOf(output, inOutput(at))
      digest.update(`${at}\0${noted(disk)}\n`)
      if (!gives) {
        // Only a file it can read there: never a folder, nor one through a link that leads out.
        if (disk._tag !== "Read") continue
        removed.push(at)
        list(at, "deleted", { _tag: "Absent" }, disk, editedOn(owned, at, disk))
        continue
      }
      const rendering = yield* sideOf(rendered, path.join(rendered, ...at.split("/")))
      if (rendering._tag === "Read") hashes.set(at, rendering.hash)
      if (!differs(rendering, disk)) continue
      writes.push(at)
      list(
        at,
        disk._tag === "Absent" ? "created" : "modified",
        rendering,
        disk,
        editedOn(owned, at, disk),
      )
    }
    return {
      files,
      total,
      writes,
      removed,
      edited,
      rendered: hashes,
      disk: digest.digest("hex"),
    }
  })
