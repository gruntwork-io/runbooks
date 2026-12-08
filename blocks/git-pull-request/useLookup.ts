/**
 * What GitPullRequest's view asks of its block's lookup, beside the window
 * kit's `useReply` (one answer for the ask it has now): `usePolled`, the
 * same ask again, one at a time, a little after each answer, and
 * `useSettled`.
 */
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

/** How long after an answer a polled ask is made again, as the Files panel's poll is. */
export const POLL_MILLIS = 3_000

/**
 * The longest wait between polled asks after answers that failed: each
 * failed answer doubles the wait (6, 12, 24 seconds), up to 30 seconds. A
 * lookup that fails, such as git stopped after a minute in a repository too
 * large to read, is asked again no sooner than that costs, not every 3
 * seconds.
 */
const POLL_MAX_MILLIS = 30_000

/** How long to wait after `failures` failed answers in a row: `POLL_MILLIS` after none. */
const waitAfter = (failures: number): number =>
  Math.min(POLL_MILLIS * 2 ** failures, POLL_MAX_MILLIS)

/**
 * Asks `request` while there is one, and again `POLL_MILLIS` after each
 * answer, and twice as long after each failed answer in a row, up to
 * `POLL_MAX_MILLIS` (`waitAfter`): one ask is out at a time, however long it
 * takes.
 * It gives the latest answer decoded with `reply`, which stays while the
 * next is asked for, and for a new `request` until its answer comes (loading
 * only before the first). A new request, or none, stops the ask out and the
 * wait, and an answer to one replaced is never taken. None: idle.
 */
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

/** `value`, once it has stayed the same for `millis`: it starts as `value` is. */
export function useSettled<A>(value: A, millis: number): A {
  const [settled, setSettled] = useState(value)
  useEffect(() => {
    const wait = setTimeout(() => setSettled(value), millis)
    return () => clearTimeout(wait)
  }, [value, millis])
  return settled
}
