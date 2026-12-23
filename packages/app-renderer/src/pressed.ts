import { Effect } from "effect"
import { type BlockId, type EngineClient, type SessionId, statusOf } from "@runbooks/core/protocol"
import { catchUnlessInterrupted } from "./defect.ts"
import type { LiveStore } from "./live.ts"
import { makeStore, type Store } from "./store.ts"

export type PressedStore = Store<ReadonlyMap<BlockId, number>>

const NONE: ReadonlyMap<BlockId, number> = new Map()

export const NOTHING_PRESSED: PressedStore = { get: () => NONE, subscribe: () => () => {} }

export function makePressed(
  engine: EngineClient,
  session: SessionId,
  live: LiveStore,
): PressedStore & {
  readonly during: (
    block: BlockId,
    run: Effect.Effect<string | undefined>,
  ) => Effect.Effect<string | undefined>
} {
  const store = makeStore(NONE)
  const count = (block: BlockId, by: 1 | -1) => {
    const next = new Map(store.get())
    const open = (next.get(block) ?? 0) + by
    if (open === 0) next.delete(block)
    else next.set(block, open)
    store.set(next)
  }
  const release = (block: BlockId) => Effect.sync(() => count(block, -1))

  const liveShowsItEnded = (block: BlockId, readAt: number | undefined) =>
    Effect.callback<void>((resume) => {
      const over = () => {
        const { blocks, ended } = live.get()
        const view = blocks.get(block)
        if (ended !== undefined || view === undefined) return true
        const older = readAt !== undefined && view.sequence !== undefined && view.sequence < readAt
        return statusOf(view)?._tag !== "Running" && !older
      }
      let resumed = false
      const check = () => {
        if (resumed || !over()) return
        resumed = true
        unsubscribe()
        resume(Effect.void)
      }
      const unsubscribe = live.subscribe(check)
      check()
      return Effect.sync(unsubscribe)
    })

  const untilTheRunEnds = (block: BlockId) =>
    Effect.suspend(() =>
      live.get().blocks.has(block)
        ? Effect.flatMap(engine.GetBlock({ session, block }), (read) =>
            statusOf(read)?._tag === "Running"
              ? liveShowsItEnded(block, read.sequence)
              : Effect.void,
          )
        : Effect.void,
    ).pipe(catchUnlessInterrupted(() => Effect.void))

  return {
    get: store.get,
    subscribe: store.subscribe,
    during: (block, run) =>
      Effect.acquireUseRelease(
        Effect.sync(() => count(block, 1)),
        () => run,
        (_, exit) =>
          exit._tag === "Success" && exit.value === undefined
            ? Effect.sync(() => {
                Effect.runFork(Effect.ensuring(untilTheRunEnds(block), release(block)))
              })
            : release(block),
      ),
  }
}
