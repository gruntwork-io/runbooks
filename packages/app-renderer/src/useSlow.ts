import { useEffect, useState } from "react"

const SHOWN_AFTER_MILLIS = 300

export function useSlow(running: boolean): boolean {
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    if (!running) return
    const timer = setTimeout(() => setSlow(true), SHOWN_AFTER_MILLIS)
    return () => {
      clearTimeout(timer)
      setSlow(false)
    }
  }, [running])
  return slow
}
