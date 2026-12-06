import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { installDom } from "./testDom.ts"

// The badge a block's outputs and a plan share, in a jsdom page (testDom.ts).
const uninstall = installDom()
afterAll(uninstall)
const { cleanup, render, screen } = await import("@testing-library/react")
const { EarlierRunBadge } = await import("./earlierRunBadge.tsx")
afterEach(cleanup)

describe("the earlier run badge", () => {
  it("says today's words with a colon where today's has an em dash, and today's hover text, with its icon hidden from a screen reader", () => {
    render(<EarlierRunBadge />)
    const badge = screen.getByText("From an earlier run: run again to refresh")
    expect(badge.getAttribute("title")).toBe(
      "This was restored from an earlier run. What it describes may have changed since.",
    )
    expect(badge.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true")
  })

  it("adds the classes it is given to its own, so a caller can keep it on one line", () => {
    render(<EarlierRunBadge className="whitespace-nowrap" />)
    const badge = screen.getByText("From an earlier run: run again to refresh")
    expect(Array.from(badge.classList)).toEqual(["earlier-run-badge", "whitespace-nowrap"])
  })
})
