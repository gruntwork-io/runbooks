import { createHash } from "node:crypto"
import { Redacted, Schema } from "effect"
import type { TaskError, TaskReads } from "@runbooks/blocks-core/contract"
import type { NextFilesRead, Owned } from "../domain/files/nextFiles.ts"
import { LIMITS, NextFilesVersion } from "./protocol.ts"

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

/** Differs once a value or an output the render reads changes; the runbook's own text and files are not in it. */
export const readsKey = (reads: TaskReads): string =>
  createHash("sha256")
    .update(JSON.stringify(setBySomeone(reads)))
    .digest("hex")

/** Past this many files left, the rest are forgotten: they stay in the output folder, listed no more. */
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
