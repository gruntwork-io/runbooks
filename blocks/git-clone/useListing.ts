import { useEffect, useState } from "react"
import { type Listing, LOADING, type Lookup, useReply } from "@runbooks/ui/lookup"
import { BrowseReply, type BrowseRequest } from "./browse.ts"

const SEARCH_DEBOUNCE_MS = 300

const UNREADABLE = "The window can't read what GitClone listed."

export function useListing(
  lookup: Lookup,
  request: BrowseRequest | undefined,
): Listing<BrowseReply> {
  return useReply(lookup, request, BrowseReply, { unreadable: UNREADABLE })
}

interface Cuttable {
  readonly truncated: boolean
}

export interface Searched<A> {
  readonly listing: Listing<A>
  readonly onServer: boolean
  readonly cut: boolean
}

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
