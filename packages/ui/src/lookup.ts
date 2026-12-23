import { Option, Schema } from "effect"
import { useEffect, useEffectEvent, useState } from "react"

export type LookedUp =
  | { readonly _tag: "Replied"; readonly reply: Schema.Json }
  | { readonly _tag: "Failed"; readonly said: string }

export type Lookup = (request: Schema.Json, done: (outcome: LookedUp) => void) => () => void

export type Listing<A> =
  | { readonly _tag: "Idle" }
  | { readonly _tag: "Loading" }
  | { readonly _tag: "Failed"; readonly said: string }
  | { readonly _tag: "Listed"; readonly value: A }

export const IDLE = { _tag: "Idle" } as const
export const LOADING = { _tag: "Loading" } as const

export const POLL_MILLIS = 3_000

export const UNREADABLE = "the window can't read the answer."

export function useReply<A>(
  lookup: Lookup,
  request: Schema.Json | undefined,
  reply: Schema.Decoder<A>,
  {
    attempt = 0,
    unreadable = UNREADABLE,
  }: { readonly attempt?: number; readonly unreadable?: string } = {},
): Listing<A> {
  const key = request === undefined ? undefined : `${attempt} ${JSON.stringify(request)}`
  const [answered, setAnswered] = useState<
    { readonly key: string; readonly outcome: LookedUp } | undefined
  >(undefined)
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
