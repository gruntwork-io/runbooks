/**
 * The window's way to say something to a screen reader that the page shows
 * no other way, or shows without a reader hearing it: a polite status
 * region. A block's notice and question use it as they are posted, and the
 * title bar after a jump in the runbook (`progress.tsx`).
 */
import { type ReactNode, useEffect, useState } from "react"

/**
 * How long after a status region is drawn it gets its words: a screen
 * reader announces a change to a region it already has, and often not a
 * region drawn with its words in it.
 */
const ANNOUNCE_AFTER_MILLIS = 100

/**
 * A status (`role="status"`) a screen reader announces as it is drawn:
 * drawn empty, then given `children` `ANNOUNCE_AFTER_MILLIS` later. Only
 * a reader has it: what it says is drawn beside it. Drawn again under a
 * new `key`, it says its words again.
 */
export function Announced({ children }: { readonly children: ReactNode }) {
  const [given, setGiven] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setGiven(true), ANNOUNCE_AFTER_MILLIS)
    return () => clearTimeout(timer)
  }, [])
  return (
    <div role="status" className="sr-only">
      {given ? children : null}
    </div>
  )
}
