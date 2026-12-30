import { createContext, useContext, useSyncExternalStore } from "react"
import {
  type CanRun,
  canRunOf,
  ifClass,
  type NextFiles,
  type NextFilesVersion,
  type RunId,
  statusOf,
} from "@runbooks/core/protocol"
import type { LiveStore } from "../live.ts"
import type { NextFilesStore } from "../nextFiles.ts"
import { stepNamesIn } from "../stepName.ts"
import { makeStore, type Store } from "../store.ts"
import { type BlockId, type KeptCount, noticeOf, type PendingGroup } from "./pendingText.ts"

export type PendingStore = Store<ReadonlyArray<PendingGroup>> & {
  /** The kept counts of the blocks with next files, held through a run or a render of the block. */
  readonly kept: Store<ReadonlyArray<KeptCount>>
  /** The groups, held in the same way. */
  readonly held: Store<ReadonlyArray<PendingGroup>>
  /** By block, the last read next files of those whose changes wait or are held. */
  readonly waiting: Store<ReadonlyMap<string, NextFiles>>
  readonly start: () => () => void
}

export const PendingContext = createContext<ReadonlyArray<PendingGroup>>([])

export const KeptCountContext = createContext<ReadonlyArray<KeptCount>>([])

export const WaitingContext = createContext<PendingStore["waiting"]>(
  makeStore<ReadonlyMap<string, NextFiles>>(new Map()),
)

export function useWaiting(id: string | undefined): NextFiles | undefined {
  const store = useContext(WaitingContext)
  const one = () => (id === undefined ? undefined : store.get().get(id))
  return useSyncExternalStore(store.subscribe, one, one)
}

export function useWaitingBlocks(): ReadonlyMap<string, NextFiles> {
  const store = useContext(WaitingContext)
  return useSyncExternalStore(store.subscribe, store.get, store.get)
}

interface Wanted {
  readonly block: BlockId
  readonly version: NextFilesVersion
  readonly title: string
}

const keyOf = ({ block, version }: Wanted) => `${block}\u0000${version}`

const wantedBy = (live: LiveStore): ReadonlyArray<Wanted> => {
  const { document, shown } = live.get()
  const nameOf = stepNamesIn({ document, shown })
  return (document?.blocks ?? []).flatMap((block) => {
    const view = shown?.get(block.index)
    return block.id === undefined || view?.nextFiles?._tag !== "Rendered" || view.hidden === true
      ? []
      : [
          {
            block: block.id,
            version: view.nextFiles.version,
            title: nameOf(block.id),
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

interface Waits {
  readonly run: RunId | undefined
  readonly next: NextFiles
}

/** Nothing for changes with no note, which Auto-accept writes next. The choice changes a note's words, not its tone. */
const waitsIn = (next: NextFiles): boolean | undefined => {
  if (next.total === 0) return false
  const tone = noticeOf(next, "ask")?.tone
  return tone === undefined ? undefined : tone !== "kept"
}

type Blocker = Extract<CanRun, { readonly _tag: "Blocked" }>["by"][number]

// A form's value typed halfway is a wait for its values, with no EmptyInput.
const clearsByTyping = (blocker: Blocker): boolean =>
  blocker._tag === "EmptyInput" ||
  (blocker._tag === "WaitingFor" && blocker.capability === "values")

const stoppedOnlyByTyping = (canRun: CanRun): boolean => {
  switch (canRun._tag) {
    case "Ready":
    case "Running":
    case "NeedsInput":
      return true
    case "Blocked":
    case "Starting":
      return (canRun.by ?? []).every(clearsByTyping)
    case "AlreadyDone":
    case "Hidden":
    case "Misconfigured":
      return false
  }
}

function waitsAfter(
  last: ReadonlyMap<BlockId, Waits>,
  live: LiveStore,
  nextFiles: NextFilesStore,
): Map<BlockId, Waits> {
  const { document, shown, blocks, instructionMode } = live.get()
  const now = new Map<BlockId, Waits>()
  if (instructionMode === true) return now
  for (const { id, index } of document?.blocks ?? []) {
    if (id === undefined) continue
    const task = ifClass(blocks.get(id), "task")
    const here = shown?.get(index)
    if (task === undefined || here?.hidden === true) continue
    const { status, byItself, log } = task
    if (
      status._tag === "Running"
        ? byItself !== true
        : status._tag !== "Done" && status._tag !== "Failed"
    )
      continue
    const was = last.get(id)
    const state = here?.nextFiles
    const read = state?._tag === "Rendered" ? nextFiles.get(id, state.version) : undefined
    const next = read?._tag === "Read" ? read.next : undefined
    const waits = next === undefined ? undefined : waitsIn(next)
    if (next !== undefined && waits === true)
      now.set(id, { run: next === was?.next ? was.run : log?.run, next })
    else if (
      waits === undefined &&
      was !== undefined &&
      stoppedOnlyByTyping(task.canRun) &&
      (byItself === true || was.run === log?.run || (was.next.held ?? 0) > 0)
    )
      now.set(id, { run: log?.run, next: was.next })
  }
  return now
}

const sameWaiting = (a: ReadonlyMap<string, NextFiles>, b: ReadonlyMap<BlockId, Waits>): boolean =>
  a.size === b.size && Array.from(b).every(([id, { next }]) => a.get(id) === next)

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
  const waitingStore = makeStore<ReadonlyMap<string, NextFiles>>(new Map())
  let lastWaits = new Map<BlockId, Waits>()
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
      lastWaits = waitsAfter(lastWaits, live, nextFiles)
      if (!sameWaiting(waitingStore.get(), lastWaits))
        waitingStore.set(new Map(Array.from(lastWaits, ([id, { next }]) => [id, next])))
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
    waiting: waitingStore,
    start: () => {
      const stops = [live.subscribe(refresh), nextFiles.subscribe(refresh)]
      refresh()
      return () => {
        for (const stop of stops) stop()
        for (const close of opened.values()) close()
        opened.clear()
        lastKept = new Map()
        lastGroups = new Map()
        lastWaits = new Map()
      }
    },
  }
}
