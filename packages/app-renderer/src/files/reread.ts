/**
 * How the Files panel's stores keep what they show: one read of the
 * engine when the window starts following the session, and another after
 * a block may have written files, as its files or the kind of its status
 * change. A store may also read on a timer, while its last read says to.
 */
import { Effect } from "effect"
import type { BlockView } from "@runbooks/core/protocol"
import type { BlockStatus } from "@runbooks/core/protocol"
import type { LiveStore } from "../live.ts"
import { makeStore, type Store } from "../store.ts"

/** The files a task's latest run wrote, changed or removed. */
type Files = NonNullable<Extract<BlockView, { readonly class: "task" }>["files"]>

/**
 * What changes when a block may have written files: the files each block
 * says its last run changed, and the kind of its status, so a rerun that
 * changes the same paths again is read too. A log line changes neither.
 */
export const writesKey = (blocks: ReadonlyMap<string, BlockView>): string =>
  JSON.stringify(Array.from(blocks.values(), writesOf))

/** `view`'s block, the kind of its status, and its last run's files: only a task runs, and a display block has no status. */
function writesOf(
  view: BlockView,
): readonly [BlockView["block"], BlockStatus["_tag"] | null, Files | null] {
  switch (view.class) {
    case "display":
      return [view.block, null, null]
    case "form":
    case "credential":
      return [view.block, view.status._tag, null]
    case "task":
      return [view.block, view.status._tag, view.files ?? null]
    default: {
      const unhandled: never = view
      throw new Error(`The Files panel has no reading of ${JSON.stringify(unhandled)}.`)
    }
  }
}

export type RereadStore<A> = Store<A> & {
  /** Reads now and after each change `live` shows, until the function it returns is called. */
  readonly start: () => () => void
  /**
   * Reads now, while started: a read already out is left unanswered, as
   * what it would give is no longer what the store shows.
   */
  readonly refresh: () => void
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
 * read cost one more. `refresh` interrupts the read out and reads at
 * once. `read` fails never: each store says its failures. `set` shows a
 * value until the next read gives one.
 */
export function makeRereadStore<A>(
  initial: A,
  read: Effect.Effect<A>,
  live: LiveStore,
  poll?: Poll<A>,
): RereadStore<A> & { readonly set: (next: A) => void } {
  const store = makeStore<A>(initial)
  let readNow: (() => void) | undefined
  return {
    get: store.get,
    subscribe: store.subscribe,
    set: store.set,
    refresh: () => readNow?.(),
    start: () => {
      let stopped = false
      let reading: { readonly interrupt: () => void } | undefined
      let again = false
      // Each read's number: an answer to any but the latest is dropped.
      let latest = 0
      let seen = writesKey(live.get().blocks)
      const once = (supersede = false) => {
        if (reading !== undefined && !supersede) {
          again = true
          return
        }
        // A change waiting on the read superseded is read by this one.
        again = false
        const superseded = reading
        const mine = ++latest
        const fiber = Effect.runFork(read)
        reading = { interrupt: () => fiber.interruptUnsafe() }
        // Interrupted after this read is out: its observer, which may run
        // at once, finds a later read and leaves this one's state alone.
        superseded?.interrupt()
        fiber.addObserver((exit) => {
          if (mine !== latest) return
          reading = undefined
          if (stopped) return
          if (exit._tag === "Success") store.set(exit.value)
          if (again) {
            again = false
            once()
          }
        })
      }
      readNow = () => once(true)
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
        readNow = undefined
        unsubscribe()
        clearInterval(timer)
        reading?.interrupt()
      }
    },
  }
}
