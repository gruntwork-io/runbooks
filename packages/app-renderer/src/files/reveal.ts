import { createContext } from "react"
import { ignoreRepeatedClicks } from "@runbooks/ui/repeated-clicks"
import { makeStore, type Store } from "../store.ts"
import type { BlockId } from "./pendingText.ts"

export type RevealTab = "pending" | "changed"

export interface Reveal {
  readonly block: BlockId
  readonly tab: RevealTab
  readonly file?: string | undefined
}

export type RevealStore = Store<Reveal | undefined> & {
  readonly request: (block: BlockId, tab: RevealTab, file?: string) => void
  readonly drop: () => void
}

export function makeRevealStore(onRequest: () => void): RevealStore {
  const store = makeStore<Reveal | undefined>(undefined)
  return {
    get: store.get,
    subscribe: store.subscribe,
    request: (block, tab, file) => {
      ignoreRepeatedClicks()
      onRequest()
      store.set({ block, tab, file })
    },
    drop: () => store.set(undefined),
  }
}

export const NO_REVEAL: RevealStore = {
  get: () => undefined,
  subscribe: () => () => {},
  request: () => {},
  drop: () => {},
}

export const FilesRevealContext = createContext<RevealStore>(NO_REVEAL)

export const pendingGroupId = (block: BlockId): string => `pending-group-${block}`

export const keptGroupId = (block: BlockId): string => `kept-group-${block}`
