import * as React from "react"
import { createPortal } from "react-dom"

import { ignoreRepeatedClicks } from "./repeated-clicks.ts"

export const COVER = '[data-slot="press-cover"]'

export function passOn<T>(ref: React.Ref<T> | undefined, node: T | null): void {
  if (typeof ref === "function") ref(node)
  else if (ref) ref.current = node
}

const keep = (event: React.SyntheticEvent) => event.preventDefault()

/** Lies over the window under an open list, and until the press that closed it is over: its click would press what is there. */
export function PressCover({
  open,
  under,
  onPress,
}: {
  readonly open: boolean
  /** The list, where it can still be fading out as it opens again. */
  readonly under?: React.RefObject<HTMLElement | null>
  readonly onPress: () => void
}) {
  const cover = React.useRef<HTMLDivElement>(null)
  const [pressed, setPressed] = React.useState(false)
  const lies = open || pressed
  // Not a layout effect: the list's ref isn't set by then.
  React.useEffect(() => {
    if (lies && cover.current !== null) under?.current?.closest("body > *")?.before(cover.current)
  }, [lies, under])
  // On the window: a release over another list's cover ends this press too.
  React.useEffect(() => {
    if (!pressed) return
    const ended = (event: PointerEvent) => {
      if (event.type !== "pointermove" || event.buttons === 0) setTimeout(() => setPressed(false))
    }
    const heard = ["pointerup", "pointercancel", "pointermove"] as const
    for (const each of heard) window.addEventListener(each, ended, true)
    return () => {
      for (const each of heard) window.removeEventListener(each, ended, true)
    }
  }, [pressed])
  if (!lies) return null
  return createPortal(
    <div
      ref={cover}
      aria-hidden
      data-slot="press-cover"
      className="fixed inset-0 z-50 [body:has([aria-haspopup=menu]:active)_&]:pointer-events-none"
      onPointerDown={() => {
        setPressed(true)
        onPress()
      }}
      onMouseDown={(event) => {
        event.preventDefault()
        ignoreRepeatedClicks()
      }}
      onClick={() => setPressed(false)}
      onTouchEnd={keep}
      onContextMenu={keep}
    />,
    document.body,
  )
}
