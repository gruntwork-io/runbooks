/**
 * The session's generated files as the Files panel shows them: what the
 * engine's `GetGeneratedFiles` gave last. The window reads them when it
 * starts following the session, and again after a block may have written
 * the folder, as its files or the kind of its status change. It never reads
 * the disk itself.
 */
import { Effect } from "effect"
import type { BlockView, EngineClient, GeneratedFiles, SessionId } from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "../defect.ts"
import type { LiveStore } from "../live.ts"
import { makeStore, type Store } from "../store.ts"

/** What the panel has of the generated folder. */
export type GeneratedRead =
  | { readonly _tag: "Reading" }
  | { readonly _tag: "Read"; readonly generated: GeneratedFiles }
  | { readonly _tag: "Failed"; readonly message: string }

const NOT_READ = failureLines(", so the panel can't show the generated files")

/**
 * What changes when a block may have written the generated folder: the
 * files each block says its last run changed, and the kind of its status,
 * so a rerun that changes the same paths again is read too. A log line
 * changes neither.
 */
export const writesKey = (blocks: ReadonlyMap<string, BlockView>): string =>
  JSON.stringify(
    Array.from(blocks.values(), (view) => [
      view.block,
      view.status?._tag ?? null,
      view.files ?? null,
    ]),
  )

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

export type GeneratedStore = Store<GeneratedRead> & {
  /** Reads now and after each change `live` shows, until the function it returns is called. */
  readonly start: () => () => void
}

/**
 * The generated files of `session`, read again as `live` changes. One
 * read at a time: a change while one is out reads once more after it, so
 * any number of changes during a read cost one more.
 */
export function makeGeneratedStore(
  engine: EngineClient,
  session: SessionId,
  live: LiveStore,
): GeneratedStore {
  const store = makeStore<GeneratedRead>({ _tag: "Reading" })
  return {
    get: store.get,
    subscribe: store.subscribe,
    start: () => {
      let stopped = false
      let reading: { readonly interrupt: () => void } | undefined
      let again = false
      let seen = writesKey(live.get().blocks)
      const read = () => {
        if (reading !== undefined) {
          again = true
          return
        }
        const fiber = Effect.runFork(readGenerated(engine, session))
        reading = { interrupt: () => fiber.interruptUnsafe() }
        fiber.addObserver((exit) => {
          reading = undefined
          if (stopped) return
          if (exit._tag === "Success") store.set(exit.value)
          if (again) {
            again = false
            read()
          }
        })
      }
      const unsubscribe = live.subscribe(() => {
        const key = writesKey(live.get().blocks)
        if (key === seen) return
        seen = key
        read()
      })
      read()
      return () => {
        stopped = true
        unsubscribe()
        reading?.interrupt()
      }
    },
  }
}
