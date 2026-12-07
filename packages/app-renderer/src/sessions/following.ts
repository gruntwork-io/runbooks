/** What the sessions package reads of the session the window follows (`live.ts`). */
import { useContext, useSyncExternalStore } from "react"
import { FollowingContext } from "../following.ts"
import type { Opened } from "../live.ts"

/** The session's name, once the window has read it. */
export function useSessionName(): string | undefined {
  const { live } = useContext(FollowingContext)
  const select = () => live.get().name
  return useSyncExternalStore(live.subscribe, select, select)
}

/** How the session opened, once the window has read it. */
export function useOpened(): Opened | undefined {
  const { live } = useContext(FollowingContext)
  const select = () => live.get().opened
  return useSyncExternalStore(live.subscribe, select, select)
}
