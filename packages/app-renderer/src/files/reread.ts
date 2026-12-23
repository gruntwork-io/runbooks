import { Effect } from "effect"
import type { BlockView } from "@runbooks/core/protocol"
import type { BlockStatus } from "@runbooks/core/protocol"
import type { LiveStore } from "../live.ts"
import { makeStore, type Store } from "../store.ts"

type Files = NonNullable<Extract<BlockView, { readonly class: "task" }>["files"]>

export const writesKey = (blocks: ReadonlyMap<string, BlockView>): string =>
  JSON.stringify(Array.from(blocks.values(), writesOf))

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
  readonly start: () => () => void
  readonly refresh: () => void
}

export const POLL_MILLIS = 3000

export interface Poll<A> {
  readonly everyMillis: number
  readonly when: (last: A) => boolean
}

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
      let latest = 0
      let seen = writesKey(live.get().blocks)
      const once = (supersede = false) => {
        if (reading !== undefined && !supersede) {
          again = true
          return
        }
        again = false
        const superseded = reading
        const mine = ++latest
        const fiber = Effect.runFork(read)
        reading = { interrupt: () => fiber.interruptUnsafe() }
        // interruptUnsafe may run its observer at once: this read is the latest before it.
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
      let timer: ReturnType<typeof setInterval> | undefined
      const schedule = () => {
        if (poll === undefined) return
        if (!poll.when(store.get())) {
          clearInterval(timer)
          timer = undefined
        } else timer ??= setInterval(() => once(), poll.everyMillis)
      }
      const unschedule = store.subscribe(schedule)
      schedule()
      once()
      return () => {
        stopped = true
        readNow = undefined
        unsubscribe()
        unschedule()
        clearInterval(timer)
        reading?.interrupt()
      }
    },
  }
}
