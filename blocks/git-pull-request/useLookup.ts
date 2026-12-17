import { Option, Schema } from "effect"
import { useEffect, useEffectEvent, useState } from "react"
import {
  IDLE,
  type Listing,
  LOADING,
  type LookedUp,
  type Lookup,
  UNREADABLE,
} from "@runbooks/ui/lookup"
import type { PullRequestAsk } from "./asks.ts"

/** A copy of the Files panel's POLL_MILLIS (app-renderer's files/repositories.ts). */
export const POLL_MILLIS = 3_000

const POLL_MAX_MILLIS = 30_000

const waitAfter = (failures: number): number =>
  Math.min(POLL_MILLIS * 2 ** failures, POLL_MAX_MILLIS)

export function usePolled<A>(
  lookup: Lookup,
  request: PullRequestAsk | undefined,
  reply: Schema.Decoder<A>,
): Listing<A> {
  const key = request === undefined ? undefined : JSON.stringify(request)
  const [answered, setAnswered] = useState<LookedUp | undefined>(undefined)
  const ask = useEffectEvent((done: (outcome: LookedUp) => void) =>
    request === undefined ? () => {} : lookup(request, done),
  )
  useEffect(() => {
    if (key === undefined) return
    let current = true
    let stop = () => {}
    let wait: ReturnType<typeof setTimeout> | undefined
    let failures = 0
    const once = () => {
      stop = ask((outcome) => {
        if (!current) return
        setAnswered(outcome)
        failures = outcome._tag === "Failed" ? failures + 1 : 0
        wait = setTimeout(once, waitAfter(failures))
      })
    }
    once()
    return () => {
      current = false
      stop()
      clearTimeout(wait)
    }
  }, [key])
  if (key === undefined) return IDLE
  if (answered === undefined) return LOADING
  if (answered._tag === "Failed") return { _tag: "Failed", said: answered.said }
  const decoded = Schema.decodeUnknownOption(reply)(answered.reply)
  return Option.isNone(decoded)
    ? { _tag: "Failed", said: UNREADABLE }
    : { _tag: "Listed", value: decoded.value }
}

export function useSettled<A>(value: A, millis: number): A {
  const [settled, setSettled] = useState(value)
  useEffect(() => {
    const wait = setTimeout(() => setSettled(value), millis)
    return () => clearTimeout(wait)
  }, [value, millis])
  return settled
}
