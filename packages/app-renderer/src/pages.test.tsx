import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Schema } from "effect"
import type { View } from "@runbooks/blocks/viewMap"
import {
  BlockView,
  DocumentView,
  ViewDataView,
  SessionSummary,
  type ShownView,
} from "@runbooks/core/protocol"
import type { Following } from "./following.ts"
import { type Live, makeLiveStore } from "./live.ts"
import { makeReloadingStore } from "./reload.ts"
import { NO_NEXT_FILES } from "./nextFiles.ts"
import { NO_SCRIPT_FILES } from "./scriptFiles.ts"
import { NO_SESSION_FOLDER } from "./sessionFolder.ts"
import { makeSettingsStore } from "./settings.ts"
import { installDom } from "./testDom.ts"
import { makeTrustingStore } from "./trust.ts"
import { makeNotKeptStore } from "./hidden.ts"

// A runbook's pages (pages.tsx), as the person moves between them, in a
// jsdom page (testDom.ts).
const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, render, screen, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { FollowingContext } = await import("./following.ts")
const { ViewsContext } = await import("./frame.tsx")
const { Runbook } = await import("./runbook.tsx")
const { BlockLink } = await import("./blockLink.tsx")
afterEach(cleanup)

type TreeNode = DocumentView["tree"]

