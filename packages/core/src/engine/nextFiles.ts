import { createHash } from "node:crypto"
import path from "node:path"
import { Redacted, Schema } from "effect"
import type { TaskError, TaskReads } from "@runbooks/blocks-core/contract"
import { type FileChange, NextFilesVersion } from "./protocol.ts"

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

/** It covers values in clear, so it is kept as a digest, never as text that holds one. */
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

const inside = (output: string, at: string): ReadonlyArray<string> => {
  const relative = path.relative(output, at)
  return relative === "" || relative.startsWith("..") || path.isAbsolute(relative)
    ? []
    : [relative.split(path.sep).join("/")]
}

export const writtenIn = (
  output: string,
  files: ReadonlyMap<string, FileChange["change"]>,
): ReadonlyArray<string> =>
  Array.from(files).flatMap(([at, change]) => (change === "deleted" ? [] : inside(output, at)))

export const touchedIn = (
  output: string,
  files: ReadonlyMap<string, FileChange["change"]>,
): ReadonlyArray<string> => Array.from(files.keys()).flatMap((at) => inside(output, at))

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
