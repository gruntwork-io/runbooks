import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { Effect, Schema } from "effect"
import type { View } from "@runbooks/blocks/viewMap"
import {
  BlockView,
  DocumentView,
  type EngineClient,
  ViewDataView,
  SessionSummary,
  type ShownView,
  TrustState,
} from "@runbooks/core/protocol"
import { type Live, makeLiveStore } from "./live.ts"
import { fakeFollowing } from "./test-utils/fakeFollowing.ts"
import { installDom } from "./testDom.ts"
import { quickTimers } from "./test-utils/quickTimers.ts"
import { secondClickArrives } from "./test-utils/secondClick.ts"
import { withCanRun } from "./test-utils/canRun.ts"

const uninstall = installDom()
afterAll(uninstall)
// Under 1250 px the contents panel lies over the page.
Reflect.set(window, "matchMedia", () => ({
  matches: false,
  addEventListener: () => {},
  removeEventListener: () => {},
}))
const { act, cleanup, fireEvent, render, screen, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { FollowingContext } = await import("./following.ts")
const { ViewsContext } = await import("./frame.tsx")
const { Runbook } = await import("./runbook.tsx")
const { BlockLink } = await import("./blockLink.tsx")
const { FilesSplit } = await import("./files/filesPanel.tsx")
const { makeWindowCommands, WindowCommandsContext } = await import("./palette/windowCommands.ts")
quickTimers()
afterEach(cleanup)

type TreeNode = DocumentView["tree"]

const RUNBOOK = "/work/demo/runbook.mdx"
const SPAN = { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } }
const session = Schema.decodeUnknownSync(SessionSummary)({
  session: "00000000-0000-7000-8000-000000000001",
  name: "demo",
  path: RUNBOOK,
  blocks: 0,
  openedBy: "person",
})

const p = (...children: TreeNode[]): TreeNode => ({ type: "paragraph", children })
const text = (value: string): TreeNode => ({ type: "text", value })
const at = (index: number, ...children: TreeNode[]): TreeNode => ({
  type: "block",
  index,
  children,
})

const BAD_PROP = {
  _tag: "ConfigError",
  code: "badProp",
  message: "<Part> needs the `title` prop.",
  location: { file: RUNBOOK, span: SPAN },
}

const part = (index: number, title: string | undefined, configured = true) => ({
  ...(configured
    ? { _tag: "Configured", step: false, effects: [], props: { title } }
    : {
        _tag: "Misconfigured",
        step: false,
        errors: [BAD_PROP],
      }),
  index,
  tag: "Part",
  block: "Part",
  class: "display",
  span: SPAN,
  ...(title === undefined ? {} : { title }),
  page: { noun: "part" },
})

const task = (index: number, id: string, more: Record<string, unknown> = {}) => ({
  _tag: "Configured",
  index,
  tag: "Example",
  block: "Example",
  class: "task",
  id,
  span: SPAN,
  step: true,
  effects: [],
  ...more,
})

const BLOCKS = [
  part(0, "One"),
  task(1, "first"),
  part(2, undefined, false),
  task(3, "second"),
  part(4, "Three"),
  task(5, "third"),
  task(6, "fourth"),
  task(7, "outside"),
]

const documentOf = (children: ReadonlyArray<TreeNode>, blocks: ReadonlyArray<unknown> = BLOCKS) =>
  Schema.decodeUnknownSync(DocumentView)({
    hash: `sha256:${"0".repeat(64)}`,
    tree: { type: "root", children },
    blocks,
    warnings: [],
  })

const THREE_CHILDREN: ReadonlyArray<TreeNode> = [
  p(text("Intro. "), { type: "link", url: "#runbook-block-third", children: [text("To third")] }),
  at(0, at(1)),
  at(2, p(text("Untitled text.")), at(3)),
  at(4, at(5), at(6)),
  p(text("After.")),
  at(7),
]

const THREE = documentOf(THREE_CHILDREN)

const viewOf = (block: string, fields: Record<string, unknown> = {}) =>
  Schema.decodeUnknownSync(BlockView)(
    withCanRun({
      block,
      tag: "Example",
      class: "task",
      status: { _tag: "Idle" },
      actions: [],
      outputs: {},
      ...fields,
    }),
  )

const IDLE: Live["blocks"] = new Map(
  ["first", "second", "third", "fourth", "outside"].map((id) => [id, viewOf(id)]),
)

const PartView: View<Schema.Json, Schema.Json, Schema.Json> = ({ props, children }) => (
  <section aria-label={String((props as { title?: unknown }).title)}>{children}</section>
)

const waitingFor = (block: string) => {
  const viewData = Schema.decodeUnknownSync(ViewDataView)({
    _tag: "Waiting",
    by: [{ _tag: "WaitingFor", block, capability: "run" }],
  })
  return viewData._tag === "Waiting" ? viewData.by : []
}

const ENGINE = {
  GetGeneratedFiles: () => Effect.never,
  GetRepositories: () => Effect.never,
} as unknown as EngineClient

