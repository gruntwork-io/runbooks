import { type RefObject, useLayoutEffect, useRef } from "react"
import { ignoreHeldKey } from "./heldKey.ts"

// In the order the header has them.
const PASSING = [".header-failed", ".header-cant-run", ".header-next", ".header-menu"] as const

/** A button of the header that goes away with the focus hands it to the one after it. */
export function usePassesFocusOn(
  own: (typeof PASSING)[number],
): RefObject<HTMLButtonElement | null> {
  const ref = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    const button = ref.current
    return () => {
      if (button === null || button.ownerDocument.activeElement !== button) return
      const header = button.closest("header")
      const after = PASSING.slice(PASSING.indexOf(own) + 1).join(", ")
      ignoreHeldKey()
      queueMicrotask(() => header?.querySelector<HTMLElement>(after)?.focus())
    }
  }, [own])
  return ref
}
