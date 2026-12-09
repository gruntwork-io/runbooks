/**
 * What the session's render of a task's next files (`ShownView.nextFiles`,
 * `GetNextFiles`) is keyed and versioned by, and the words for a render
 * that failed. Pure: the session renders and reads, through its runner.
 */
import { createHash } from "node:crypto"
import { Redacted, Schema } from "effect"
import type { TaskError, TaskReads } from "@runbooks/blocks-core/contract"
import type { NextFilesRead, Owned } from "../domain/files/nextFiles.ts"
import { LIMITS, NextFilesVersion } from "./protocol.ts"

const toVersion = Schema.decodeSync(NextFilesVersion)

/** A new version: 128 random bits, as 32 lowercase hex digits (`NextFilesVersion`). */
export const newNextFilesVersion = (): NextFilesVersion =>
  toVersion(
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join(""),
  )

/** What a render is made of, besides the template the block names: two renders with the same key render the same. */
export interface RenderOf {
  /** The block, by its tag and id, and its props as written. */
  readonly block: string
  readonly props: unknown
  readonly reads: TaskReads
  /** The paths the task names (`TaskBlock.paths`), and the repository its output may be in. */
  readonly paths: unknown
  readonly repository: unknown
  /** The run whose files the render's run would remove, when it no longer gives them. */
  readonly run: string
}

/** What a render reads that a person or an agent sets: its values, and the outputs it reads. */
const setBySomeone = (reads: TaskReads) => [
  Array.from(reads.values, ([name, value]) => [name, Redacted.value(value)]),
  Array.from(reads.outputs, ([id, outputs]) => [
    id,
    Array.from(outputs, ([key, value]) => [key, Redacted.value(value)]),
  ]),
]

/**
 * A digest of what a render is made of, values in clear among it, so it is
 * kept as no text that holds one: equal for two renders of the same.
 */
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

/**
 * A digest of what a render reads that a person or an agent sets, its
 * values and the outputs it reads, as `renderKey` keeps it: it differs
 * once one of them changes (the session's `ReadsChanged`). The runbook's
 * own text and files are not among it, which only a reload changes.
 */
export const readsKey = (reads: TaskReads): string =>
  createHash("sha256")
    .update(JSON.stringify(setBySomeone(reads)))
    .digest("hex")

/**
 * The most files a block keeps owning that its render no longer gives,
 * which a person changed, so a run left them (`ownedAfter`): past it, the
 * rest are forgotten, and stay in the output folder, listed no more.
 */
const MAX_LEFT_REMOVALS = LIMITS.maxRenderedFiles

/**
 * What a block owns in its output folder once a run wrote all of `read`
 * over what it owned (`owned`), leaving each of `left` as it was: each file
 * the render gave, at the hash the render had, but one left, which keeps
 * what `owned` had of it, if anything; and each file left that the run
 * would have removed, the first `MAX_LEFT_REMOVALS` of them. A file it
 * removed goes, and so does one the render no longer gives that the read
 * found gone, or not a file it can read.
 */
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

/** What a render that failed shows (`NextFilesState`'s `Failed`), as a run's failure says it. */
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
