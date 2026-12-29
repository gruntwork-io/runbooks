import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Schema, Scope } from "effect"
import type { View } from "@runbooks/blocks/viewMap"
import { DocumentView, SessionSummary } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { fakeMain } from "../fakeMain.ts"
import { makeLiveStore } from "../live.ts"
import { fakeFollowing } from "../test-utils/fakeFollowing.ts"
import { installDom } from "../testDom.ts"
import { quickTimers } from "../test-utils/quickTimers.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react")
const { FollowingContext } = await import("../following.ts")
const { ViewsContext } = await import("../frame.tsx")
const { Runbook } = await import("../runbook.tsx")
const { RunbookTitle } = await import("../titleBar.tsx")
const { makeSessionRequests } = await import("../sessions/requests.ts")
const { agentAccessOf } = await import("../agentAccess/control.ts")
const { pageSources } = await import("../pageSources.ts")
const { makeWindowCommands } = await import("../palette/windowCommands.ts")
const { makeDialogOpener } = await import("../system/customCaDialog.tsx")
const { FIND_BAR_WAITS, FindBar } = await import("./findBar.tsx")
const { find } = await import("./commands.ts")
const { CommandPalette } = await import("../palette/palette.tsx")
const { userEvent } = await import("@testing-library/user-event")
quickTimers()

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  cleanup()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
})

