/**
 * What the session's render of a task's next files (`ShownView.nextFiles`,
 * `GetNextFiles`) is keyed and versioned by, and the words for a render
 * that failed. Pure: the session renders and reads, through its runner.
 */
import { createHash } from "node:crypto"
import path from "node:path"
import { Redacted, Schema } from "effect"
import type { TaskError, TaskReads } from "@runbooks/blocks-core/contract"
import { type FileChange, NextFilesVersion } from "./protocol.ts"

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
        Array.from(reads.values, ([name, value]) => [name, Redacted.value(value)]),
        Array.from(reads.outputs, ([id, outputs]) => [
          id,
          Array.from(outputs, ([key, value]) => [key, Redacted.value(value)]),
        ]),
        Array.from(reads.files),
        paths,
        repository,
        run,
      ]),
    )
    .digest("hex")

/** `at` inside `output`, by its path there with `/` between its folders: none outside it. */
const inside = (output: string, at: string): ReadonlyArray<string> => {
  const relative = path.relative(output, at)
  return relative === "" || relative.startsWith("..") || path.isAbsolute(relative)
    ? []
    : [relative.split(path.sep).join("/")]
}

/**
 * Each file a run wrote, created or changed, inside `output`, by its path
 * there with `/` between its folders: what its next run removes once the
 * render no longer gives it.
 */
export const writtenIn = (
  output: string,
  files: ReadonlyMap<string, FileChange["change"]>,
): ReadonlyArray<string> =>
  Array.from(files).flatMap(([at, change]) => (change === "deleted" ? [] : inside(output, at)))

/**
 * Each file a run touched, created, changed or deleted, inside `output`, by
 * its path there with `/`: what a digest of what it wrote covers.
 */
export const touchedIn = (
  output: string,
  files: ReadonlyMap<string, FileChange["change"]>,
): ReadonlyArray<string> => Array.from(files.keys()).flatMap((at) => inside(output, at))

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
