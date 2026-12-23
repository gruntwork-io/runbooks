import type { PointerEvent, PointerEventHandler } from "react"

// Chromium sends a pointermove with no movement when a window above closes, which mustn't take a list's row from the keys.
export const ignoreStillPointer =
  <E extends Element>(own?: PointerEventHandler<E>) =>
  (event: PointerEvent<E>) => {
    own?.(event)
    if (event.movementX === 0 && event.movementY === 0) event.stopPropagation()
  }
