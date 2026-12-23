import { Effect, Schema } from "effect"
import {
  type EngineClient,
  GeneratedFiles,
  type ReviewedFile,
  type SessionId,
} from "@runbooks/core/protocol"
import { POLL_MILLIS } from "@runbooks/ui/lookup"
import { catchUnlessInterrupted, failureLines } from "../defect.ts"
import type { Live, LiveStore } from "../live.ts"
import { within } from "./pendingText.ts"
import { makeRereadStore, type RereadStore } from "./reread.ts"
import { unmarked } from "./review.ts"

export type GeneratedRead =
  | { readonly _tag: "Reading" }
  | { readonly _tag: "Read"; readonly generated: GeneratedFiles }
  | { readonly _tag: "Failed"; readonly message: string; readonly had?: GeneratedCounts }

export interface GeneratedCounts {
  readonly files: number
  readonly unreviewed: number
  /** The folder holds more files than were read. */
  readonly more?: true
}

/** What is there, or what was as of the last good read. */
export const countsOf = (read: GeneratedRead): GeneratedCounts | undefined => {
  if (read._tag === "Failed") return read.had
  if (read._tag !== "Read" || read.generated.files.length === 0) return undefined
  const { files, truncated } = read.generated
  return {
    files: files.length,
    unreviewed: files.filter(({ review }) => review).length,
    ...(truncated === true ? { more: true } : {}),
  }
}

export const holdsFiles = (read: GeneratedRead): boolean => countsOf(read) !== undefined

const wroteInto = (blocks: Live["blocks"], folder: string): boolean =>
  Array.from(blocks.values()).some(
    (view) =>
      view.class === "task" &&
      view.files?.some(({ path }) => within(folder, path) !== undefined) === true,
  )

const sameGenerated = Schema.toEquivalence(GeneratedFiles)

const sameRead = (shown: GeneratedRead, next: GeneratedRead): boolean => {
  if (shown._tag === "Read")
    return next._tag === "Read" && sameGenerated(shown.generated, next.generated)
  return (
    shown._tag === "Failed" &&
    next._tag === "Failed" &&
    shown.message === next.message &&
    shown.had?.files === next.had?.files &&
    shown.had?.unreviewed === next.had?.unreviewed &&
    shown.had?.more === next.had?.more
  )
}

const NOT_READ = failureLines(", so the panel can't show the generated files")

export const readGenerated = (
  engine: EngineClient,
  session: SessionId,
): Effect.Effect<GeneratedRead> =>
  engine.GetGeneratedFiles({ session }).pipe(
    Effect.map((generated): GeneratedRead => ({ _tag: "Read", generated })),
    Effect.catchTags({
      RpcClientError: (error) =>
        Effect.succeed<GeneratedRead>({ _tag: "Failed", message: NOT_READ.unanswered(error) }),
      UnknownSession: () =>
        Effect.succeed<GeneratedRead>({ _tag: "Failed", message: NOT_READ.closed }),
      Forbidden: (error) =>
        Effect.succeed<GeneratedRead>({
          _tag: "Failed",
          message: NOT_READ.refused(error.command),
        }),
      GeneratedFolderUnreadable: (error) =>
        Effect.succeed<GeneratedRead>({ _tag: "Failed", message: error.message }),
    }),
    catchUnlessInterrupted((cause) =>
      Effect.succeed<GeneratedRead>({ _tag: "Failed", message: NOT_READ.failed(cause) }),
    ),
  )

export type GeneratedStore = RereadStore<GeneratedRead> & {
  readonly review: (files: ReadonlyArray<ReviewedFile>) => void
}

export const makeGeneratedStore = (
  engine: EngineClient,
  session: SessionId,
  live: LiveStore,
  everyMillis: number = POLL_MILLIS,
): GeneratedStore => {
  const reviewing = new Set<ReadonlyArray<ReviewedFile>>()
  let hadFiles = false
  const answered = (answer: GeneratedRead): GeneratedRead => {
    const shown = store.get()
    let next = answer
    if (next._tag === "Read") {
      hadFiles ||= holdsFiles(next) || wroteInto(live.get().blocks, next.generated.folder)
      next = { ...next, generated: Array.from(reviewing).reduce(unmarked, next.generated) }
    } else if (next._tag === "Failed") {
      const had = countsOf(shown)
      if (had !== undefined) next = { ...next, had }
    }
    return sameRead(shown, next) ? shown : next
  }
  const store = makeRereadStore<GeneratedRead>(
    { _tag: "Reading" },
    Effect.map(readGenerated(engine, session), answered),
    live,
    { everyMillis, when: (last) => last._tag === "Failed" || hadFiles },
  )
  return {
    get: store.get,
    subscribe: store.subscribe,
    start: store.start,
    refresh: store.refresh,
    review: (files) => {
      if (files.length === 0) return
      reviewing.add(files)
      const read = store.get()
      if (read._tag === "Read") store.set({ ...read, generated: unmarked(read.generated, files) })
      Effect.runFork(
        engine.ReviewGeneratedFiles({ session, files }).pipe(
          Effect.ignoreCause,
          Effect.andThen(
            Effect.sync(() => {
              reviewing.delete(files)
              store.refresh()
            }),
          ),
        ),
      )
    },
  }
}
