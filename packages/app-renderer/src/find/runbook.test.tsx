import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import { Effect, Schema } from "effect"
import type { View } from "@runbooks/blocks/viewMap"
import { DocumentView, SessionSummary } from "@runbooks/core/protocol"
import type { Following } from "../following.ts"
import { makeLiveStore } from "../live.ts"
import { makeReloadingStore } from "../reload.ts"
import { NO_NEXT_FILES } from "../nextFiles.ts"
import { NO_SCRIPT_FILES } from "../scriptFiles.ts"
import { makeSettingsStore } from "../settings.ts"
import { installDom } from "../testDom.ts"
import { makeTrustingStore } from "../trust.ts"

// Find in page over a runbook as the window draws it (runbook.tsx,
// pages.tsx), in a jsdom page: what it searches, and what it leaves out.
const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen, within } = await import("@testing-library/react")
const { FollowingContext } = await import("../following.ts")
const { ViewsContext } = await import("../frame.tsx")
const { Runbook } = await import("../runbook.tsx")
const { FindBar } = await import("./findBar.tsx")
const { find } = await import("./commands.ts")
afterEach(cleanup)

// jsdom draws nothing, so it has no checkVisibility: this stands in for
// Chromium's answers. An element under a `hidden` one is not drawn, and one
// under Tailwind's `invisible` (visibility: hidden) is not either, but only
// when the call asks about the visibility property.
const ownCheckVisibility = Object.getOwnPropertyDescriptor(Element.prototype, "checkVisibility")
beforeEach(() => {
  Element.prototype.checkVisibility = function (this: Element, options?: CheckVisibilityOptions) {
    if (this.closest("[hidden]") !== null) return false
    return options?.visibilityProperty !== true || this.closest(".invisible") === null
  }
})
afterEach(() => {
  if (ownCheckVisibility === undefined) Reflect.deleteProperty(Element.prototype, "checkVisibility")
  else Object.defineProperty(Element.prototype, "checkVisibility", ownCheckVisibility)
})

type TreeNode = DocumentView["tree"]

const RUNBOOK = "/work/needle/runbook.mdx"
const SPAN = { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } }
// Its name is the runbook's when it has no title, and the window shows it over the runbook.
const session = Schema.decodeUnknownSync(SessionSummary)({
  session: "s-1",
  name: "needle",
  path: RUNBOOK,
  blocks: 0,
  openedBy: "person",
})

const p = (value: string): TreeNode => ({
  type: "paragraph",
  children: [{ type: "text", value }],
})
const at = (index: number, ...children: TreeNode[]): TreeNode => ({
  type: "block",
  index,
  children,
})

/** A page block whose noun is "part", titled `title`. */
const part = (index: number, title: string) => ({
  _tag: "Configured",
  props: { title },
  index,
  tag: "Part",
  block: "Part",
  class: "display",
  span: SPAN,
  step: false,
  effects: [],
  title,
  page: { noun: "part" },
})

/**
 * Intro text, two parts, each with a needle, and text after them. The
 * parts' titles hold one too, which the page bar and the links show.
 */
const DOCUMENT = Schema.decodeUnknownSync(DocumentView)({
  hash: `sha256:${"0".repeat(64)}`,
  tree: {
    type: "root",
    children: [
      p("Intro needle."),
      at(0, p("First part's needle.")),
      at(1, p("Second part's needle.")),
      p("After needle."),
    ],
  },
  blocks: [part(0, "Needle one"), part(1, "Needle two")],
  warnings: [],
})

/** A display block with no props, such as `hint(index)`. */
const hint = (index: number) => ({
  _tag: "Configured",
  props: {},
  index,
  tag: "Hint",
  block: "Hint",
  class: "display",
  span: SPAN,
  step: false,
  effects: [],
})

/** Intro text, then a block that draws a hint it keeps room for but hides. */
const HINTED = Schema.decodeUnknownSync(DocumentView)({
  hash: `sha256:${"1".repeat(64)}`,
  tree: { type: "root", children: [p("Intro needle."), at(0)] },
  blocks: [hint(0)],
  warnings: [],
})

const PartView: View<Schema.Json, Schema.Json> = ({ children }) => <section>{children}</section>
/** As Prerequisites (blocks/prerequisites/View.tsx) draws a tool's install hint once its check passes. */
const HintView: View<Schema.Json, Schema.Json> = () => (
  <div className="invisible" aria-hidden>
    Install: needle
  </div>
)

function page(shown: DocumentView = DOCUMENT) {
  const live = makeLiveStore()
  live.set({ blocks: new Map(), document: shown, shown: new Map() })
  const following: Following = {
    live,
    settings: makeSettingsStore(undefined),
    trusting: makeTrustingStore(),
    reloading: makeReloadingStore(),
    scriptFiles: NO_SCRIPT_FILES,
    nextFiles: NO_NEXT_FILES,
    act: () => Effect.succeed(undefined),
    enter: () => Effect.succeed({ said: undefined, sequence: undefined }),
    resolve: () => Effect.succeed(undefined),
    trust: () => Effect.void,
    reload: () => Effect.void,
    hide: () => Effect.void,
  }
  render(
    <FollowingContext value={following}>
      <ViewsContext value={{ Part: PartView, Hint: HintView }}>
        <Runbook session={session} document={shown} />
      </ViewsContext>
      <FindBar />
    </FollowingContext>,
  )
}

const status = () => within(screen.getByRole("search")).getByRole("status").textContent

describe("find in page over a runbook", () => {
  it("searches the part shown and what is outside every part, and leaves out the runbook's name, the bar and the links", async () => {
    page()
    expect(screen.getByRole("heading", { name: "needle" })).toBeDefined()
    expect(screen.getByRole("navigation", { name: "Part bar" }).textContent).toContain("Needle one")
    await act(async () => {
      find("open")
    })
    fireEvent.change(screen.getByRole("textbox", { name: "Find in page" }), {
      target: { value: "needle" },
    })
    // Intro, the first part's, and After: not the hidden second part's.
    expect(status()).toBe("1 of 3")

    fireEvent.click(
      within(screen.getByRole("navigation", { name: "Part pages" })).getByRole("button"),
    )
    // The second part shown, its text is searched in place of the first's.
    await screen.findByText("Part 2 of 2")
    fireEvent.change(screen.getByRole("textbox", { name: "Find in page" }), {
      target: { value: "second part" },
    })
    expect(status()).toBe("1 of 1")
    fireEvent.change(screen.getByRole("textbox", { name: "Find in page" }), {
      target: { value: "first part" },
    })
    expect(status()).toBe("No results")
  })

  it("leaves out a hint drawn with visibility: hidden, which keeps its room but shows nothing", async () => {
    page(HINTED)
    expect(screen.getByText("Install: needle")).toBeDefined()
    await act(async () => {
      find("open")
    })
    fireEvent.change(screen.getByRole("textbox", { name: "Find in page" }), {
      target: { value: "needle" },
    })
    // The intro's only, not the hint's.
    expect(status()).toBe("1 of 1")
  })
})
