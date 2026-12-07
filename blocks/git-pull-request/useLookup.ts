/**
 * What GitPullRequest's view asks of its block's lookup, and holds of the
 * answers: one answer for the ask it has now, loading until it comes. An
 * ask that moves on stops the one before it, and an answer to an ask that
 * was replaced is never taken, so the list never shows the answer to an
 * ask the person has asked again.
 */
import { Option, Schema } from "effect"
import { useEffect, useEffectEvent, useState } from "react"
import { PullRequestReply, type PullRequestAsk } from "./asks.ts"

/** What a lookup came to (`ViewProps.lookup`'s `done`). */
export type Looked =
  | { readonly _tag: "Replied"; readonly reply: Schema.Json }
  | { readonly _tag: "Failed"; readonly said: string }

/** Asks the block's lookup (`ViewProps.lookup`): the function it returns stops the ask. */
export type Lookup = (request: Schema.Json, done: (outcome: Looked) => void) => () => void

/** What the view has of an answer: not asked for, on its way, why there is none, or the reply. */
export type Listing =
  | { readonly _tag: "Idle" }
  | { readonly _tag: "Loading" }
  | { readonly _tag: "Failed"; readonly said: string }
  | { readonly _tag: "Listed"; readonly reply: PullRequestReply }

const IDLE = { _tag: "Idle" } as const
const LOADING = { _tag: "Loading" } as const

/**
 * Asks `request` while there is one, and gives its reply: loading until it
 * comes. `attempt` counts the person's Try agains: a new one asks again.
 */
export function useReply(
  lookup: Lookup,
  request: PullRequestAsk | undefined,
  attempt: number,
): Listing {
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
  const reply = Schema.decodeUnknownOption(PullRequestReply)(answered.outcome.reply)
  return Option.isNone(reply)
    ? { _tag: "Failed", said: "the window can't read the answer." }
    : { _tag: "Listed", reply: reply.value }
}
