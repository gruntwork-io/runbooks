/**
 * What GitPullRequest's view asks of its block's lookup, and holds of the
 * answers. `useReply`: one answer for the ask it has now, loading until it
 * comes; an ask that moves on stops the one before it, and an answer to an
 * ask that was replaced is never taken, so the list never shows the answer
 * to an ask the person has asked again. `usePolled`: the same ask again,
 * one at a time, a little after each answer.
 */
import { Option, Schema } from "effect"
import { useEffect, useEffectEvent, useState } from "react"
import type { PullRequestAsk } from "./asks.ts"

/** What a lookup came to (`ViewProps.lookup`'s `done`). */
export type Looked =
  | { readonly _tag: "Replied"; readonly reply: Schema.Json }
  | { readonly _tag: "Failed"; readonly said: string }

/** Asks the block's lookup (`ViewProps.lookup`): the function it returns stops the ask. */
export type Lookup = (request: Schema.Json, done: (outcome: Looked) => void) => () => void

/** What the view has of an answer: not asked for, on its way, why there is none, or the reply. */
export type Listing<A> =
  | { readonly _tag: "Idle" }
  | { readonly _tag: "Loading" }
  | { readonly _tag: "Failed"; readonly said: string }
  | { readonly _tag: "Listed"; readonly reply: A }

const IDLE = { _tag: "Idle" } as const
const LOADING = { _tag: "Loading" } as const

/**
 * Asks `request` while there is one, and gives its reply as `reply`, the
 * schema of what it asks for, decodes it: loading until it comes, and a
 * failure for an answer that is another's. `attempt` counts the person's Try
 * agains: a new one asks again.
 */
export function useReply<A>(
  lookup: Lookup,
  request: PullRequestAsk | undefined,
  attempt: number,
  reply: Schema.Codec<A, Schema.Json>,
): Listing<A> {
  // A request holds only JSON (`PullRequestAsk`): it is its own encoding, and its text, with the attempt, is its key.
  const key = request === undefined ? undefined : `${attempt} ${JSON.stringify(request)}`
  const [answered, setAnswered] = useState<
    { readonly key: string; readonly outcome: Looked } | undefined
  >(undefined)
  // The view's `lookup` is a new function each time the frame draws: the ask is made once for each key, by the latest.
  const ask = useEffectEvent(() =>
    key === undefined || request === undefined
      ? undefined
      : lookup(request, (outcome) => setAnswered({ key, outcome })),
  )
  useEffect(() => ask(), [key])
  if (key === undefined) return IDLE
  if (answered?.key !== key) return LOADING
  if (answered.outcome._tag === "Failed") return { _tag: "Failed", said: answered.outcome.said }
  const decoded = Schema.decodeUnknownOption(reply)(answered.outcome.reply)
  return Option.isNone(decoded)
    ? { _tag: "Failed", said: "the window can't read the answer." }
    : { _tag: "Listed", reply: decoded.value }
}

/** How long after an answer a polled ask is made again, as the Files panel's poll is. */
export const POLL_MILLIS = 3_000

/**
 * Asks `request` while there is one, and again `POLL_MILLIS` after each
 * answer, a failure's too: one ask is out at a time, however long it takes.
 * It gives the latest answer decoded with `reply`, which stays while the
 * next is asked for, and for a new `request` until its answer comes (loading
 * only before the first). A new request, or none, stops the ask out and the
 * wait, and an answer to one replaced is never taken. None: idle.
 */
export function usePolled<A>(
  lookup: Lookup,
  request: PullRequestAsk | undefined,
  reply: Schema.Codec<A, Schema.Json>,
): Listing<A> {
  const key = request === undefined ? undefined : JSON.stringify(request)
  const [answered, setAnswered] = useState<Looked | undefined>(undefined)
  const ask = useEffectEvent((done: (outcome: Looked) => void) =>
    request === undefined ? () => {} : lookup(request, done),
  )
  useEffect(() => {
    if (key === undefined) return
    let current = true
    let stop = () => {}
    let wait: ReturnType<typeof setTimeout> | undefined
    const once = () => {
      stop = ask((outcome) => {
        if (!current) return
        setAnswered(outcome)
        wait = setTimeout(once, POLL_MILLIS)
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
    ? { _tag: "Failed", said: "the window can't read the answer." }
    : { _tag: "Listed", reply: decoded.value }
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
