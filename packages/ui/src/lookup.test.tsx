import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Schema } from "effect"
import type { Listing, LookedUp, Lookup } from "./lookup.ts"
import { installDom } from "./test-dom.ts"

// What a view holds of the answers to its block's lookup, in a jsdom page
// (test-dom.ts): a lookup the test answers when it chooses, and a component
// that says what the hook gave.
const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, render, screen } = await import("@testing-library/react")
const { UNREADABLE, useReply } = await import("./lookup.ts")
afterEach(cleanup)

const Names = Schema.Struct({ names: Schema.Array(Schema.String) })

/** A lookup that records each ask and holds its answer until the test gives it. */
const makeLookup = () => {
  const asked: Array<{ readonly request: unknown; readonly done: (outcome: LookedUp) => void }> = []
  const stopped: Array<unknown> = []
  const lookup: Lookup = (request, done) => {
    asked.push({ request, done })
    return () => void stopped.push(request)
  }
  return { asked, stopped, lookup }
}

/** What the hook gave, as a reader of the page reads it. */
const said = (listing: Listing<{ readonly names: ReadonlyArray<string> }>): string => {
  switch (listing._tag) {
    case "Idle":
      return "idle"
    case "Loading":
      return "loading"
    case "Failed":
      return `failed: ${listing.said}`
    case "Listed":
      return `listed: ${listing.value.names.join(",")}`
  }
}

function Probe({
  lookup,
  request,
  attempt,
  unreadable,
}: {
  readonly lookup: Lookup
  readonly request: { readonly owner: string } | undefined
  readonly attempt?: number
  readonly unreadable?: string
}) {
  const listing = useReply(lookup, request, Names, {
    ...(attempt === undefined ? {} : { attempt }),
    ...(unreadable === undefined ? {} : { unreadable }),
  })
  return <p data-testid="said">{said(listing)}</p>
}

const shown = () => screen.getByTestId("said").textContent

describe("useReply", () => {
  it("is idle and asks nothing with no request, loading until the reply comes, then the reply decoded", () => {
    const look = makeLookup()
    const view = render(<Probe lookup={look.lookup} request={undefined} />)
    expect(shown()).toBe("idle")
    expect(look.asked).toEqual([])
    view.rerender(<Probe lookup={look.lookup} request={{ owner: "acme" }} />)
    expect(shown()).toBe("loading")
    expect(look.asked.map(({ request }) => request)).toEqual([{ owner: "acme" }])
    act(() => look.asked[0]?.done({ _tag: "Replied", reply: { names: ["a", "b"] } }))
    expect(shown()).toBe("listed: a,b")
  })

  it("gives the words of a failed lookup, and says an answer that fits no schema is unreadable, in the words it is given or its own", () => {
    const look = makeLookup()
    const view = render(<Probe lookup={look.lookup} request={{ owner: "acme" }} />)
    act(() => look.asked[0]?.done({ _tag: "Failed", said: "GitHub answered 401" }))
    expect(shown()).toBe("failed: GitHub answered 401")
    view.rerender(<Probe lookup={look.lookup} request={{ owner: "acme" }} attempt={1} />)
    act(() => look.asked[1]?.done({ _tag: "Replied", reply: { owners: [] } }))
    expect(shown()).toBe(`failed: ${UNREADABLE}`)
    view.rerender(
      <Probe
        lookup={look.lookup}
        request={{ owner: "acme" }}
        attempt={2}
        unreadable="Not a list."
      />,
    )
    act(() => look.asked[2]?.done({ _tag: "Replied", reply: { owners: [] } }))
    expect(shown()).toBe("failed: Not a list.")
  })

  it("stops the ask a new request replaces, and never takes the answer to it", () => {
    const look = makeLookup()
    const view = render(<Probe lookup={look.lookup} request={{ owner: "acme" }} />)
    view.rerender(<Probe lookup={look.lookup} request={{ owner: "other" }} />)
    expect(look.stopped).toEqual([{ owner: "acme" }])
    act(() => look.asked[0]?.done({ _tag: "Replied", reply: { names: ["late"] } }))
    expect(shown()).toBe("loading")
    act(() => look.asked[1]?.done({ _tag: "Replied", reply: { names: ["now"] } }))
    expect(shown()).toBe("listed: now")
  })

  it("asks again for a new attempt, loading until its answer, and asks once for the same request and attempt however often it is drawn", () => {
    const look = makeLookup()
    const view = render(<Probe lookup={look.lookup} request={{ owner: "acme" }} />)
    view.rerender(<Probe lookup={makeLookup().lookup} request={{ owner: "acme" }} />)
    expect(look.asked).toHaveLength(1)
    act(() => look.asked[0]?.done({ _tag: "Replied", reply: { names: ["a"] } }))
    view.rerender(<Probe lookup={look.lookup} request={{ owner: "acme" }} attempt={1} />)
    expect(shown()).toBe("loading")
    expect(look.asked).toHaveLength(2)
  })
})
