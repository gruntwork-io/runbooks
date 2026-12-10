import { type ReactNode, useEffect, useState } from "react"

/** A screen reader announces a change to a live region, and may miss words drawn with it. */
const ANNOUNCE_AFTER_MILLIS = 100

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

export interface Said {
  readonly words: string
}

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
