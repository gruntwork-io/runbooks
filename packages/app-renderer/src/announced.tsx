/**
 * The window's ways to say something to a screen reader that the page shows
 * no other way, or shows without a reader hearing it: a polite status
 * region. A screen reader announces a change to a region it already has,
 * and may miss one drawn with its words, or drawn and given them a moment
 * later. `StatusRegion` is drawn once and kept, and only its words change:
 * for what the window says again and again, as the title bar does after a
 * jump in the runbook (`progress.tsx`). `Announced` is a region drawn as
 * something is posted, as a block's notice and question are, so a reader
 * may miss it.
 */
import { type ReactNode, useEffect, useState } from "react"

/**
 * How long after a status region is drawn, or emptied to say its words
 * again, it gets them: a screen reader takes the change from empty.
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

/** Something for a status region to say. Each is said once: make a new one to say the same words again. */
export interface Said {
  readonly words: string
}

/**
 * A status (`role="status"`) drawn with its parent and kept, empty until
 * there is something to say. Each new `said` empties it at once and gives
 * it its words `ANNOUNCE_AFTER_MILLIS` later, so words that repeat the last
 * are a change a reader announces again. Only a reader has it.
 */
export function StatusRegion({ said }: { readonly said: Said | undefined }) {
  const [given, setGiven] = useState<Said | undefined>(undefined)
  useEffect(() => {
    if (said === undefined) return
    const timer = setTimeout(() => setGiven(said), ANNOUNCE_AFTER_MILLIS)
    return () => clearTimeout(timer)
  }, [said])
  return (
    <div role="status" className="sr-only">
      {said !== undefined && given === said ? said.words : ""}
    </div>
  )
}
