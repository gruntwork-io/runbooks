import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { BlockStatus } from "@runbooks/blocks-core/status"
import { installDom } from "@runbooks/ui/test-dom"
import { codePointName } from "@runbooks/core/protocol"
import type { PullRequestReply } from "./asks.ts"

// The view draws with Radix and cmdk through the kit, which decide as they
// load whether there is a page: it loads once a page is installed
// (test-dom.ts). The view in the window, with its form, is
// e2e/git-pull-request.spec.ts's.
const uninstall = installDom()
afterAll(uninstall)
const { GitPullRequestView } = await import("./View.tsx")
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
afterEach(cleanup)

// What GitPullRequest's view asks its block's lookup for, and what it gives
// the form's Labels field from the answers. It sees only the lookup and the
// slot the frame gives it: here a lookup the test answers when it chooses,
// and a slot that notes what the view gave.

const status = Schema.decodeUnknownSync(BlockStatus)
const IDLE = status({ _tag: "Idle" })
// Written by code point: a formatter turns an escape in a string into the character itself.
const RLO = String.fromCodePoint(0x202e)
const ZWSP = String.fromCodePoint(0x200b)
const BLOCKED = status({
  _tag: "Blocked",
  by: [{ _tag: "Untrusted" }],
})
const MISCONFIGURED = status({ _tag: "Misconfigured" })

type Looked =
  | { readonly _tag: "Replied"; readonly reply: unknown }
  | { readonly _tag: "Failed"; readonly said: string }

/** What the view gave the Labels field's slot, as the slot the test draws noted it. */
interface Given {
  readonly placeholder?: string
  readonly options?: ReadonlyArray<string>
}

/** A lookup that records each ask and holds its answer until the test gives it. */
const makeLookup = () => {
  const asked: Array<{ readonly request: unknown; readonly done: (outcome: Looked) => void }> = []
  const stopped: Array<unknown> = []
  const lookup = (request: unknown, done: (outcome: Looked) => void) => {
    asked.push({ request, done })
    return () => void stopped.push(request)
  }
  return { asked, stopped, lookup: lookup as never }
}

/** The frame's one-line drawing (`ViewProps.oneLine`) as these tests see it: U+202E and U+200B each as ‹U+XXXX›. */
const oneLine = (text: string) =>
  text.replace(/[\u202E\u200B]/gu, (found) => `‹${codePointName(found.codePointAt(0) ?? 0)}›`)

const replied = (reply: PullRequestReply): Looked => ({ _tag: "Replied", reply })

/** Draws the view as its block is in `shown`, its slot a div that notes what the view gave the Labels field. */
const draw = (
  look: ReturnType<typeof makeLookup>,
  shown: BlockStatus | undefined,
  instructionMode = false,
) => {
  const element = (current: BlockStatus | undefined, instructed: boolean) => (
    <GitPullRequestView
      status={current}
      instructionMode={instructed}
      oneLine={oneLine}
      lookup={look.lookup}
      slot={(field, { node, placeholder, options }) => (
        <div
          data-slot={field}
          {...(placeholder === undefined ? {} : { "data-placeholder": placeholder })}
          {...(options === undefined ? {} : { "data-options": JSON.stringify(options) })}
        >
          {node}
        </div>
      )}
    />
  )
  const view = render(element(shown, instructionMode))
  return {
    /** What the view gave the Labels field's slot now: undefined when it drew none. */
    given: (): Given | undefined => {
      const slot = document.querySelector("[data-slot='labels']")
      if (slot === null) return undefined
      const options = slot.getAttribute("data-options")
      return {
        ...(slot.hasAttribute("data-placeholder")
          ? { placeholder: slot.getAttribute("data-placeholder") ?? "" }
          : {}),
        ...(options === null ? {} : { options: JSON.parse(options) as ReadonlyArray<string> }),
      }
    },
    again: (current: BlockStatus | undefined, instructed = false) =>
      view.rerender(element(current, instructed)),
  }
}

