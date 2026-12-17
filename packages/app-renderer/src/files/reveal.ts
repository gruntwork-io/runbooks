import { createContext } from "react"
import { makeStore, type Store } from "../store.ts"
import type { BlockId } from "./pendingText.ts"

export type RevealTab = "pending" | "changed"

export interface Reveal {
  readonly block: BlockId
  readonly tab: RevealTab
}

export type RevealStore = Store<Reveal | undefined> & {
  readonly request: (block: BlockId, tab: RevealTab) => void
}

export function makeRevealStore(): RevealStore {
  const store = makeStore<Reveal | undefined>(undefined)
  return {
    get: store.get,
    subscribe: store.subscribe,
    request: (block, tab) => store.set({ block, tab }),
  }
}

export const NO_REVEAL: RevealStore = {
  get: () => undefined,
  subscribe: () => () => {},
  request: () => {},
}

export const FilesRevealContext = createContext<RevealStore>(NO_REVEAL)

export const pendingGroupId = (block: BlockId): string => `pending-group-${block}`

export const keptGroupId = (block: BlockId): string => `kept-group-${block}`
