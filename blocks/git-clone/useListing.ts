/**
 * What the browsers' view asks of its block's lookup, and holds of the
 * answers: one list for the request it has now, loading until its reply,
 * and for a list the lookup cut (`truncated`) what the forge's search
 * answers once the typing settles. A request that moves on stops the one
 * before it, and a reply to a request that was replaced is never taken, so
 * the list never shows one owner's repositories under another's.
 */
import { Option, Schema } from "effect"
import { useEffect, useEffectEvent, useState } from "react"
import { BrowseReply, type BrowseRequest } from "./browse.ts"

/** What a lookup came to (`ViewProps.lookup`'s `done`). */
export type Looked =
  | { readonly _tag: "Replied"; readonly reply: Schema.Json }
  | { readonly _tag: "Failed"; readonly said: string }

/** Asks the block's lookup (`ViewProps.lookup`): the function it returns stops the ask. */
export type Lookup = (request: Schema.Json, done: (outcome: Looked) => void) => () => void

/** What the view has of a list: not asked for, on its way, why there is none, or the list. */
export type Listing<A> =
  | { readonly _tag: "Idle" }
  | { readonly _tag: "Loading" }
  | { readonly _tag: "Failed"; readonly said: string }
  | { readonly _tag: "Listed"; readonly value: A }

/** How long the typing settles before the forge is asked to search, as today's GitLab browser waits. */
const SEARCH_DEBOUNCE_MS = 300

const IDLE = { _tag: "Idle" } as const
const LOADING = { _tag: "Loading" } as const

/** Asks `request` while there is one, and gives its reply: loading until it comes. */
export function useReply(lookup: Lookup, request: BrowseRequest | undefined): Listing<BrowseReply> {
  // A request holds only JSON (`BrowseRequest`): it is its own encoding, and its text is its key.
  const key = request === undefined ? undefined : JSON.stringify(request)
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
  const reply = Schema.decodeUnknownOption(BrowseReply)(answered.outcome.reply)
  return Option.isNone(reply)
    ? { _tag: "Failed", said: "The window can't read what GitClone listed." }
    : { _tag: "Listed", value: reply.value }
}

/** A list of a kind of reply: its items, and whether the lookup cut it. */
interface Cuttable {
  readonly truncated: boolean
}

/** What a searchable list gives. */
export interface Searched<A> {
  /** The list to show for the text typed: the whole list, or the forge's matches when it was cut. */
  readonly listing: Listing<A>
  /** The forge narrows the list as the person types, since the whole is more than was listed. */
  readonly onServer: boolean
  /** The list was cut, and no search narrows it now. */
  readonly cut: boolean
}

/**
 * The list `request` asks for, and, once it is cut and `query` holds text
 * that has settled, the forge's matches: `request` makes the request for a
 * search, or for none. `read` takes the reply of the kind this list is.
 */
export function useSearched<A extends Cuttable>(
  lookup: Lookup,
  request: ((search: string | undefined) => BrowseRequest) | undefined,
  query: string,
  read: (reply: BrowseReply) => A | undefined,
): Searched<A> {
  const asList = (reply: Listing<BrowseReply>): Listing<A> => {
    if (reply._tag !== "Listed") return reply
    const value = read(reply.value)
    return value === undefined
      ? { _tag: "Failed", said: "The window can't read what GitClone listed." }
      : { _tag: "Listed", value }
  }
  const whole = asList(useReply(lookup, request?.(undefined)))
  const text = query.trim()
  const wasCut = whole._tag === "Listed" && whole.value.truncated
  const [settled, setSettled] = useState("")
  useEffect(() => {
    if (!wasCut) return
    const timer = setTimeout(() => setSettled(text), SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [wasCut, text])
  const onServer = wasCut && text !== ""
  const settledNow = settled === text
  const matches = asList(useReply(lookup, onServer && settledNow ? request?.(text) : undefined))
  return {
    listing: onServer ? (settledNow ? matches : LOADING) : whole,
    onServer,
    cut: wasCut && !onServer,
  }
}
