import { createContext } from "react"
import { canRunOf, type NextFilesVersion, statusOf } from "@runbooks/core/protocol"
import type { LiveStore } from "../live.ts"
import type { NextFilesStore } from "../nextFiles.ts"
import { makeStore, type Store } from "../store.ts"
import type { BlockId, KeptCount, PendingGroup } from "./pendingText.ts"

export type PendingStore = Store<ReadonlyArray<PendingGroup>> & {
  /** The kept counts of the blocks with next files, held through a run or a render of the block. */
  readonly kept: Store<ReadonlyArray<KeptCount>>
  /** The groups, held in the same way. */
  readonly held: Store<ReadonlyArray<PendingGroup>>
  readonly start: () => () => void
}

export const PendingContext = createContext<ReadonlyArray<PendingGroup>>([])

export const KeptCountContext = createContext<ReadonlyArray<KeptCount>>([])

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

/** A block whose next files are being made again: it renders them, or runs and shows none until it renders. */
const makingNextFiles = (live: LiveStore): ReadonlySet<BlockId> => {
  const { document, shown, blocks, instructionMode } = live.get()
  return new Set(
    (document?.blocks ?? []).flatMap((block) => {
      const view = shown?.get(block.index)
      if (block.id === undefined || view?.hidden === true) return []
      const known = blocks.get(block.id)
      const status = statusOf(known)?._tag
      // A run's end is read before what the block shows next is. One that can't run renders nothing.
      const rendersNext =
        status === "Done" && instructionMode !== true && canRunOf(known)?._tag === "Ready"
      const making =
        view?.nextFiles === undefined
          ? status === "Running" || rendersNext
          : view.nextFiles._tag === "Rendering"
      return making ? [block.id] : []
    }),
  )
}

const sameKept = (a: ReadonlyArray<KeptCount>, b: ReadonlyArray<KeptCount>): boolean =>
  a.length === b.length &&
  a.every((one, at) => {
    const other = b[at]
    return (
      other !== undefined &&
      one.block === other.block &&
      one.next.folder === other.next.folder &&
      one.next.kept === other.next.kept
    )
  })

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
  const keptStore = makeStore<ReadonlyArray<KeptCount>>([])
  let lastKept = new Map<BlockId, KeptCount>()
  const heldStore = makeStore<ReadonlyArray<PendingGroup>>([])
  let lastGroups = new Map<BlockId, PendingGroup>()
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
      const kept = new Map<BlockId, KeptCount>()
      const holding = new Map<BlockId, PendingGroup>()
      const keepLast = (block: BlockId) => {
        const was = lastKept.get(block)
        if (was !== undefined) kept.set(block, was)
        const group = lastGroups.get(block)
        if (group !== undefined) holding.set(block, group)
      }
      const groups = Array.from(wanted.values()).flatMap(({ block, version, title }) => {
        const read = nextFiles.get(block, version)
        if (read === undefined || read._tag === "Reading") keepLast(block)
        if (read?._tag !== "Read" || read.next.total === 0) return []
        const { folder, kept: count } = read.next
        if (count !== undefined) kept.set(block, { block, next: { folder, kept: count } })
        const group = { block, title, next: read.next }
        holding.set(block, group)
        return [group]
      })
      for (const block of makingNextFiles(live)) keepLast(block)
      lastKept = kept
      lastGroups = holding
      const held = Array.from(holding.values())
      if (!same(heldStore.get(), held)) heldStore.set(held)
      if (!same(store.get(), groups)) store.set(groups)
      const counts = Array.from(kept.values())
      if (!sameKept(keptStore.get(), counts)) keptStore.set(counts)
    } while (again)
    refreshing = false
  }
  return {
    get: store.get,
    subscribe: store.subscribe,
    kept: keptStore,
    held: heldStore,
    start: () => {
      const stops = [live.subscribe(refresh), nextFiles.subscribe(refresh)]
      refresh()
      return () => {
        for (const stop of stops) stop()
        for (const close of opened.values()) close()
        opened.clear()
        lastKept = new Map()
        lastGroups = new Map()
      }
    },
  }
}
