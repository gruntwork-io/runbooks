import { useEffect, useLayoutEffect, useRef, useState } from "react"

const SAID_AFTER_MILLIS = 500

/** `asks` for the request's state, `sends` the run, and `runs` until it ends. */
type Phase = "none" | "asks" | "sends" | "runs"

interface Check {
  readonly card: string | undefined
}

function phaseAfter(phase: Phase, locked: boolean, running: boolean, sameCard: boolean): Phase {
  switch (phase) {
    case "none":
      return phase
    case "asks":
      return sameCard && !running ? phase : "none"
    case "sends":
      return running ? "runs" : locked ? phase : "none"
    case "runs":
      return running ? phase : "none"
  }
}

export function usePush(locked: boolean, running: boolean, card: string | undefined) {
  const [held, setHeld] = useState<Phase>("none")
  const [slow, setSlow] = useState(false)
  const [check, setCheck] = useState<Check>()
  const phase = phaseAfter(held, locked, running, check?.card === card)
  if (phase !== held) setHeld(phase)
  const asking = phase === "asks"
  useEffect(() => {
    if (!asking) return
    const timer = setTimeout(() => setSlow(true), SAID_AFTER_MILLIS)
    return () => clearTimeout(timer)
  }, [asking])
  const current = useRef<Check>(undefined)
  useLayoutEffect(() => {
    current.current = asking ? check : undefined
    return () => {
      current.current = undefined
    }
  }, [asking, check])
  const checking = asking || phase === "sends"
  return {
    checking,
    slow: checking && slow,
    runs: phase === "runs",
    ask: () => {
      const asked: Check = { card }
      setCheck(asked)
      setSlow(false)
      setHeld("asks")
      return () => current.current === asked
    },
    send: () => setHeld("sends"),
    end: () => setHeld("none"),
  }
}
