/**
 * What a view asks of its block's lookup (`ViewProps.lookup`), and holds of
 * the answers: the one definition the window's frame, the view map and each
 * block's view draw from. `useReply`: one answer for the ask it has now,
 * loading until it comes. An ask that moves on stops the one before it, and
 * an answer to an ask that was replaced is never taken, so a list is never
 * drawn under the answer to an ask the person has changed or asked again.
 */
import { Option, Schema } from "effect"
import { useEffect, useEffectEvent, useState } from "react"

/**
 * What a view's lookup came to (`ViewProps.lookup`): the reply its block
 * gave, as the JSON its schema encoded, or the words to show for why there
 * is none, which hold no token.
 */
export type LookedUp =
  | { readonly _tag: "Replied"; readonly reply: Schema.Json }
  | { readonly _tag: "Failed"; readonly said: string }

/** Asks the block's lookup (`ViewProps.lookup`): the function it returns stops the ask. */
export type Lookup = (request: Schema.Json, done: (outcome: LookedUp) => void) => () => void

/** What the view has of an answer: not asked for, on its way, why there is none, or the reply. */
export type Listing<A> =
  | { readonly _tag: "Idle" }
  | { readonly _tag: "Loading" }
  | { readonly _tag: "Failed"; readonly said: string }
  | { readonly _tag: "Listed"; readonly value: A }

export const IDLE = { _tag: "Idle" } as const
export const LOADING = { _tag: "Loading" } as const

/** What a view says of a reply that fits no schema it reads, unless it says otherwise. */
export const UNREADABLE = "the window can't read the answer."

/**
 * Asks `request` while there is one, and gives its reply as `reply`, the
 * schema of what it asks for, decodes it: loading until it comes, and a
 * failure, in `unreadable`'s words, for an answer that is another's.
 * `attempt` counts the person's Try agains: a new one asks again.
 */
export function useReply<A>(
  lookup: Lookup,
  request: Schema.Json | undefined,
  reply: Schema.Decoder<A>,
  {
    attempt = 0,
    unreadable = UNREADABLE,
  }: { readonly attempt?: number; readonly unreadable?: string } = {},
): Listing<A> {
  // A request holds only JSON: it is its own encoding, and its text, with the attempt, is its key.
  const key = request === undefined ? undefined : `${attempt} ${JSON.stringify(request)}`
  const [answered, setAnswered] = useState<
    { readonly key: string; readonly outcome: LookedUp } | undefined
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
    ? { _tag: "Failed", said: unreadable }
    : { _tag: "Listed", value: decoded.value }
}