function page(
  document: DocumentView = THREE,
  blocks: Live["blocks"] = IDLE,
  shown: ReadonlyMap<number, ShownView> = new Map(),
  views: Readonly<Record<string, View<Schema.Json, Schema.Json, Schema.Json>>> = {},
  into?: HTMLElement,
) {
  const live = makeLiveStore()
  live.set({ blocks, document, shown })
  const following = fakeFollowing({ live })
  render(
    <WindowCommandsContext value={makeWindowCommands(ENGINE, [])}>
      <FollowingContext value={following}>
        <ViewsContext value={{ Part: PartView, ...views }}>
          <FilesSplit engine={ENGINE} session={session.session} document={document}>
            <Runbook session={session} document={document} />
          </FilesSplit>
        </ViewsContext>
      </FollowingContext>
    </WindowCommandsContext>,
    into === undefined ? undefined : { container: into },
  )
  return live
}

const pages = () => [...globalThis.document.querySelectorAll("[data-runbook-page]")]

const hidden = () => pages().map((each) => each.hasAttribute("hidden"))

const start = () => screen.queryByTestId("page-start")

const inFocus = () => globalThis.document.activeElement

const settled = () =>
  act(
    () =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, 50)
      }),
  )

const bar = () => screen.getByRole("navigation", { name: "Parts" })
const position = () => bar().querySelector("p")?.textContent

const pageLink = (name: RegExp) =>
  within(screen.getByRole("navigation", { name: "Previous and next part" })).getByRole("button", {
    name,
  })

const chapterRows = () =>
  within(screen.getByRole("navigation", { name: "Contents" }))
    .getAllByRole("button")
    .filter((item) => item.dataset["key"] !== undefined && item.dataset["kind"] !== "step")

const ticked = (item: Element | undefined) => item?.querySelector("[data-done] > svg") != null

async function scrolls(during: () => Promise<void> | void) {
  const asked: Array<readonly [string, unknown]> = []
  const prototype = globalThis.window.Element.prototype
  const own = prototype.scrollIntoView
  prototype.scrollIntoView = function (this: Element, options?: unknown) {
    asked.push([this.id, options])
  }
  try {
    await during()
  } finally {
    prototype.scrollIntoView = own
  }
  return asked
}

