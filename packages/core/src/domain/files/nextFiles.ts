import { createHash } from "node:crypto"
import path from "node:path"
import { Effect, Option, Order, Stream } from "effect"
import { TaskFailed } from "@runbooks/blocks-core/contract"
import { lineDiffHead } from "./lineDiff.ts"
import { type DiffLine, NEXT_FILE_UNREADABLE, type NextFile, type NextFileDiff } from "./shapes.ts"
import { LIMITS } from "../../limits.ts"
import { FileSystem } from "../../services/FileSystem.ts"
import { sameAsWritten } from "./sameFile.ts"
import { isPermissionDenied } from "./writeRendered.ts"

export type Owned = ReadonlyMap<string, string>

export const NO_FILE_HASH = "0".repeat(64)

/** What a person's file and the template's render of it were, as a keep is checked against. */
export interface Sides {
  readonly rendered: string
  readonly disk: string
}

export interface NextFilesRead {
  readonly files: ReadonlyArray<NextFile>
  readonly total: number
  readonly writes: ReadonlyArray<string>
  readonly removed: ReadonlyArray<string>
  readonly edited: ReadonlyArray<string>
  readonly sides: ReadonlyMap<string, Sides>
  readonly rendered: Owned
  readonly disk: string
}

type UnreadableReason = Extract<NextFileDiff, { readonly _tag: "Unreadable" }>["reason"]

type Side =
  | { readonly _tag: "Absent" }
  | { readonly _tag: "Unreadable"; readonly reason: UnreadableReason }
  | {
      readonly _tag: "Read"
      readonly hash: string
      readonly bytes: Buffer | undefined
    }

const fileInTheWay = (folder: string, at: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    for (let up = path.dirname(at); up.length >= folder.length; up = path.dirname(up)) {
      const found = yield* Effect.option(fs.stat(up))
      if (Option.isSome(found)) return !found.value.isDirectory
    }
    return false
  })

const sideOf = (folder: string, at: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const stat = yield* fs.stat(at)
    if (!stat.isFile) return { _tag: "Unreadable", reason: NEXT_FILE_UNREADABLE.notAFile } as const
    if (!(yield* fs.isContainedInReal(at, folder)))
      return { _tag: "Unreadable", reason: NEXT_FILE_UNREADABLE.outsideItsFolder } as const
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
      FileNotFoundError: () =>
        Effect.map(fileInTheWay(folder, at), (blocked): Side =>
          blocked
            ? { _tag: "Unreadable", reason: NEXT_FILE_UNREADABLE.notRead }
            : { _tag: "Absent" },
        ),
      FileReadError: (error) =>
        Effect.succeed<Side>({
          _tag: "Unreadable",
          reason: isPermissionDenied(error.cause)
            ? NEXT_FILE_UNREADABLE.permissionDenied
            : NEXT_FILE_UNREADABLE.notRead,
        }),
    }),
  )

const noted = (side: Side): string =>
  side._tag === "Read" ? side.hash : side._tag === "Absent" ? "absent" : `unreadable ${side.reason}`

const differs = (rendered: Side, disk: Side): boolean =>
  !(rendered._tag === "Read" && disk._tag === "Read" && rendered.hash === disk.hash)

const linesChars = (lines: ReadonlyArray<DiffLine>): number =>
  lines.reduce((chars, line) => chars + line.text.length + 1, 0)

// `ignoreBOM: true` keeps a byte order mark in the decoded text, so the diff shows it.
const strictDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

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

interface Room {
  readonly chars: number
  readonly lines: number
}

const diffOf = (rendered: Side, disk: Side, room: Room) => {
  const before = textOf(disk)
  const after = textOf(rendered)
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

const renderedFiles = (rendered: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const found: string[] = []
    yield* fs.walk(rendered).pipe(
      Stream.mapError(
        () => new TaskFailed({ message: "Runbooks could not read the files it rendered." }),
      ),
      Stream.runForEach((entry) =>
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
    return found.sort(Order.String)
  })

const editedOn = (
  owned: Owned,
  cut: boolean,
  at: string,
  disk: Side,
  folderExists: boolean,
): NextFile["edited"] => {
  if (disk._tag === "Absent") return folderExists && owned.has(at) ? "deleted" : undefined
  const hash = owned.get(at)
  if (hash === undefined) return cut ? "untracked" : "wasThere"
  if (hash === NO_FILE_HASH) return "untracked"
  return disk._tag === "Read" && hash === disk.hash ? undefined : "changed"
}

export const readNextFiles = (
  rendered: string,
  output: string,
  owned: Owned,
  cut = false,
): Effect.Effect<NextFilesRead, TaskFailed, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const written = yield* renderedFiles(rendered)
    const given = new Set(written)
    const previous = Array.from(owned.keys())
    const inOutput = (at: string) => path.join(output, ...at.split("/"))
    const renamed = yield* sameAsWritten(
      fs,
      previous.filter((at) => !given.has(at)).map(inOutput),
      written.map(inOutput),
    )
    const gone = previous
      .filter((at) => !given.has(at) && !renamed.has(inOutput(at)))
      .sort(Order.String)
    const files: NextFile[] = []
    const writes: string[] = []
    const removed: string[] = []
    const edited: string[] = []
    const sides = new Map<string, Sides>()
    const folderExists = yield* fs.exists(output)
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
      why: NextFile["edited"],
    ) => {
      total++
      if (why !== undefined) {
        edited.push(at)
        sides.set(at, { rendered: noted(rendering), disk: noted(disk) })
      }
      if (files.length >= LIMITS.maxNextFiles) return
      const read = diffOf(rendering, disk, {
        chars: LIMITS.maxNextFilesChars - chars,
        lines: LIMITS.maxNextFilesLines - lines,
      })
      if (read.diff._tag === "Lines") {
        chars += linesChars(read.diff.lines)
        lines += read.diff.lines.length
      }
      files.push({ path: at, change, ...read, ...(why === undefined ? {} : { edited: why }) })
    }
    const all = [
      ...written.map((at) => ({ at, gives: true })),
      ...gone.map((at) => ({ at, gives: false })),
    ].sort(Order.mapInput(Order.String, ({ at }) => at))
    for (const { at, gives } of all) {
      const disk = yield* sideOf(output, inOutput(at))
      digest.update(`${at}\0${noted(disk)}\n`)
      if (!gives) {
        if (disk._tag !== "Read") continue
        removed.push(at)
        list(at, "deleted", { _tag: "Absent" }, disk, editedOn(owned, cut, at, disk, folderExists))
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
        editedOn(owned, cut, at, disk, folderExists),
      )
    }
    return {
      files,
      total,
      writes,
      removed,
      edited,
      sides,
      rendered: hashes,
      disk: digest.digest("hex"),
    }
  })
