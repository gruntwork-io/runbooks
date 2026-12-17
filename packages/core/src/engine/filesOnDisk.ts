import { createHash } from "node:crypto"
import { Schema } from "effect"
import { RunbookPath } from "@runbooks/blocks-core/contract"
import { ContentHash } from "../document/contentHash.ts"
import type { FileFact } from "../document/files.ts"
import { fileProblem } from "../document/parse.ts"
import { saidPath } from "../domain/boilerplate/said.ts"
import { diffHunks } from "../domain/files/lineDiff.ts"
import {
  type DiffHunk,
  type DiffLine,
  type FileOnDisk,
  type FilesOnDisk,
  LIMITS,
} from "./protocol.ts"

const toPath = Schema.decodeSync(RunbookPath)
const toHash = Schema.decodeSync(ContentHash)

export function sameFact(a: FileFact | undefined, b: FileFact | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  if (a._tag === "Found" || b._tag === "Found")
    return a._tag === "Found" && b._tag === "Found" && a.hash === b.hash
  return JSON.stringify(a) === JSON.stringify(b)
}

export const sameFiles = (
  a: ReadonlyMap<RunbookPath, FileFact>,
  b: ReadonlyMap<RunbookPath, FileFact>,
): boolean =>
  a.size === b.size && Array.from(a).every(([named, fact]) => sameFact(fact, b.get(named)))

const textsOf = (fact: FileFact | undefined): ReadonlyMap<string, string> =>
  new Map(fact?._tag === "Found" ? fact.texts.map(({ path, text }) => [path, text]) : [])

function changesAt(
  named: RunbookPath,
  held: FileFact | undefined,
  disk: FileFact,
): ReadonlyArray<FileOnDisk> {
  switch (disk._tag) {
    case "Found":
    case "Missing": {
      const before = textsOf(held)
      const after = textsOf(disk)
      const paths = Array.from(new Set([...before.keys(), ...after.keys()])).sort()
      const changes = paths.flatMap((path): ReadonlyArray<FileOnDisk> => {
        const was = before.get(path)
        const now = after.get(path)
        if (was === now) return []
        return [
          {
            _tag: "Changed",
            path: toPath(path),
            change: was === undefined ? "created" : now === undefined ? "deleted" : "modified",
            hunks: diffHunks(was ?? "", now ?? ""),
          },
        ]
      })
      return changes.length === 0 && disk._tag === "Found"
        ? [{ _tag: "Changed", path: named, change: "modified", hunks: [] }]
        : changes
    }
    case "Outside":
    case "GitFolder":
    case "NotAFile":
    case "Unreadable":
    case "OverLimit":
      return [
        {
          _tag: "Unreadable",
          path: named,
          reason: `${saidPath(named)}${fileProblem(named, disk)}`,
        },
      ]
  }
}

function bounded(files: ReadonlyArray<FileOnDisk>): {
  readonly files: ReadonlyArray<FileOnDisk>
  readonly truncated: boolean
} {
  let left = LIMITS.maxDiffChars
  const kept: FileOnDisk[] = []
  for (const file of files) {
    const own = file.path.length + (file._tag === "Unreadable" ? file.reason.length : 0)
    if (own > left) return { files: kept, truncated: true }
    left -= own
    if (file._tag === "Unreadable") {
      kept.push(file)
      continue
    }
    const hunks: DiffHunk[] = []
    for (const hunk of file.hunks) {
      const lines: DiffLine[] = []
      for (const line of hunk.lines) {
        const cost = line.text.length + 1
        if (cost > left) {
          const [first, ...rest] = lines
          if (first !== undefined) hunks.push({ ...hunk, lines: [first, ...rest] })
          kept.push({ ...file, hunks })
          return { files: kept, truncated: true }
        }
        left -= cost
        lines.push(line)
      }
      hunks.push(hunk)
    }
    kept.push(file)
  }
  return { files: kept, truncated: false }
}

export function filesOnDiskOf(
  paths: ReadonlyArray<RunbookPath>,
  held: ReadonlyMap<RunbookPath, FileFact>,
  disk: ReadonlyMap<RunbookPath, FileFact>,
): FilesOnDisk | undefined {
  const changes = paths.flatMap((path) => {
    const now = disk.get(path)
    const was = held.get(path)
    return now === undefined || sameFact(was, now) ? [] : changesAt(path, was, now)
  })
  const sorted = [...changes].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const { files, truncated } = bounded(sorted)
  const [first, ...rest] = files
  if (first === undefined) return undefined
  const onDisk = paths.map((path) => {
    const fact = disk.get(path) ?? held.get(path)
    return [path, fact?._tag === "Found" ? fact.hash : (fact ?? null)]
  })
  return {
    hash: toHash(`sha256:${createHash("sha256").update(JSON.stringify(onDisk)).digest("hex")}`),
    files: [first, ...rest],
    ...(truncated ? { truncated: true as const } : {}),
  }
}
