import { useContext, useSyncExternalStore } from "react"
import { FollowingContext } from "../following.ts"
import type { Opened } from "../live.ts"

export function useSessionName(): string | undefined {
  const { live } = useContext(FollowingContext)
  const select = () => live.get().name
  return useSyncExternalStore(live.subscribe, select, select)
}

export function useOpened(): Opened | undefined {
  const { live } = useContext(FollowingContext)
  const select = () => live.get().opened
  return useSyncExternalStore(live.subscribe, select, select)
}