const RUNBOOK = "/work/demo/runbook.mdx"
const SPAN = { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } }
const session = Schema.decodeUnknownSync(SessionSummary)({
  session: "s-1",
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

/** A page block, `Part`, whose noun is "part": titled, or misconfigured with `title` blank or none. */
const part = (index: number, title: string | undefined, configured = true) => ({
  ...(configured
    ? { _tag: "Configured", step: false, effects: [], props: { title } }
    : {
        _tag: "Misconfigured",
        errors: [
          {
            _tag: "ConfigError",
            code: "badProp",
            message: "<Part> needs the `title` prop.",
            location: { file: RUNBOOK, span: SPAN },
          },
        ],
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

/**
 * Intro text with a link to the block `third`, then three parts: "One",
 * holding `first`; an untitled one, misconfigured, holding text and
 * `second`; and "Three", holding `third` and `fourth`. Then text and the
 * block `outside` after them all.
 */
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

/** A document of `children` at the top, and `blocks`. */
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
  Schema.decodeUnknownSync(BlockView)({
    block,
    tag: "Example",
    class: "task",
    status: { _tag: "Idle" },
    actions: [],
    outputs: {},
    ...fields,
  })

const IDLE: Live["blocks"] = new Map(
  ["first", "second", "third", "fourth", "outside"].map((id) => [id, viewOf(id)]),
)

/** A part draws its content as a region named by its title, as Chapter's view does. */
const PartView: View<Schema.Json, Schema.Json, Schema.Json> = ({ props, children }) => (
  <section aria-label={String((props as { title?: unknown }).title)}>{children}</section>
)

/** What view data that waits for `block` to run waits for, as the engine sends it. */
const waitingFor = (block: string) => {
  const viewData = Schema.decodeUnknownSync(ViewDataView)({
    _tag: "Waiting",
    by: [{ _tag: "WaitingFor", block, capability: "run" }],
  })
  return viewData._tag === "Waiting" ? viewData.by : []
}

/** The runbook page over `document`, the engine holding `blocks` and `shown`. */
function page(
  document: DocumentView = THREE,
  blocks: Live["blocks"] = IDLE,
  shown: ReadonlyMap<number, ShownView> = new Map(),
  views: Readonly<Record<string, View<Schema.Json, Schema.Json, Schema.Json>>> = {},
  /** The element it is drawn in, as the window's `.app-main`: the body's own by default. */
  into?: HTMLElement,
) {
  const live = makeLiveStore()
  live.set({ blocks, document, shown })
  const following: Following = {
    live,
    settings: makeSettingsStore(undefined),
    trusting: makeTrustingStore(),
    reloading: makeReloadingStore(),
    scriptFiles: NO_SCRIPT_FILES,
    nextFiles: NO_NEXT_FILES,
    sessionFolder: NO_SESSION_FOLDER,
    act: () => Effect.succeed(undefined),
    enterOutput: () => Effect.succeed(undefined),
    markDone: () => Effect.succeed(undefined),
    enter: () => Effect.succeed({ said: undefined, sequence: undefined }),
    resolve: () => Effect.succeed(undefined),
    trust: () => Effect.void,
    forgetTrust: () => Effect.void,
    reload: () => Effect.void,
    hide: () => Effect.void,
    notKept: makeNotKeptStore(),
    keepWidth: () => Effect.void,
    pickPath: () => Effect.succeed({ _tag: "Cancelled" }),
    previewMarkdown: () =>
      Effect.succeed({ _tag: "Failed", said: "Couldn't preview: No engine answers previews." }),
    lookup: () => Effect.succeed({ _tag: "Failed", said: "No engine answers lookups." }),
  }
  render(
    <FollowingContext value={following}>
      <ViewsContext value={{ Part: PartView, ...views }}>
        <Runbook session={session} document={document} />
      </ViewsContext>
    </FollowingContext>,
    into === undefined ? undefined : { container: into },
  )
  return live
}

/** The pages, in order. */
const pages = () => [...globalThis.document.querySelectorAll("[data-runbook-page]")]

/** Which pages are hidden, in order. */
const hidden = () => pages().map((each) => each.hasAttribute("hidden"))

const bar = () => screen.getByRole("navigation", { name: "Part bar" })
const position = () => bar().querySelector(".page-position")?.textContent

/** Each scroll asked of an element, as its id and options, while `during` runs. */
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
    // A hidden page's blocks are drawn, so they keep what they hold.
    expect(globalThis.document.getElementById("runbook-block-fourth")).not.toBeNull()
    expect(position()).toBe("Part 1 of 3 · One")
    expect(screen.getByRole("region", { name: "One" })).toBeDefined()
    // The bar and the links are the page shown's: its first, then the frame, then the links.
    const [first] = pages()
    expect(first?.firstElementChild?.getAttribute("aria-label")).toBe("Part bar")
    expect(first?.lastElementChild?.getAttribute("aria-label")).toBe("Part pages")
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
      within(screen.getByRole("navigation", { name: "Part pages" }))
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["NextPart 2"])
  })

  it("moves with the links, the bar's buttons and Contents, and puts focus on the page shown", async () => {
    const user = userEvent.setup()
    page()
    await user.click(
      within(screen.getByRole("navigation", { name: "Part pages" })).getByRole("button", {
        name: /Next/,
      }),
    )
    expect(position()).toBe("Part 2 of 3 · Part 2")
    expect(hidden()).toEqual([true, false, true])
    expect(globalThis.document.activeElement).toBe(pages()[1] ?? null)
    // The misconfigured page's content shows under its errors.
    expect(screen.getByText("Untitled text.")).toBeDefined()

    await user.click(screen.getByRole("button", { name: "Next part: Three" }))
    expect(position()).toBe("Part 3 of 3 · Three")
    expect(screen.getByRole("button", { name: "Next part" })).toHaveProperty("disabled", true)
    expect(
      within(screen.getByRole("navigation", { name: "Part pages" }))
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["PreviousPart 2"])
    await user.click(screen.getByRole("button", { name: "Previous part: Part 2" }))
    expect(position()).toBe("Part 2 of 3 · Part 2")

    await user.click(screen.getByRole("button", { name: "Contents" }))
    const contents = screen.getByRole("menu", { name: "Contents" })
    const items = within(contents).getAllByRole("menuitem")
    expect(items.map((item) => item.getAttribute("aria-current"))).toEqual([null, "page", null])
    await user.click(items[0]!)
    expect(position()).toBe("Part 1 of 3 · One")
    expect(hidden()).toEqual([false, true, true])
    expect(globalThis.document.activeElement).toBe(pages()[0] ?? null)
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
    const items = within(screen.getByRole("menu", { name: "Contents" })).getAllByRole("menuitem")
    expect(items.map((item) => item.textContent)).toEqual(["One1/1", "2Part 20/1", "3Three1/2"])
    expect(items.map((item) => within(item).queryByRole("img", { name: "Done" }) !== null)).toEqual(
      [true, false, false],
    )
    // The stylesheet colors a done page's count as done, and no other.
    expect(items.map((item) => item.hasAttribute("data-done"))).toEqual([true, false, false])
    cleanup()

    // A page with no steps has no count, and no mark.
    page(documentOf([at(0), at(4, at(5))]), new Map([["third", viewOf("third", done)]]))
    await user.click(screen.getByRole("button", { name: "Contents" }))
    const listed = within(screen.getByRole("menu", { name: "Contents" })).getAllByRole("menuitem")
    expect(listed.map((item) => item.textContent)).toEqual(["1One", "Three1/1"])
    expect(
      listed.map((item) => within(item).queryByRole("img", { name: "Done" }) !== null),
    ).toEqual([false, true])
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
      const item = within(screen.getByRole("menu", { name: "Contents" })).getAllByRole(
        "menuitem",
      )[2]
      return item?.textContent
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
    expect(await third()).toBe("3Three1/2")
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
      const listed = within(screen.getByRole("menu", { name: "Contents" }))
        .getAllByRole("menuitem")
        .map((item) => item.textContent)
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
      const first = within(screen.getByRole("menu", { name: "Contents" })).getAllByRole(
        "menuitem",
      )[0]
      const shown = {
        text: first?.textContent,
        mark: first !== undefined && within(first).queryByRole("img", { name: "Done" }) !== null,
      }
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
    expect(
      within(screen.getByRole("menu", { name: "Contents" })).getAllByRole("menuitem"),
    ).toHaveLength(3)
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
    expect(pages()).toEqual([])
    expect(screen.getByRole("region", { name: "One" })).toBeDefined()
  })

  it("brings the next page's start to the top of the pane it scrolls in, when the move starts below that start, and moves nothing otherwise", async () => {
    const user = userEvent.setup()
    // The pane that scrolls, as the window's `.app-main`, its top at 100.
    const pane = globalThis.document.createElement("main")
    pane.style.overflowY = "auto"
    globalThis.document.body.append(pane)
    page(THREE, IDLE, new Map(), {}, pane)
    let pageTop = -200
    const prototype = globalThis.window.Element.prototype
    const ownRect = prototype.getBoundingClientRect
    const ownScroll = prototype.scrollIntoView
    // Each element scrolled, as its page number or its tag: a failure prints them.
    const scrolled: Array<readonly [string, unknown]> = []
    prototype.getBoundingClientRect = function (this: Element) {
      const top = this === pane ? 100 : this.hasAttribute("data-runbook-page") ? pageTop : 0
      return DOMRect.fromRect({ y: top, width: 10, height: 10 })
    }
    prototype.scrollIntoView = function (this: Element, options?: unknown) {
      scrolled.push([this.getAttribute("data-runbook-page") ?? this.tagName, options])
    }
    try {
      // The page shown starts above the pane's top: it is brought to it.
      await user.click(screen.getByRole("button", { name: "Next part: Part 2" }))
      expect(position()).toBe("Part 2 of 3 · Part 2")
      expect(hidden()).toEqual([true, false, true])
      expect(scrolled).toEqual([["1", { block: "start" }]])
      // It starts in the pane: nothing scrolls.
      pageTop = 150
      scrolled.length = 0
      await user.click(screen.getByRole("button", { name: "Next part: Three" }))
      expect(position()).toBe("Part 3 of 3 · Three")
      expect(scrolled).toEqual([])
    } finally {
      prototype.getBoundingClientRect = ownRect
      prototype.scrollIntoView = ownScroll
      pane.remove()
    }
  })

  it("shows the page a fragment link goes to, then scrolls to its target, and leaves focus on the link", async () => {
    const user = userEvent.setup()
    page()
    const link = screen.getByRole("link", { name: "To third" })
    const asked = await scrolls(() => user.click(link))
    expect(position()).toBe("Part 3 of 3 · Three")
    expect(asked).toEqual([["runbook-block-third", { behavior: "smooth", block: "start" }]])
    expect(globalThis.document.activeElement).toBe(link)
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
    // Nothing is left for the browser to take it from: the link's page stays hidden.
    expect(hidden()).toEqual([true, true, false])
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50)
    })
    expect(globalThis.document.activeElement?.id).toBe("runbook-block-fourth")
  })

  it("scrolls to the frame of a block on the page shown and leaves focus on the link", async () => {
    const user = userEvent.setup()
    // `outside` is outside every page, so it is on the page shown.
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
    // A task's own view that draws a link that focuses the block it names.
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
    // A task's own view that says what something of its own waits for.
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

  it("shows the page of a block an agent asks to approve, once a request, and keeps focus where it is", async () => {
    const live = page()
    const focused = globalThis.document.activeElement
    // One for a block on the page shown moves nothing.
    const onShown = new Map([
      ...IDLE,
      ["first", viewOf("first", { approval: { block: "first", approval: "a-0", action: "run" } })],
    ])
    expect(await scrolls(() => act(() => live.set({ ...live.get(), blocks: onShown })))).toEqual([])
    expect(position()).toBe("Part 1 of 3 · One")
    const asking = new Map([
      ...IDLE,
      [
        "second",
        viewOf("second", { approval: { block: "second", approval: "a-1", action: "run" } }),
      ],
    ])
    const asked = await scrolls(() => act(() => live.set({ ...live.get(), blocks: asking })))
    expect(position()).toBe("Part 2 of 3 · Part 2")
    expect(asked).toEqual([["runbook-block-second", { behavior: "smooth", block: "center" }]])
    expect(globalThis.document.activeElement).toBe(focused)
    // The same request again, as the window reads the block again, moves nothing.
    await userEvent.setup().click(screen.getByRole("button", { name: "Previous part: One" }))
    act(() => live.set({ ...live.get(), blocks: new Map(asking) }))
    expect(position()).toBe("Part 1 of 3 · One")
  })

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
    // The same question again moves nothing; once it went, the agent's asked again does.
    await back()
    act(() => live.set({ ...live.get(), blocks: question("agent") }))
    expect(position()).toBe("Part 1 of 3 · One")
    act(() => live.set({ ...live.get(), blocks: IDLE }))
    act(() => live.set({ ...live.get(), blocks: question("agent") }))
    expect(position()).toBe("Part 2 of 3 · Part 2")
  })
})