// jsdom has no checkVisibility: this answers as Chromium does for `hidden`, a closed <details> and,
// when asked, `invisible`.
const ownCheckVisibility = Object.getOwnPropertyDescriptor(Element.prototype, "checkVisibility")
beforeEach(() => {
  Element.prototype.checkVisibility = function (this: Element, options?: CheckVisibilityOptions) {
    if (this.closest("[hidden]") !== null) return false
    const shut = this.closest("details:not([open])")
    if (shut !== null && shut !== this && this.closest("summary") === null) return false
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
const session = Schema.decodeUnknownSync(SessionSummary)({
  session: "00000000-0000-7000-8000-000000000001",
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

const documentOf = (mark: string, children: TreeNode[], blocks: unknown[] = []) =>
  Schema.decodeUnknownSync(DocumentView)({
    hash: `sha256:${mark.repeat(64)}`,
    tree: { type: "root", children },
    blocks,
    warnings: [],
  })

const PARTS = [part(0, "Needle one"), part(1, "Needle two")]
const DOCUMENT = documentOf(
  "0",
  [
    p("Intro needle."),
    at(0, p("First part's needle.")),
    at(1, p("Second part's needle.")),
    p("After needle."),
  ],
  PARTS,
)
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

const HINTED = documentOf("1", [p("Intro needle."), at(0)], [hint(0)])

const folding = { type: "mdxJsxFlowElement", name: "details", props: {} }
const CLOSED = documentOf(
  "3",
  [at(0, p("Words.")), at(1, { ...folding, children: [p("In a closed part.")] })],
  PARTS,
)

const PartView: View<Schema.Json, Schema.Json, Schema.Json> = ({ children }) => (
  <section>{children}</section>
)
const HintView: View<Schema.Json, Schema.Json, Schema.Json> = () => (
  <div className="invisible" aria-hidden>
    Install: needle
  </div>
)

async function page(shown: DocumentView = DOCUMENT) {
  const live = makeLiveStore()
  live.set({ blocks: new Map(), document: shown, shown: new Map() })
  const following = fakeFollowing({ live })
  const scope = await Effect.runPromise(Scope.make())
  scopes.push(scope)
  const engine = await Effect.runPromise(
    Scope.provide(makeEngineClient(fakeMain(() => undefined).bridge), scope),
  )
  const commands = makeWindowCommands(
    engine,
    pageSources({
      customCa: makeDialogOpener(),
      agentAccess: agentAccessOf(engine),
      version: "0.31.0",
    }),
  )
  render(
    <FollowingContext value={following}>
      <RunbookTitle
        commands={commands}
        engine={engine}
        session={session}
        document={shown}
        requests={makeSessionRequests()}
      />
      <ViewsContext value={{ Part: PartView, Hint: HintView }}>
        <Runbook session={session} document={shown} />
      </ViewsContext>
      <FindBar />
      <CommandPalette commands={commands} />
    </FollowingContext>,
  )
  return commands
}

const status = () => screen.getByTestId("find-status").textContent

describe("find in page over a runbook", () => {
  const openAndType = async (shown: DocumentView, value: string) => {
    const commands = await page(shown)
    await act(async () => {
      find("open")
    })
    const field = screen.getByRole<HTMLInputElement>("textbox", { name: "Find in runbook" })
    fireEvent.change(field, { target: { value } })
    return { commands, field }
  }
  const enter = (field: HTMLElement) => fireEvent.keyDown(field, { key: "Enter" })

  it("searches every part, its title and what is outside them, and leaves out the title bar, the part bar and the links", async () => {
    await page()
    expect(screen.getByTestId("runbook-name").textContent).toBe("needle")
    expect(screen.getByTestId("session-name").textContent).toBe("needle")
    expect(screen.getByRole("navigation", { name: "Parts" }).textContent).toContain("Needle one")
    await act(async () => {
      find("open")
    })
    const type = (value: string) =>
      fireEvent.change(screen.getByRole("textbox", { name: "Find in runbook" }), {
        target: { value },
      })
    type("needle")
    expect(status()).toBe("1 of 6")

    fireEvent.click(
      within(screen.getByRole("navigation", { name: "Previous and next part" })).getByRole(
        "button",
      ),
    )
    await screen.findByText("Part 2 of 2")
    await waitFor(() => expect(status()).toBe("4 of 6 · Needle two"))
    type("second part")
    expect(status()).toBe("1 of 1 · Needle two")
    type("first part")
    expect(status()).toBe("1 of 1 · Needle one")
    await screen.findByText("Part 1 of 2")
  })

  it("counts a match in a closed <details> of a part not shown, and opens it before it goes there", async () => {
    await openAndType(CLOSED, "in a closed part")
    const words = screen.getByText("In a closed part.")
    const details = words.closest("details")!
    const openAsScrolled: boolean[] = []
    words.scrollIntoView = () => void openAsScrolled.push(details.open)
    expect(status()).toBe("1 of 1 · Needle two")
    expect(details.open).toBe(false)
    await waitFor(() => expect(openAsScrolled.length).toBeGreaterThan(0))
    expect(openAsScrolled).not.toContain(false)
    expect(details.open).toBe(true)
    await screen.findByText("Part 2 of 2")
  })

  it("waits behind the command palette, and has the focus again at the same match", async () => {
    const { commands, field } = await openAndType(DOCUMENT, "needle")
    enter(field)
    expect(status()).toBe("2 of 6 · Needle one")
    act(() => commands.setPalette(true))
    const palette = await screen.findByRole("dialog", { name: "Command Palette" })
    for (const mark of Object.keys(FIND_BAR_WAITS)) expect(palette.hasAttribute(mark)).toBe(true)
    await waitFor(() => expect(palette.contains(document.activeElement)).toBe(true))
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await waitFor(() => expect(document.activeElement).toBe(field))
    expect(status()).toBe("2 of 6 · Needle one")
  })

  it("gives a match its focus back after a dialog, and Tab goes on from the match", async () => {
    const link = (value: string): TreeNode => ({
      type: "link",
      url: "https://example.com/words",
      children: [{ type: "text", value }],
    })
    const words: TreeNode = { type: "text", value: " needle " }
    const { commands, field } = await openAndType(
      documentOf("4", [
        { type: "paragraph", children: [link("first link"), words, link("guide link")] },
        p("Other words."),
      ]),
      "needle",
    )
    fireEvent.keyDown(field, { key: "Escape" })
    const paragraph = screen.getByText("guide link").closest("p")!
    expect(document.activeElement).toBe(paragraph)
    expect(screen.getByTestId("runbook-body").querySelectorAll("p[tabindex]")).toHaveLength(1)
    expect(paragraph.hasAttribute("tabindex")).toBe(true)
    act(() => commands.setPalette(true))
    const palette = await screen.findByRole("dialog", { name: "Command Palette" })
    await waitFor(() => expect(palette.contains(document.activeElement)).toBe(true))
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await waitFor(() => expect(document.activeElement).toBe(paragraph))
    expect(screen.queryByRole("dialog")).toBeNull()
    // The key's own action follows from where the key left the focus.
    fireEvent.keyDown(paragraph, { key: "Tab" })
    await userEvent.setup().tab()
    expect(document.activeElement?.textContent).toBe("guide link")
    expect(screen.getByTestId("runbook-body").querySelectorAll("p[tabindex]")).toHaveLength(0)
  })

  it("goes on Enter, pressed at once, to the first match in the count and not past it", async () => {
    const { field } = await openAndType(
      documentOf(
        "5",
        [at(0, p("Words.")), at(1, p("A kettle."), p("Another kettle."))],
        [part(0, "One"), part(1, "Two")],
      ),
      "kettle",
    )
    expect(status()).toBe("1 of 2 · Two")
    expect(screen.getByText("Part 1 of 2")).toBeDefined()
    enter(field)
    expect(status()).toBe("1 of 2 · Two")
    expect(screen.getByText("Part 2 of 2")).toBeDefined()
    enter(field)
    expect(status()).toBe("2 of 2 · Two")
  })

  it("counts from a part gone to by hand without moving the page, and goes on from there", async () => {
    await openAndType(DOCUMENT, "part's needle")
    expect(status()).toBe("1 of 2 · Needle one")
    const words = screen.getByText("Second part's needle.")
    const scrolled: Element[] = []
    words.scrollIntoView = () => void scrolled.push(words)
    fireEvent.click(
      within(screen.getByRole("navigation", { name: "Previous and next part" })).getByRole(
        "button",
      ),
    )
    await waitFor(() => expect(status()).toBe("2 of 2 · Needle two"))
    await act(
      () =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, 400)
        }),
    )
    expect(scrolled).toHaveLength(0)
    act(() => find("next"))
    expect(status()).toBe("2 of 2 · Needle two")
    expect(scrolled.length).toBeGreaterThan(0)
  })

  it("says the count and the part in words to a screen reader, once", async () => {
    await page()
    await act(async () => {
      find("open")
    })
    const row = screen.getByRole("search")
    const region = within(row).getByRole("status")
    expect(region.textContent).toBe("")
    const field = screen.getByRole("textbox", { name: "Find in runbook" })
    fireEvent.change(field, { target: { value: "needle" } })
    enter(field)
    await waitFor(() => expect(region.textContent).toBe("2 of 6, Needle one"))
    const live = [...document.querySelectorAll('[role="status"], [role="alert"], [aria-live]')]
    const counting = live.filter((each) => each.textContent.includes("of 6"))
    expect(counting).toHaveLength(1)
    expect(counting[0] === region).toBe(true)
  })

  it("finds a chapter's title by the words on screen, marks and all, and paints it in the bar", async () => {
    const painted = new Map<string, Set<Range>>()
    Reflect.set(CSS, "highlights", painted)
    Reflect.set(globalThis, "Highlight", class extends Set<Range> {})
    try {
      const title = "Nee\u200bdle one"
      await page(
        Schema.decodeUnknownSync(DocumentView)({
          hash: `sha256:${"2".repeat(64)}`,
          tree: { type: "root", children: [at(0, p("Words.")), at(1, p("More."))] },
          blocks: [part(0, title), part(1, "Two")],
          warnings: [],
        }),
      )
      await act(async () => {
        find("open")
      })
      const bar = () => screen.getByRole("navigation", { name: "Parts" })
      for (const [typed, inBar] of [
        ["one", "one"],
        ["[U+200B]dle", "NeeU+200Bdle one"],
      ] as const) {
        fireEvent.change(screen.getByRole("textbox", { name: "Find in runbook" }), {
          target: { value: typed },
        })
        expect(status()).toBe("1 of 1 · Nee[U+200B]dle one")
        const active = [...painted.get("runbooks-find-active")!][0]!
        expect(bar().contains(active.startContainer)).toBe(true)
        expect(active.toString()).toBe(inBar)
      }
    } finally {
      Reflect.deleteProperty(CSS, "highlights")
      Reflect.deleteProperty(globalThis, "Highlight")
    }
  })

  it("leaves out a hint drawn with visibility: hidden, which keeps its room but shows nothing", async () => {
    await page(HINTED)
    expect(screen.getByText("Install: needle")).toBeDefined()
    await act(async () => {
      find("open")
    })
    fireEvent.change(screen.getByRole("textbox", { name: "Find in runbook" }), {
      target: { value: "needle" },
    })
    expect(status()).toBe("1 of 1")
  })
})
