import { Effect } from "effect"
import type { EngineClient, GeneratedFiles, ReviewedFile, SessionId } from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "../defect.ts"
import type { LiveStore } from "../live.ts"
import { makeRereadStore, type RereadStore } from "./reread.ts"
import { unmarked } from "./review.ts"

export type GeneratedRead =
  | { readonly _tag: "Reading" }
  | { readonly _tag: "Read"; readonly generated: GeneratedFiles }
  | { readonly _tag: "Failed"; readonly message: string }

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
      Forbidden: () =>
        Effect.succeed<GeneratedRead>({
          _tag: "Failed",
          message: NOT_READ.refused("a read of the generated files"),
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
): GeneratedStore => {
  const store = makeRereadStore<GeneratedRead>(
    { _tag: "Reading" },
    readGenerated(engine, session),
    live,
  )
  return {
    get: store.get,
    subscribe: store.subscribe,
    start: store.start,
    refresh: store.refresh,
    review: (files) => {
      if (files.length === 0) return
      const read = store.get()
      if (read._tag === "Read") store.set({ ...read, generated: unmarked(read.generated, files) })
      Effect.runFork(
        engine
          .ReviewGeneratedFiles({ session, files })
          .pipe(Effect.ignoreCause, Effect.andThen(Effect.sync(store.refresh))),
      )
    },
  }
}
