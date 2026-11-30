/**
 * How the Files panel's stores keep what they show: one read of the
 * engine when the window starts following the session, and another after
 * a block may have written files, as its files or the kind of its status
 * change. A store may also read on a timer, while its last read says to.
 */
import { Effect } from "effect"
import type { BlockView } from "@runbooks/core/protocol"
import type { LiveStore } from "../live.ts"
import { makeStore, type Store } from "../store.ts"

/**
 * What changes when a block may have written files: the files each block
 * says its last run changed, and the kind of its status, so a rerun that
 * changes the same paths again is read too. A log line changes neither.
 */
export const writesKey = (blocks: ReadonlyMap<string, BlockView>): string =>
  JSON.stringify(
    Array.from(blocks.values(), (view) => [
      view.block,
      view.status?._tag ?? null,
      view.files ?? null,
    ]),
  )

export type RereadStore<A> = Store<A> & {
  /** Reads now and after each change `live` shows, until the function it returns is called. */
  readonly start: () => () => void
}

/** A timer's reads: every `everyMillis`, while `when` holds of the last read. */
export interface Poll<A> {
  readonly everyMillis: number
  readonly when: (last: A) => boolean
}

/**
 * What `read` gives, `initial` until its first answer, read again as
 * `live` changes and as `poll` says. One read at a time: a change while
 * one is out reads once more after it, so any number of changes during a
 * read cost one more. `read` fails never: each store says its failures.
 */
export function makeRereadStore<A>(
  initial: A,
  read: Effect.Effect<A>,
  live: LiveStore,
  poll?: Poll<A>,
): RereadStore<A> {
  const store = makeStore<A>(initial)
  return {
    get: store.get,
    subscribe: store.subscribe,
    start: () => {
      let stopped = false
      let reading: { readonly interrupt: () => void } | undefined
      let again = false
      let seen = writesKey(live.get().blocks)
      const once = () => {
        if (reading !== undefined) {
          again = true
          return
        }
        const fiber = Effect.runFork(read)
        reading = { interrupt: () => fiber.interruptUnsafe() }
        fiber.addObserver((exit) => {
          reading = undefined
          if (stopped) return
          if (exit._tag === "Success") store.set(exit.value)
          if (again) {
            again = false
            once()
          }
        })
      }
      const unsubscribe = live.subscribe(() => {
        const key = writesKey(live.get().blocks)
        if (key === seen) return
        seen = key
        once()
      })
      const timer =
        poll === undefined
          ? undefined
          : setInterval(() => {
              if (poll.when(store.get())) once()
            }, poll.everyMillis)
      once()
      return () => {
        stopped = true
        unsubscribe()
        clearInterval(timer)
        reading?.interrupt()
      }
    },
  }
}
