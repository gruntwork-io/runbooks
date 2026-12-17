import { createContext } from "react"
import type { NextFilesVersion } from "@runbooks/core/protocol"
import type { LiveStore } from "../live.ts"
import type { NextFilesStore } from "../nextFiles.ts"
import { makeStore, type Store } from "../store.ts"
import type { BlockId, PendingGroup } from "./pendingText.ts"

export type PendingStore = Store<ReadonlyArray<PendingGroup>> & {
  readonly start: () => () => void
}

export const PendingContext = createContext<ReadonlyArray<PendingGroup>>([])

interface Wanted {
  readonly block: BlockId
  readonly version: NextFilesVersion
  readonly title: string
}

const keyOf = ({ block, version }: Wanted) => `${block}\u0000${version}`

const wantedBy = (live: LiveStore): ReadonlyArray<Wanted> => {
  const { document, shown } = live.get()
  return (document?.blocks ?? []).flatMap((block) => {
    const view = shown?.get(block.index)
    return block.id === undefined || view?.nextFiles?._tag !== "Rendered" || view.hidden === true
      ? []
      : [
          {
            block: block.id,
            version: view.nextFiles.version,
            title: view.title ?? block.title ?? block.id,
          },
        ]
  })
}

const same = (a: ReadonlyArray<PendingGroup>, b: ReadonlyArray<PendingGroup>): boolean =>
  a.length === b.length &&
  a.every((one, at) => {
    const other = b[at]
    return (
      other !== undefined &&
      one.block === other.block &&
      one.title === other.title &&
      one.next === other.next
    )
  })

export function makePendingStore(live: LiveStore, nextFiles: NextFilesStore): PendingStore {
  const store = makeStore<ReadonlyArray<PendingGroup>>([])
  const opened = new Map<string, () => void>()
  let refreshing = false
  let again = false
  const refresh = () => {
    if (refreshing) {
      again = true
      return
    }
    refreshing = true
    do {
      again = false
      const wanted = new Map(wantedBy(live).map((one) => [keyOf(one), one] as const))
      for (const [key, close] of opened)
        if (!wanted.has(key)) {
          opened.delete(key)
          close()
        }
      for (const [key, one] of wanted)
        if (!opened.has(key)) opened.set(key, nextFiles.open(one.block, one.version))
      const groups = Array.from(wanted.values()).flatMap(({ block, version, title }) => {
        const read = nextFiles.get(block, version)
        return read?._tag === "Read" && read.next.total > 0
          ? [{ block, title, next: read.next }]
          : []
      })
      if (!same(store.get(), groups)) store.set(groups)
    } while (again)
    refreshing = false
  }
  return {
    get: store.get,
    subscribe: store.subscribe,
    start: () => {
      const stops = [live.subscribe(refresh), nextFiles.subscribe(refresh)]
      refresh()
      return () => {
        for (const stop of stops) stop()
        for (const close of opened.values()) close()
        opened.clear()
      }
    },
  }
}
