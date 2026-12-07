/**
 * What the browsers' view asks of its block's lookup, and holds of the
 * answers: for a list the lookup cut (`truncated`), what the forge's search
 * answers once the typing settles. A request that moves on stops the one
 * before it, and a reply to a request that was replaced is never taken, so
 * the list never shows one owner's repositories under another's
 * (`useReply`, the window kit's).
 */
import { useEffect, useState } from "react"
import { type Listing, LOADING, type Lookup, useReply } from "@runbooks/ui/lookup"
import { BrowseReply, type BrowseRequest } from "./browse.ts"

/** How long the typing settles before the forge is asked to search, as today's GitLab browser waits. */
const SEARCH_DEBOUNCE_MS = 300

/** What a view says of a reply that is no list of GitClone's. */
const UNREADABLE = "The window can't read what GitClone listed."

/** Asks `request` while there is one, and gives its reply: loading until it comes. */
export function useListing(
  lookup: Lookup,
  request: BrowseRequest | undefined,
): Listing<BrowseReply> {
  return useReply(lookup, request, BrowseReply, { unreadable: UNREADABLE })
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
    return value === undefined ? { _tag: "Failed", said: UNREADABLE } : { _tag: "Listed", value }
  }
  const whole = asList(useListing(lookup, request?.(undefined)))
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
  const matches = asList(useListing(lookup, onServer && settledNow ? request?.(text) : undefined))
  return {
    listing: onServer ? (settledNow ? matches : LOADING) : whole,
    onServer,
    cut: wasCut && !onServer,
  }
}
