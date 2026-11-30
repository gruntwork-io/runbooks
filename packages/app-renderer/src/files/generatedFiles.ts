/**
 * The session's generated files as the Files panel shows them: what the
 * engine's `GetGeneratedFiles` gave last. The window reads them when it
 * starts following the session, and again after a block may have written
 * the folder, as its files or the kind of its status change. It never reads
 * the disk itself.
 */
import { Effect } from "effect"
import type { EngineClient, GeneratedFiles, SessionId } from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "../defect.ts"
import type { LiveStore } from "../live.ts"
import { makeRereadStore, type RereadStore } from "./reread.ts"

/** What the panel has of the generated folder. */
export type GeneratedRead =
  | { readonly _tag: "Reading" }
  | { readonly _tag: "Read"; readonly generated: GeneratedFiles }
  | { readonly _tag: "Failed"; readonly message: string }

const NOT_READ = failureLines(", so the panel can't show the generated files")

/** One read of the folder, as the panel shows it. */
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

/** The generated files of `session`, read again as `live` changes. */
export const makeGeneratedStore = (
  engine: EngineClient,
  session: SessionId,
  live: LiveStore,
): RereadStore<GeneratedRead> =>
  makeRereadStore<GeneratedRead>({ _tag: "Reading" }, readGenerated(engine, session), live)