describe("GitPullRequest's view asks for the repository's labels", () => {
  it("asks once for them, when its block can run, and says it is loading in the box that is still there to type in", () => {
    const look = makeLookup()
    const { given } = draw(look, IDLE)
    expect(look.asked.map(({ request }) => request)).toEqual([{ _tag: "Labels" }])
    expect(given()).toEqual({ placeholder: "Loading labels..." })
  })

  it("gives the names it was answered with to choose from, so the form draws a dropdown", () => {
    const look = makeLookup()
    const { given } = draw(look, IDLE)
    act(() =>
      look.asked[0]?.done(replied({ _tag: "Labels", names: ["bug", "docs"], truncated: false })),
    )
    expect(given()).toEqual({ options: ["bug", "docs"], placeholder: "Select labels..." })
    expect(look.asked).toHaveLength(1)
  })

  it("says only some were listed when the list was cut, naming the most it lists", () => {
    const look = makeLookup()
    const { given } = draw(look, IDLE)
    act(() => look.asked[0]?.done(replied({ _tag: "Labels", names: ["bug"], truncated: true })))
    expect(given()?.options).toEqual(["bug"])
    expect(screen.getByText("Only the first 1,000 labels are listed.")).not.toBeNull()
  })

  it("gives an empty list, which is not none, for a repository with no labels", () => {
    const look = makeLookup()
    const { given } = draw(look, IDLE)
    act(() => look.asked[0]?.done(replied({ _tag: "Labels", names: [], truncated: false })))
    expect(given()?.options).toEqual([])
    expect(screen.queryByText(/Couldn't list/)).toBeNull()
  })

  it("gives the form nothing when there is nothing to list from, and says so in the run's words for another host alone", () => {
    for (const why of ["noCredential", "otherProvider", "noRepository", "noOrigin"] as const) {
      const look = makeLookup()
      const { given } = draw(look, IDLE)
      act(() => look.asked[0]?.done(replied({ _tag: "NoLabels", why })))
      expect(given()).toBeUndefined()
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull()
      cleanup()
    }
    const look = makeLookup()
    draw(look, IDLE)
    act(() =>
      look.asked[0]?.done(
        replied({
          _tag: "NoLabels",
          why: "otherHost",
          said: "The GitHub token is for another host.",
        }),
      ),
    )
    expect(screen.getByText("The GitHub token is for another host.")).not.toBeNull()
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull()
  })

  it("says why it couldn't list them, leaving the box to type in, and asks again when the person says Try again", () => {
    const look = makeLookup()
    const { given } = draw(look, IDLE)
    act(() =>
      look.asked[0]?.done({
        _tag: "Failed",
        said: "GitHub at github.com answered 401: Bad credentials",
      }),
    )
    // The box to type in: the failure gives no names and no words for it.
    expect(given()?.options).toBeUndefined()
    expect(given()?.placeholder).toBeUndefined()
    expect(
      screen.getByText(
        "Couldn't list the repository's labels: GitHub at github.com answered 401: Bad credentials",
      ),
    ).not.toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    expect(look.asked).toHaveLength(2)
    expect(look.asked[1]?.request).toEqual({ _tag: "Labels" })
    // Loading again, with no note.
    expect(given()).toEqual({ placeholder: "Loading labels..." })
    expect(screen.queryByText(/Couldn't list/)).toBeNull()
    act(() => look.asked[1]?.done(replied({ _tag: "Labels", names: ["bug"], truncated: false })))
    expect(given()?.options).toEqual(["bug"])
  })

  it("never takes the answer to an ask it has moved on from", () => {
    const look = makeLookup()
    const { given } = draw(look, IDLE)
    act(() => look.asked[0]?.done({ _tag: "Failed", said: "first" }))
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    act(() => look.asked[0]?.done({ _tag: "Failed", said: "late answer to the first" }))
    expect(given()).toEqual({ placeholder: "Loading labels..." })
    expect(screen.queryByText(/late answer/)).toBeNull()
  })

  it("says the window can't read an answer that fits no reply, with Try again", () => {
    const look = makeLookup()
    draw(look, IDLE)
    act(() => look.asked[0]?.done({ _tag: "Replied", reply: { _tag: "Owners" } }))
    expect(
      screen.getByText("Couldn't list the repository's labels: the window can't read the answer."),
    ).not.toBeNull()
    expect(screen.getByRole("button", { name: "Try again" })).not.toBeNull()
  })

  it("draws the forge's words and the host's with the characters a reader doesn't see marked", () => {
    const look = makeLookup()
    draw(look, IDLE)
    act(() => look.asked[0]?.done({ _tag: "Failed", said: `GitHub said a${RLO}b${ZWSP}c` }))
    expect(document.body.innerHTML).not.toMatch(new RegExp(`[${RLO}${ZWSP}]`, "u"))
    expect(document.body.textContent).toContain("GitHub said a‹U+202E›b‹U+200B›c")
  })

  it("asks nothing before it knows its block's status, while its block waits (which it does before trust), once it is misconfigured, or in instruction mode", () => {
    for (const [shown, instructed] of [
      [undefined, false],
      [BLOCKED, false],
      [MISCONFIGURED, false],
      [IDLE, true],
    ] as const) {
      const look = makeLookup()
      const { given } = draw(look, shown, instructed)
      expect(look.asked).toEqual([])
      expect(given()).toBeUndefined()
      cleanup()
    }
  })

  it("asks when its block is ready, once, as it goes on to run, and again after it waits and is ready again, as for a clone made again", () => {
    const look = makeLookup()
    const { again } = draw(look, BLOCKED)
    expect(look.asked).toHaveLength(0)
    again(IDLE)
    expect(look.asked).toHaveLength(1)
    again(status({ _tag: "Running" }))
    again(status({ _tag: "Done", outcome: "success" }))
    expect(look.asked).toHaveLength(1)
    again(BLOCKED)
    expect(look.stopped).toEqual([{ _tag: "Labels" }])
    again(IDLE)
    expect(look.asked).toHaveLength(2)
    again(IDLE, true)
    expect(look.stopped).toHaveLength(2)
  })

  it("stops the ask it has out when it is drawn no more", () => {
    const look = makeLookup()
    draw(look, IDLE)
    cleanup()
    expect(look.stopped).toEqual([{ _tag: "Labels" }])
  })
})
