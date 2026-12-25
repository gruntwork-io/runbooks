import { createHash } from "node:crypto"
import nodePath from "node:path"
import { Effect, Redacted, Schema } from "effect"
import type { TaskError, TaskReads } from "@runbooks/blocks-core/contract"
import {
  NO_FILE_HASH,
  type NextFilesRead,
  type Owned,
  type Sides,
} from "../domain/files/nextFiles.ts"
import { bugInRunbooks } from "../errors/bug.ts"
import { type EditedFiles, LIMITS, NextFilesVersion } from "./protocol.ts"
import type { ReadsChanged } from "./session.ts"

const toVersion = Schema.decodeSync(NextFilesVersion)

export const newNextFilesVersion = (): NextFilesVersion =>
  toVersion(
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join(""),
  )

export interface RenderOf {
  readonly block: string
  readonly props: unknown
  readonly reads: TaskReads
  readonly paths: unknown
  readonly repository: unknown
  readonly run: string
}

const setBySomeone = (reads: TaskReads) => [
  Array.from(reads.values, ([name, value]) => [name, Redacted.value(value)]),
  Array.from(reads.outputs, ([id, outputs]) => [
    id,
    Array.from(outputs, ([key, value]) => [key, Redacted.value(value)]),
  ]),
]

export const renderKey = ({ block, props, reads, paths, repository, run }: RenderOf): string =>
  createHash("sha256")
    .update(
      JSON.stringify([
        block,
        props,
        ...setBySomeone(reads),
        Array.from(reads.files),
        paths,
        repository,
        run,
      ]),
    )
    .digest("hex")

export const readsKey = (reads: TaskReads): string =>
  createHash("sha256")
    .update(JSON.stringify(setBySomeone(reads)))
    .digest("hex")

export const withoutPerson = (changed: ReadsChanged | undefined): ReadsChanged | undefined =>
  changed?.by.has("person") === true
    ? { ...changed, by: new Set([...changed.by].filter((by) => by !== "person")) }
    : changed

const MAX_LEFT_REMOVALS = LIMITS.maxRenderedFiles

export const ownedAfter = (owned: Owned, read: NextFilesRead, left: ReadonlySet<string>): Owned => {
  const after = new Map<string, string>()
  for (const [at, hash] of read.rendered) {
    const had = owned.get(at)
    if (!left.has(at)) after.set(at, hash)
    else if (had !== undefined) after.set(at, had)
  }
  for (const at of read.removed.filter((gone) => left.has(gone)).slice(0, MAX_LEFT_REMOVALS)) {
    const had = owned.get(at)
    if (had !== undefined) after.set(at, had)
  }
  return after
}

export type Keeps = ReadonlyMap<string, Sides>

export const NOTHING_KEPT: Keeps = new Map()

const sameSides = (a: Sides | undefined, b: Sides | undefined): boolean =>
  a !== undefined && b !== undefined && a.rendered === b.rendered && a.disk === b.disk

export const keptIn = (read: NextFilesRead, kept: Keeps): ReadonlySet<string> =>
  new Set(read.edited.filter((at) => sameSides(kept.get(at), read.sides.get(at))))

export const keptBy = (
  read: NextFilesRead,
  kept: Keeps,
  policy: EditedFiles,
  adding: ReadonlySet<string> = new Set(),
): Keeps => {
  const keeping = keptIn(read, kept)
  const now = new Map<string, Sides>()
  for (const at of read.edited) {
    const sides = read.sides.get(at)
    if (sides !== undefined && (policy === "mine" || keeping.has(at) || adding.has(at)))
      now.set(at, sides)
  }
  return now
}

export const sameKeeps = (a: Keeps, b: Keeps): boolean =>
  a.size === b.size && Array.from(a).every(([at, sides]) => sameSides(sides, b.get(at)))

export const keptAfter = (kept: Keeps, left: ReadonlySet<string>): Keeps =>
  new Map(Array.from(kept).filter(([at]) => left.has(at)))

export const leftBy = (
  read: NextFilesRead,
  keeping: ReadonlySet<string>,
  policy: EditedFiles,
): ReadonlySet<string> =>
  new Set(read.edited.filter((at) => policy !== "template" || keeping.has(at)))

const waitingWhere = (
  read: NextFilesRead,
  keeping: ReadonlySet<string>,
  wanted: (at: string, sides: Sides) => boolean,
): Keeps =>
  new Map(
    read.edited.flatMap((at) => {
      const sides = read.sides.get(at)
      return sides !== undefined && !keeping.has(at) && wanted(at, sides)
        ? [[at, sides] as const]
        : []
    }),
  )

export const heldBy = (read: NextFilesRead, held: Keeps, keeping: ReadonlySet<string>): Keeps =>
  waitingWhere(read, keeping, (at, sides) => sameSides(held.get(at), sides))

export const heldLeft = (
  read: NextFilesRead,
  left: ReadonlySet<string>,
  keeping: ReadonlySet<string>,
): Keeps => waitingWhere(read, keeping, (at) => left.has(at))

export const leftExcept = (read: NextFilesRead, named: ReadonlySet<string>): ReadonlySet<string> =>
  new Set([...read.writes, ...read.removed].filter((at) => !named.has(at)))

export const writesBeyond = (read: NextFilesRead, left: ReadonlySet<string>): boolean =>
  [...read.writes, ...read.removed].some((at) => !left.has(at))

export const renderFailure = (error: TaskError): string => {
  switch (error._tag) {
    case "TaskFailed":
    case "PathOutsideRoot":
    case "PropError":
      return error.message
    case "TaskTimedOut":
      return `It took longer than ${error.afterMillis} ms.`
    case "TaskCancelled":
      return "It was stopped."
    case "TaskBlocked":
      return `It waits for ${error.by.join(", ")}.`
  }
}

export interface Owning {
  readonly output: string
  readonly files: Owned
  readonly cut?: true
  readonly kept: Keeps
}

export type Written = Owning | { readonly seeded: ReadonlyArray<string>; readonly cut?: true }

export const NOTHING_OWNED: Owned = new Map()

export const placeIn = (folder: string, file: string): string | undefined => {
  const relative = nodePath.relative(folder, file)
  return relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${nodePath.sep}`) ||
    nodePath.isAbsolute(relative)
    ? undefined
    : relative.split(nodePath.sep).join("/")
}

export const ownedIn = (written: Written | undefined, output: string): Owned => {
  if (written === undefined) return NOTHING_OWNED
  if ("seeded" in written)
    return new Map(
      written.seeded.flatMap((file) => {
        const at = placeIn(output, file)
        return at === undefined ? [] : [[at, NO_FILE_HASH] as const]
      }),
    )
  return written.output === output ? written.files : NOTHING_OWNED
}

export const writtenIn = (written: Written | undefined, output: string) =>
  written !== undefined && "output" in written && written.output === output ? written : undefined

export const keepsIn = (written: Written | undefined, output: string): Keeps =>
  writtenIn(written, output)?.kept ?? NOTHING_KEPT

export const wasCut = (written: Written | undefined, output: string): boolean =>
  (written !== undefined && "seeded" in written ? written : writtenIn(written, output))?.cut ===
  true

export const cutIn = (written: Written | undefined, output: string): { readonly cut?: true } =>
  wasCut(written, output) ? { cut: true } : {}

export const outputOf = (paths: Readonly<Record<string, string>>): Effect.Effect<string> => {
  const output = paths["output"]
  return output === undefined
    ? bugInRunbooks("a task that renders its output names no `output` path")
    : Effect.succeed(output)
}