describe("a runbook's pages", () => {
  it("shows one page at a time, the first at the start, every page drawn, and the content outside them with each", () => {
    page()
    expect(hidden()).toEqual([false, true, true])
    expect(screen.getByText(/Intro\./).closest("[data-runbook-page]")).toBeNull()
    expect(screen.getByText("After.").closest("[data-runbook-page]")).toBeNull()
    const outside = globalThis.document.getElementById("runbook-block-outside")
    expect(outside?.closest("[data-runbook-page]")).toBeNull()
    expect(globalThis.document.getElementById("runbook-block-fourth")).not.toBeNull()
    expect(position()).toBe("Part 1 of 3 · One")
    expect(screen.getByRole("region", { name: "One" })).toBeDefined()
    const [first] = pages()
    expect(bar().closest("[data-runbook-page]")).toBeNull()
    expect(first?.lastElementChild?.getAttribute("aria-label")).toBe("Previous and next part")
    expect(
      within(bar())
        .getAllByRole("button")
        .map((button) => [
          button.getAttribute("aria-label") ?? button.textContent,
          button.hasAttribute("disabled"),
        ]),
    ).toEqual([
      ["Contents", false],
      ["Previous part", true],
      ["Next part: Part 2", false],
    ])
    expect(
      within(screen.getByRole("navigation", { name: "Previous and next part" }))
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["NextPart 2"])
  })

  it("puts the bar first, above the line of an ended session, the trust prompt and the issues", () => {
    const live = page()
    const trust = Schema.decodeUnknownSync(TrustState)({ trusted: false, hash: THREE.hash })
    const article = bar().closest("article")
    const places = (...parts: ReadonlyArray<HTMLElement | null>) =>
      parts.map((wanted) => [...article!.children].findIndex((each) => each.contains(wanted)))
    act(() => live.set({ ...live.get(), trust }))
    expect(
      places(
        bar(),
        start(),
        screen.getByRole("region", { name: "Trust this runbook" }),
        screen.getByText("This runbook has issues:"),
      ),
    ).toEqual([0, 1, 2, 3])
    act(() => live.set({ ...live.get(), ended: "The session has ended." }))
    const ended = screen.getByText("The session has ended.")
    expect(places(bar(), start(), ended)).toEqual([0, 1, 2])
    act(() => live.set({ ...live.get(), instructionMode: true }))
    expect(places(bar(), start(), ended, screen.getByText(/instruction mode/i))).toEqual([
      0, 1, 2, 3,
    ])
  })

  it("keeps what stands under the bar within 2rem of it", () => {
    const css = readFileSync(new URL("./app.css", import.meta.url), "utf8")
    expect(Number(/\.page-bar \{[^}]*?\bmb-(\d+)\b/.exec(css)?.[1])).toBeLessThanOrEqual(8)
  })

  it("names each page and where the focus goes by its place, and ‹ and › say where they go", async () => {
    const user = userEvent.setup()
    page()
    expect(start()?.getAttribute("role")).toBe("group")
    expect(start()?.getAttribute("tabindex")).toBe("-1")
    expect(start()?.getAttribute("aria-label")).toBe("Part 1 of 3 · One")
    expect(
      pages().map((each) => [
        each.getAttribute("role"),
        each.ariaLabel ?? each.getAttribute("aria-label"),
      ]),
    ).toEqual([
      ["group", "Part 1 of 3 · One"],
      ["group", "Part 2 of 3 · Part 2"],
      ["group", "Part 3 of 3 · Three"],
    ])
    const titles = () =>
      within(bar())
        .getAllByRole("button")
        .slice(1)
        .map((button) => button.getAttribute("title"))
    expect(titles()).toEqual([null, "Next part: Part 2"])
    await user.click(screen.getByRole("button", { name: "Next part: Part 2" }))
    expect(titles()).toEqual(["Previous part: One", "Next part: Three"])
    await user.click(screen.getByRole("button", { name: "Next part: Three" }))
    expect(titles()).toEqual(["Previous part: Part 2", null])
    expect(start()?.getAttribute("aria-label")).toBe("Part 3 of 3 · Three")
  })

  it("gives the bar's place its title as a tooltip only while it is cut", async () => {
    const user = userEvent.setup()
    page()
    const place = bar().querySelector("p")!
    let needed = 300
    Object.defineProperties(place, {
      scrollWidth: { get: () => needed },
      clientWidth: { get: () => 200 },
    })
    await user.hover(place)
    expect(place.title).toBe("One")
    await user.unhover(place)
    needed = 200
    await user.hover(place)
    expect(place.title).toBe("")
  })

  it("keeps the focus on the page chosen in Contents once the panel is gone, and gives it back to Contents on Escape", async () => {
    const user = userEvent.setup()
    page()
    const contents = screen.getByRole("button", { name: "Contents" })
    const choose = async (number: number) => {
      await user.click(contents)
      await user.click(chapterRows()[number]!)
      await settled()
      expect(screen.queryByRole("navigation", { name: "Contents" })).toBeNull()
    }
    await choose(2)
    expect(inFocus()).toBe(pages()[2] ?? null)
    await choose(1)
    expect(inFocus()).toBe(pages()[1] ?? null)
    await choose(0)
    expect(inFocus()).toBe(start())
    await user.click(contents)
    await user.keyboard("{Escape}")
    await settled()
    expect(inFocus()).toBe(contents)
  })

  it("swallows the repeats of a key held down on a move, and takes the next press", async () => {
    const user = userEvent.setup()
    page()
    screen.getByRole("button", { name: "Next part: Part 2" }).focus()
    await user.keyboard("{Enter}")
    expect(position()).toBe("Part 2 of 3 · Part 2")
    expect(fireEvent.keyDown(inFocus()!, { key: "Enter", repeat: true })).toBe(false)
    expect(fireEvent.keyDown(inFocus()!, { key: "Enter" })).toBe(true)
  })

  it("moves a part at each press of a double click on ›", async () => {
    const user = userEvent.setup()
    page()
    const next = screen.getByRole("button", { name: /^Next part/ })
    await user.click(next)
    expect(secondClickArrives(next)).toBe(true)
    expect(position()).toBe("Part 3 of 3 · Three")
  })

  it.each([
    ["Previous", "Part 1 of 3 · One"],
    ["Next", "Part 3 of 3 · Three"],
  ])("takes no second click of a double click on %s at a page's foot", async (link, to) => {
    const user = userEvent.setup()
    page()
    await user.click(screen.getByRole("button", { name: /^Next part/ }))
    await user.click(pageLink(new RegExp(link)))
    expect(position()).toBe(to)
    expect(secondClickArrives()).toBe(false)
  })

  it("stays on the part a press of the foot's Next shows, through a second click on it", async () => {
    const user = userEvent.setup()
    page()
    await user.click(pageLink(/Next/))
    expect(secondClickArrives(pageLink(/Next/))).toBe(false)
    expect(position()).toBe("Part 2 of 3 · Part 2")
  })

  it("moves with the links, the bar's buttons and Contents, and puts focus on the page shown, or at the start of the first", async () => {
    const user = userEvent.setup()
    page()
    await user.click(
      within(screen.getByRole("navigation", { name: "Previous and next part" })).getByRole(
        "button",
        {
          name: /Next/,
        },
      ),
    )
    expect(position()).toBe("Part 2 of 3 · Part 2")
    expect(hidden()).toEqual([true, false, true])
    expect(globalThis.document.activeElement).toBe(pages()[1] ?? null)
    expect(screen.getByText("Untitled text.")).toBeDefined()

    await user.click(screen.getByRole("button", { name: "Next part: Three" }))
    expect(position()).toBe("Part 3 of 3 · Three")
    expect(screen.getByRole("button", { name: "Next part" })).toHaveProperty("disabled", true)
    expect(
      within(screen.getByRole("navigation", { name: "Previous and next part" }))
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["PreviousPart 2"])
    await user.click(screen.getByRole("button", { name: "Previous part: Part 2" }))
    expect(position()).toBe("Part 2 of 3 · Part 2")

    await user.click(screen.getByRole("button", { name: "Contents" }))
    await settled()
    const items = chapterRows()
    expect(items.map((item) => item.getAttribute("aria-current"))).toEqual([null, "location", null])
    await user.click(items[0]!)
    expect(position()).toBe("Part 1 of 3 · One")
    expect(hidden()).toEqual([false, true, true])
    expect(globalThis.document.activeElement).toBe(start())
  })

  it("counts each page's steps done in Contents, with a mark on one whose steps are all done, and none on a page with none", async () => {
    const user = userEvent.setup()
    const done = { status: { _tag: "Done", outcome: "success" } }
    page(
      THREE,
      new Map([
        ["first", viewOf("first", done)],
        ["second", viewOf("second")],
        ["third", viewOf("third", done)],
        ["fourth", viewOf("fourth")],
      ]),
    )
    await user.click(screen.getByRole("button", { name: "Contents" }))
    const items = chapterRows()
    expect(items.map((item) => item.textContent)).toEqual(["One1/1", "2Part 20/1", "3Three1/2"])
    expect(items.map(ticked)).toEqual([true, false, false])
    expect(items.map((item) => item.querySelector("[data-done]") !== null)).toEqual([
      true,
      false,
      false,
    ])
    cleanup()

    page(documentOf([at(0), at(4, at(5))]), new Map([["third", viewOf("third", done)]]))
    await user.click(screen.getByRole("button", { name: "Contents" }))
    const listed = chapterRows()
    expect(listed.map((item) => item.textContent)).toEqual(["1One", "Three1/1"])
    expect(listed.map(ticked)).toEqual([false, true])
  })

  it("gives a page with a step that can't run no mark, and tells a screen reader how many can't", async () => {
    const user = userEvent.setup()
    const done = { status: { _tag: "Done", outcome: "success" } }
    const broken = {
      _tag: "Misconfigured",
      index: 6,
      tag: "Example",
      block: "Example",
      class: "task",
      id: "fourth",
      span: SPAN,
      step: true,
      errors: [BAD_PROP],
    }
    const document = documentOf(
      THREE_CHILDREN,
      BLOCKS.map((block, index) => (index === 6 ? broken : block)),
    )
    page(document, new Map([["third", viewOf("third", done)]]))
    await user.click(screen.getByRole("button", { name: "Contents" }))
    const third = chapterRows()[2]!
    expect(third.textContent).toBe("3Three1/2")
    expect(third.getAttribute("aria-label")).toBe("Part 3: Three, 1 of 2 steps done, 1 can't run")
    expect(ticked(third)).toBe(false)
  })

  it("counts a step the engine hides in neither done nor total until it shows, and in instruction mode, where nothing hides", async () => {
    const user = userEvent.setup()
    const done = { status: { _tag: "Done", outcome: "success" } }
    const views = new Map([
      ["third", viewOf("third", done)],
      ["fourth", viewOf("fourth")],
    ])
    const fourthHidden = new Map<number, ShownView>([[6, { index: 6, hidden: true }]])
    const third = async () => {
      await user.click(screen.getByRole("button", { name: "Contents" }))
      return chapterRows()[2]?.textContent
    }
    page(THREE, views, fourthHidden)
    expect(await third()).toBe("Three1/1")
    cleanup()
    const live = page(THREE, views, fourthHidden)
    act(() => live.set({ ...live.get(), shown: new Map() }))
    expect(await third()).toBe("3Three1/2")
    cleanup()
    const instructed = page(THREE, views, fourthHidden)
    act(() => instructed.set({ ...instructed.get(), instructionMode: true }))
    expect(await third()).toBe("3Three0/2")
  })

  it("counts a step the person marked done in Contents, in instruction mode only, as the title bar does", async () => {
    const user = userEvent.setup()
    const views = new Map([
      ["first", viewOf("first", { markedDone: true })],
      [
        "third",
        viewOf("third", {
          status: { _tag: "Failed", error: { _tag: "TaskFailed", message: "tofu was not found" } },
          markedDone: true,
        }),
      ],
    ])
    const contents = async (instructionMode: boolean) => {
      const live = page(THREE, views)
      act(() => live.set({ ...live.get(), instructionMode }))
      await user.click(screen.getByRole("button", { name: "Contents" }))
      const listed = chapterRows().map((item) => item.textContent)
      cleanup()
      return listed
    }
    expect(await contents(false)).toEqual(["1One0/1", "2Part 20/1", "3Three0/2"])
    expect(await contents(true)).toEqual(["One1/1", "2Part 20/1", "3Three1/2"])
  })

  it("counts a step whose run finishes the session done only after a clean success, as its frame does", async () => {
    const user = userEvent.setup()
    const finishing = documentOf(
      THREE.tree.children ?? [],
      BLOCKS.map((block, index) =>
        index === 1 ? task(1, "first", { finishesSession: true }) : block,
      ),
    )
    const contents = async (outcome: string) => {
      page(finishing, new Map([["first", viewOf("first", { status: { _tag: "Done", outcome } })]]))
      await user.click(screen.getByRole("button", { name: "Contents" }))
      const first = chapterRows()[0]
      const shown = { text: first?.textContent, mark: ticked(first) }
      cleanup()
      return shown
    }
    expect(await contents("warning")).toEqual({ text: "1One0/1", mark: false })
    expect(await contents("success")).toEqual({ text: "One1/1", mark: true })
  })

  it("opens Contents without adding a <style> element, which the window's CSP refuses", async () => {
    const user = userEvent.setup()
    page()
    const styles = () => globalThis.document.querySelectorAll("style").length
    const before = styles()
    await user.click(screen.getByRole("button", { name: "Contents" }))
    expect(chapterRows()).toHaveLength(3)
    expect(styles()).toBe(before)
  })

  it("names a page by its title as it shows, filled, and one with a blank title by its noun and number", () => {
    const blank = documentOf(
      THREE.tree.children ?? [],
      BLOCKS.map((block) => (block.index === 2 ? part(2, "  ", false) : block)),
    )
    page(
      blank,
      IDLE,
      new Map([[0, { index: 0, title: "One, filled", props: { title: "One, filled" } }]]),
    )
    expect(position()).toBe("Part 1 of 3 · One, filled")
    expect(screen.getByRole("button", { name: "Next part: Part 2" })).toBeDefined()
  })

  it("keeps the page shown when the session reloads its runbook, or shows its last when it has fewer", async () => {
    const user = userEvent.setup()
    const live = page()
    await user.click(screen.getByRole("button", { name: "Next part: Part 2" }))
    await user.click(screen.getByRole("button", { name: "Next part: Three" }))
    const two = documentOf([at(0, at(1)), at(4, at(5), at(6))])
    act(() => live.set({ ...live.get(), document: two }))
    expect(position()).toBe("Part 2 of 2 · Three")
    act(() => live.set({ ...live.get(), document: THREE }))
    expect(position()).toBe("Part 3 of 3 · Three")
  })

  it("draws a runbook with one page, or none, whole, with no bar and no links", () => {
    page(documentOf([at(0, at(1)), p(text("After."))]))
    expect(screen.queryByRole("navigation")).toBeNull()
    expect(start() === null).toBe(true)
    const css = readFileSync(new URL("./app.css", import.meta.url), "utf8")
    const unbarred = ".app-main:has(> .runbook):not(:has(> .runbook > .page-bar))"
    expect(css).toContain(`${unbarred} {\n    scroll-padding-top: 0.5rem;`)
    expect(pages()).toEqual([])
    expect(screen.getByRole("region", { name: "One" })).toBeDefined()
  })

  it("opens the first page at the top, and a later one too unless 100 px or more stand between the bar and its start", async () => {
    const user = userEvent.setup()
    const pane = globalThis.document.createElement("main")
    pane.style.overflowY = "auto"
    let scrollTop = 0
    Object.defineProperty(pane, "scrollTop", {
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value
      },
    })
    globalThis.document.body.append(pane)
    page(THREE, IDLE, new Map(), {}, pane)
    let pageTop = 239
    const prototype = globalThis.window.Element.prototype
    const ownRect = prototype.getBoundingClientRect
    const ownScroll = prototype.scrollIntoView
    const scrolled: Array<readonly [string | null, unknown, number]> = []
    prototype.getBoundingClientRect = function (this: Element) {
      const top = this.hasAttribute("data-runbook-page") ? pageTop : 100
      return DOMRect.fromRect({ y: top, width: 10, height: 40 })
    }
    prototype.scrollIntoView = function (this: Element, options?: unknown) {
      scrolled.push([this.getAttribute("data-runbook-page"), options, scrollTop])
    }
    const ownFrames = [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] as const
    const waiting = new Map<number, FrameRequestCallback>()
    let asked = 0
    globalThis.requestAnimationFrame = (callback) => {
      asked += 1
      waiting.set(asked, callback)
      return asked
    }
    globalThis.cancelAnimationFrame = (id) => void waiting.delete(id)
    const frame = () => {
      const due = [...waiting.values()]
      waiting.clear()
      for (const callback of due) callback(0)
    }
    const press = async (name: string) => {
      scrollTop = 500
      scrolled.length = 0
      await user.click(screen.getByRole("button", { name }))
    }
    try {
      await press("Next part: Part 2")
      expect([scrolled, scrollTop]).toEqual([[], 0])
      pageTop = 240
      await press("Next part: Three")
      expect(scrolled).toEqual([["2", { block: "start" }, 0]])
      await press("Previous part: Part 2")
      await press("Previous part: One")
      expect([scrolled, scrollTop, inFocus() === start()]).toEqual([[], 0, true])

      pageTop = 240
      await press("Next part: Part 2")
      scrolled.length = 0
      scrollTop = 90
      frame()
      expect(scrolled).toEqual([["1", { block: "start" }, 0]])
      await press("Previous part: One")
      scrollTop = 90
      frame()
      expect(scrollTop).toBe(0)
    } finally {
      ;[globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] = ownFrames
      prototype.getBoundingClientRect = ownRect
      prototype.scrollIntoView = ownScroll
      pane.remove()
    }
  })

  it("scrolls a frame taller than the room under the bar to its top, not its middle", async () => {
    const pane = globalThis.document.createElement("main")
    pane.style.overflowY = "auto"
    Object.defineProperty(pane, "clientHeight", { value: 500 })
    globalThis.document.body.append(pane)
    const live = page(THREE, IDLE, new Map(), {}, pane)
    const prototype = globalThis.window.Element.prototype
    const ownRect = prototype.getBoundingClientRect
    let tall = 501
    prototype.getBoundingClientRect = function () {
      return DOMRect.fromRect({ width: 10, height: tall })
    }
    const ask = (block: string) => {
      const approval = { block, approval: block, action: "run" }
      const blocks = new Map([...IDLE, [block, viewOf(block, { approval })]])
      return scrolls(() => act(() => live.set({ ...live.get(), blocks })))
    }
    try {
      expect(await ask("second")).toEqual([
        ["runbook-block-second", { behavior: "smooth", block: "start" }],
      ])
      tall = 500
      expect(await ask("third")).toEqual([
        ["runbook-block-third", { behavior: "smooth", block: "center" }],
      ])
    } finally {
      prototype.getBoundingClientRect = ownRect
      pane.remove()
    }
  })

  it("shows the page a link in the text to a step goes to, then scrolls the step to the middle and focuses it, and drops the second click of a double click", async () => {
    page()
    const link = screen.getByRole("link", { name: "To third" })
    const asked = await scrolls(() => {
      fireEvent.mouseDown(link, { detail: 1 })
      fireEvent.click(link)
    })
    expect(position()).toBe("Part 3 of 3 · Three")
    // As its chapter comes on screen, and again by the landing.
    const middle = ["runbook-block-third", { behavior: "smooth", block: "center" }] as const
    expect(asked).toEqual([middle, middle])
    expect(inFocus()?.id).toBe("runbook-block-third")
    expect(secondClickArrives()).toBe(false)
  })

  const heading = (value: string): TreeNode => ({
    type: "heading",
    depth: 2,
    children: [text(value)],
  })
  const to = (name: string, url: string): TreeNode => ({
    type: "link",
    url,
    children: [text(name)],
  })
  const note = (type: string, ...children: TreeNode[]): TreeNode => ({
    type,
    identifier: "1",
    label: "1",
    children,
  })
  const unseen = (identifier: string): TreeNode => ({
    type: "footnoteDefinition",
    identifier,
    label: identifier,
    children: [p(text("Unseen."))],
  })
  const hiding = (index: number, step: boolean) => ({
    ...task(index, step ? "end" : "gone", step ? {} : { class: "display", step: false, props: {} }),
    tag: "Hides",
    block: "Hides",
  })
  const LINKING = [
    part(0, "One"),
    hiding(1, true),
    { ...task(2, "broken"), _tag: "Misconfigured", errors: [BAD_PROP] },
    part(3, "Two"),
    { ...part(4, "Three"), id: "third" },
    hiding(5, false),
    part(6, "Hand over"),
  ]
  const linking = (links: ReadonlyArray<TreeNode>, added: ReadonlyArray<unknown> = []) =>
    documentOf(
      [
        at(
          0,
          heading("First part"),
          heading("Check it"),
          p({ type: "footnoteReference", identifier: "1", label: "1" }),
          note("footnoteDefinition", p(text("The footnote."))),
          at(1, heading("What to do next"), unseen("2")),
          at(2, heading("Inside broken")),
        ),
        at(3, p(...links)),
        at(
          4,
          heading("Check it"),
          heading("Rollback plan"),
          at(5, heading("A closed note"), unseen("3")),
        ),
        at(6, ...added.map((_, index) => at(LINKING.length + index))),
      ],
      [...LINKING, ...added],
    )
  const HIDES = { Hides: () => null }
  const fromTwo = async (document: DocumentView, into?: HTMLElement) => {
    const live = page(document, IDLE, new Map(), HIDES, into)
    await userEvent.setup().click(screen.getByRole("button", { name: "Next part: Two" }))
    return live
  }
  const linkTo = (name: string) => screen.getByRole("link", { name })
  const landed = () => {
    const focused = inFocus()
    if (focused?.id.startsWith("runbook-block-")) return [position(), focused.id]
    if (focused !== null && focused === start()) return [position(), "the page's start"]
    return [position(), focused?.getAttribute("aria-label") ?? focused?.textContent]
  }
  const ONE = "Part 1 of 4 · One"
  const THIRD = "Part 3 of 4 · Three"
  const LAST = "Part 4 of 4 · Hand over"

  it.each([
    ["a heading of the chapter before", "#first-part", ONE, "First part"],
    ["a heading in another chapter", "#rollback-plan", THIRD, "Rollback plan"],
    ["the second heading of a name", "#check-it-1", THIRD, "Check it"],
    ["a chapter by its id", "#third", THIRD, THIRD],
    ["a chapter by its title", "#hand-over", LAST, LAST],
    ["the top", "#", "Part 2 of 4 · Two", "the page's start"],
    ["a footnote", "#user-content-fn-1", ONE, "1The footnote."],
    ["a heading its step does not draw", "#what-to-do-next", ONE, "runbook-block-end"],
    ["a step that cannot run", "#inside-broken", ONE, "runbook-block-broken"],
    ["a heading no view draws", "#a-closed-note", THIRD, THIRD],
    ["a footnote its step does not draw", "#user-content-fn-2", ONE, "runbook-block-end"],
    ["a footnote no view draws", "#user-content-fn-3", THIRD, THIRD],
  ])(
    "lands a link to %s in its chapter, with the focus there",
    async (name, url, shownPart, focus) => {
      await fromTwo(linking([to(name, url)]))
      fireEvent.click(linkTo(name))
      expect(landed()).toEqual([shownPart, focus])
    },
  )

  it.each([
    ["the top", "#"],
    ["a heading no view draws", "#a-closed-note"],
  ])("scrolls to the very top for a link to %s", async (name, url) => {
    const pane = globalThis.document.createElement("main")
    pane.style.overflowY = "auto"
    globalThis.document.body.append(pane)
    await fromTwo(linking([to(name, url)]), pane)
    pane.scrollTop = 500
    fireEvent.click(linkTo(name))
    expect(pane.scrollTop).toBe(0)
  })

  it.each([
    ["the middle button", "auxclick", { button: 1 }],
    ["Cmd held", "click", { metaKey: true }],
    ["Ctrl held", "click", { ctrlKey: true }],
    ["Shift held", "click", { shiftKey: true }],
  ])("lands a link pressed with %s where a plain press does", async (_, type, init) => {
    await fromTwo(linking([to("there", "#rollback-plan")]))
    const link = linkTo("there")
    fireEvent(link, new MouseEvent(type, { bubbles: true, cancelable: true, ...init }))
    expect(landed()).toEqual([THIRD, "Rollback plan"])
  })

  it("makes a link of a mended address once the runbook is read again", async () => {
    const live = await fromTwo(linking([to("there", "#rollbck-plan")]))
    expect(screen.queryByRole("link", { name: "there", hidden: true })).toBeNull()
    const mended = linking([to("there", "#later")], [task(7, "later")])
    act(() => live.set({ ...live.get(), document: mended }))
    fireEvent.click(linkTo("there"))
    expect(landed()).toEqual([LAST, "runbook-block-later"])
  })

  it("gives the chapter's frame the focus for a link to a runbook's one chapter", async () => {
    const one = documentOf([p(to("the work", "#work")), at(0)], [{ ...part(0, "One"), id: "work" }])
    page(one)
    fireEvent.click(screen.getByRole("link", { name: "the work" }))
    expect(inFocus()?.id).toBe("runbook-block-work")
  })

  it("shows the page a link to a block's frame goes to, then scrolls the frame to the middle and focuses it, as the link's own page is hidden now", async () => {
    const user = userEvent.setup()
    const waiting = {
      status: { _tag: "Blocked", by: [{ _tag: "WaitingFor", block: "fourth", capability: "run" }] },
    }
    page(THREE, new Map([...IDLE, ["first", viewOf("first", waiting)]]))
    const link = screen.getByRole("link", { name: "fourth" })
    link.focus()
    const asked = await scrolls(() => user.click(link))
    expect(position()).toBe("Part 3 of 3 · Three")
    expect(asked).toEqual([["runbook-block-fourth", { behavior: "smooth", block: "center" }]])
    expect(globalThis.document.activeElement?.id).toBe("runbook-block-fourth")
    expect(hidden()).toEqual([true, true, false])
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50)
    })
    expect(globalThis.document.activeElement?.id).toBe("runbook-block-fourth")
  })

  it("scrolls to the frame of a block on the page shown and leaves focus on the link", async () => {
    const user = userEvent.setup()
    const waiting = {
      status: {
        _tag: "Blocked",
        by: [{ _tag: "WaitingFor", block: "outside", capability: "run" }],
      },
    }
    page(THREE, new Map([...IDLE, ["first", viewOf("first", waiting)]]))
    const link = screen.getByRole("link", { name: "outside" })
    const asked = await scrolls(() => user.click(link))
    expect(position()).toBe("Part 1 of 3 · One")
    expect(asked).toEqual([["runbook-block-outside", { behavior: "smooth", block: "center" }]])
    expect(globalThis.document.activeElement).toBe(link)
  })

  it("shows the page a link that focuses its block goes to, as a waiting chip's does, then scrolls the frame to the middle and focuses it", async () => {
    const user = userEvent.setup()
    const Chip: View<Schema.Json, Schema.Json, Schema.Json> = ({ props }) =>
      (props as { readonly chip?: boolean }).chip === true ? (
        <BlockLink block="fourth" onPage={new Set(["fourth"])} focus label="Waits for fourth" />
      ) : null
    const blocks = BLOCKS.map((block) =>
      block.index === 1 ? { ...block, props: { chip: true } } : block,
    )
    page(documentOf(THREE_CHILDREN, blocks), IDLE, new Map(), { Example: Chip })
    const asked = await scrolls(() =>
      user.click(screen.getByRole("link", { name: "Waits for fourth" })),
    )
    expect(position()).toBe("Part 3 of 3 · Three")
    expect(asked).toEqual([["runbook-block-fourth", { behavior: "smooth", block: "center" }]])
    expect(globalThis.document.activeElement?.id).toBe("runbook-block-fourth")
  })

  it("shows the page of a block a view's blockers link to, then scrolls its frame to the middle", async () => {
    const user = userEvent.setup()
    const Waits: View<Schema.Json, Schema.Json, Schema.Json> = ({ props, blockers }) => {
      const { waitsFor } = props as { readonly waitsFor?: string }
      return waitsFor === undefined ? null : blockers?.(waitingFor(waitsFor))
    }
    const blocks = BLOCKS.map((block) =>
      block.index === 1 ? { ...block, props: { waitsFor: "fourth" } } : block,
    )
    page(documentOf(THREE_CHILDREN, blocks), IDLE, new Map(), { Example: Waits })
    const asked = await scrolls(() => user.click(screen.getByRole("link", { name: "fourth" })))
    expect(position()).toBe("Part 3 of 3 · Three")
    expect(asked).toEqual([["runbook-block-fourth", { behavior: "smooth", block: "center" }]])
  })

  it.each([
    ["a run of a task", {}, "run"],
    ["a reset of a form", { class: "form" }, "reset"],
  ])(
    "shows the page of a block an agent asks to approve, for %s, once a request, and keeps focus where it is",
    async (_, kind, action) => {
      const live = page()
      const focused = globalThis.document.activeElement
      const onShown = new Map([
        ...IDLE,
        [
          "first",
          viewOf("first", { approval: { block: "first", approval: "a-0", action: "run" } }),
        ],
      ])
      expect(await scrolls(() => act(() => live.set({ ...live.get(), blocks: onShown })))).toEqual(
        [],
      )
      expect(position()).toBe("Part 1 of 3 · One")
      const asking = new Map([
        ...IDLE,
        [
          "second",
          viewOf("second", { ...kind, approval: { block: "second", approval: "a-1", action } }),
        ],
      ])
      const asked = await scrolls(() => act(() => live.set({ ...live.get(), blocks: asking })))
      expect(position()).toBe("Part 2 of 3 · Part 2")
      expect(asked).toEqual([["runbook-block-second", { behavior: "smooth", block: "center" }]])
      expect(globalThis.document.activeElement).toBe(focused)
      await userEvent.setup().click(screen.getByRole("button", { name: "Previous part: One" }))
      act(() => live.set({ ...live.get(), blocks: new Map(asking) }))
      expect(position()).toBe("Part 1 of 3 · One")
    },
  )

  it("shows the page of a block whose agent's run asks its question, as its answer approves that run; the person's own question moves nothing", async () => {
    const live = page()
    const question = (origin: "person" | "agent") =>
      new Map([
        ...IDLE,
        [
          "second",
          viewOf("second", {
            question: {
              subject: "/work/s/infra",
              subjectLabel: "session/infra",
              heading: "The folder is already there",
              message: "Delete it, or use it as it is.",
              choices: [{ key: "use", label: "Use existing", does: "It uses it as it is." }],
              origin,
            },
          }),
        ],
      ])
    const back = () =>
      userEvent.setup().click(screen.getByRole("button", { name: "Previous part: One" }))
    expect(
      await scrolls(() => act(() => live.set({ ...live.get(), blocks: question("person") }))),
    ).toEqual([])
    expect(position()).toBe("Part 1 of 3 · One")
    const asked = await scrolls(() =>
      act(() => live.set({ ...live.get(), blocks: question("agent") })),
    )
    expect(position()).toBe("Part 2 of 3 · Part 2")
    expect(asked).toEqual([["runbook-block-second", { behavior: "smooth", block: "center" }]])
    await back()
    act(() => live.set({ ...live.get(), blocks: question("agent") }))
    expect(position()).toBe("Part 1 of 3 · One")
    act(() => live.set({ ...live.get(), blocks: IDLE }))
    act(() => live.set({ ...live.get(), blocks: question("agent") }))
    expect(position()).toBe("Part 2 of 3 · Part 2")
  })
})
