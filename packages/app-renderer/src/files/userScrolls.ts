import { useEffect, useEffectEvent } from "react"
import type { Scroll } from "./review.ts"

/** Long enough for a smooth scroll by key; a trackpad's momentum keeps sending wheel events. */
export const USER_SCROLL_WINDOW_MS = 500

export const SCROLL_KEYS: ReadonlySet<string> = new Set([
  "ArrowDown",
  "ArrowUp",
  "PageDown",
  "PageUp",
  "Home",
  "End",
  " ",
])

export const FIELDS = "input, textarea, select, [contenteditable]:not([contenteditable=false])"

export const scrollsByKey = (event: KeyboardEvent): boolean => {
  if (!SCROLL_KEYS.has(event.key)) return false
  const target = event.target instanceof Element ? event.target : null
  if (target?.closest(FIELDS)) return false
  return (
    event.key !== " " ||
    !target?.closest("button, a[href], [role=button], [role=treeitem], [role=menuitem]")
  )
}

export function useUserScrolls(
  element: HTMLElement | null,
  onScroll: (scroll: Scroll) => void,
): void {
  const report = useEffectEvent(onScroll)
  useEffect(() => {
    if (element === null) return
    let last = element.scrollTop
    let userUntil = 0
    let draggingScrollbar = false
    const byUser = () => {
      userUntil = performance.now() + USER_SCROLL_WINDOW_MS
    }
    const notByUser = () => {
      userUntil = 0
      draggingScrollbar = false
    }
    const onKeyDown = (event: KeyboardEvent) => (scrollsByKey(event) ? byUser() : notByUser())
    // A press on a scrollbar targets its element, not what the element holds.
    const onPointerDown = (event: PointerEvent) => {
      if (event.target === element) draggingScrollbar = true
      else notByUser()
    }
    const onPointerUp = () => {
      if (!draggingScrollbar) return
      draggingScrollbar = false
      byUser()
    }
    const onScrollEvent = () => {
      const from = last
      last = element.scrollTop
      if (!draggingScrollbar && performance.now() > userUntil) return
      report({ from, to: last })
    }
    const options = { capture: true, passive: true }
    element.addEventListener("wheel", byUser, options)
    element.addEventListener("touchmove", byUser, options)
    element.addEventListener("scroll", onScrollEvent, options)
    window.addEventListener("keydown", onKeyDown, options)
    window.addEventListener("pointerdown", onPointerDown, options)
    window.addEventListener("pointerup", onPointerUp, options)
    return () => {
      element.removeEventListener("wheel", byUser, options)
      element.removeEventListener("touchmove", byUser, options)
      element.removeEventListener("scroll", onScrollEvent, options)
      window.removeEventListener("keydown", onKeyDown, options)
      window.removeEventListener("pointerdown", onPointerDown, options)
      window.removeEventListener("pointerup", onPointerUp, options)
    }
  }, [element])
}
