import type { Store } from "./store.ts"

/** A window with no media queries to ask answers `unanswered`. */
export function mediaStore(query: string, unanswered: boolean): Store<boolean> {
  const media = () => globalThis.window.matchMedia?.(query)
  return {
    get: () => media()?.matches ?? unanswered,
    subscribe: (changed) => {
      const followed = media()
      followed?.addEventListener("change", changed)
      return () => followed?.removeEventListener("change", changed)
    },
  }
}
