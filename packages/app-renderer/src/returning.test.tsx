import { afterAll, afterEach, beforeEach, describe, expect, it, jest, spyOn } from "bun:test"
import { Schema } from "effect"
import {
  BlockView,
  DocumentView,
  SessionSummary,
  type ShownView,
  TrustState,
} from "@runbooks/core/protocol"
import { type Live, makeLiveStore } from "./live.ts"
import { fakeFollowing } from "./test-utils/fakeFollowing.ts"
import { installDom } from "./testDom.ts"
import { partIn } from "./test-utils/parts.ts"
import { quickTimers } from "./test-utils/quickTimers.ts"
import { withCanRun } from "./test-utils/canRun.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, render, screen, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { FollowingContext, OpeningContext } = await import("./following.ts")
const { makeOpening, SETTLED } = await import("./opening.ts")
const { RunbookFileNotice } = await import("./fileNotice.tsx")
const { Runbook } = await import("./runbook.tsx")
const { onJumped, onSaid, tellFound, tellJumped, tellWaiting } = await import("./jumps.ts")
const { coverRunbook } = await import("./find/opening.ts")
const { find, findInPage } = await import("./find/commands.ts")
const { landOnTrust } = await import("./step.ts")
const { keepPlace, takePlace } = await import("./place.ts")
const { secondClickArrives } = await import("./test-utils/secondClick.ts")
quickTimers()
type Place = NonNullable<ReturnType<typeof takePlace>>

type TreeNode = DocumentView["tree"]

const HASH = `sha256:${"0".repeat(64)}`
const SPAN = { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } }
const session = Schema.decodeUnknownSync(SessionSummary)({
  session: "00000000-0000-7000-8000-000000000001",
  name: "demo",
  path: "/work/demo/runbook.mdx",
  blocks: 0,
  openedBy: "person",
})

const text = (value: string): TreeNode => ({ type: "text", value })
const heading = (value: string): TreeNode => ({
  type: "heading",
  depth: 2,
  children: [text(value)],
})
const at = (index: number, ...children: TreeNode[]): TreeNode => ({
  type: "block",
  index,
  children,
})

const STEPS = ["first", "second", "third", "fourth", "outside"]
const BLOCKS = [
  ...["One", "Two", "Three"].map((title, index) => ({
    _tag: "Configured",
    index,
    tag: "Part",
    block: "Part",
    class: "display",
    span: SPAN,
    title,
    props: { title },
    step: false,
    effects: [],
    page: { noun: "part" },
  })),
  ...STEPS.map((id, place) => ({
    _tag: "Configured",
    index: place + 3,
    tag: "Example",
    block: "Example",
    class: "task",
    id,
    span: SPAN,
    step: true,
    effects: ["process"],
  })),
  {
    _tag: "Configured",
    index: 8,
    tag: "Note",
    block: "Note",
    class: "display",
    span: SPAN,
    step: false,
    effects: [],
    props: {},
  },
]
const [first, second, third, fourth, outside] = [3, 4, 5, 6, 7].map((index) => at(index))

const documentOf = (...children: TreeNode[]) =>
  Schema.decodeUnknownSync(DocumentView)({
    hash: HASH,
    tree: { type: "root", children },
    blocks: BLOCKS,
    warnings: [],
  })

const intro = [heading("Welcome"), { type: "link", url: "#welcome", children: [text("Elsewhere")] }]
const after = [heading("Notes"), heading("Notes"), outside!]
const chapterOne = at(0, first!, heading("Notes"), heading("Notes"), second!)
const chapterTwo = at(1, heading("Rollback plan"), third!)
const chapterThree = at(2, fourth!)
const THREE = documentOf(...intro, chapterOne, chapterTwo, chapterThree, ...after)

const SCROLLER = 100
const BAR = 40
const CHAPTER_BAR = 'nav[aria-label="Parts"]'
const CHAPTER = 300
const offsets = new Map<string, number>()
let covered = false
let height = 3000

let rewrapped = 0

const layout = () => {
  covered = false
  rewrapped = 0
  height = 3000
  offsets.clear()
  for (const [id, offset] of [
    ["runbook-section-0", 50],
    ["runbook-block-first", 600],
    ["runbook-section-1", 800],
    ["runbook-section-2", 1000],
    ["runbook-block-second", 1200],
    ["runbook-section-3", 600],
    ["runbook-section-4", 1600],
    ["runbook-section-5", 1800],
    ["runbook-block-outside", 2000],
  ] as const)
    offsets.set(id, offset)
}

let pane: HTMLElement
let scrollTop = 0
const scrollable = () => (covered ? 0 : 500)
const moveTo = (top: number) => {
  if (!covered) scrollTop = Math.max(0, Math.min(top, height - scrollable()))
}

const offsetOf = (element: Element): number =>
  element.hasAttribute("data-runbook-page")
    ? (offsets.get("a chapter") ?? CHAPTER)
    : (offsets.get(element.id) ?? 0)
// In a low window, a held reload's notice is in the page and pushes what is under it down.
const HELD_NOTICE = '[data-notice="file"]'
const pushed = () => (pane.querySelector(HELD_NOTICE) === null ? 0 : 200)
const topOf = (element: Element) => SCROLLER + offsetOf(element) + pushed() + rewrapped - scrollTop

const resized = new Set<() => void>()
class Resizes {
  readonly tell: () => void
  constructor(tell: () => void) {
    this.tell = tell
  }
  observe() {
    resized.add(this.tell)
  }
  unobserve() {}
  disconnect() {
    resized.delete(this.tell)
  }
}
const observer = globalThis.ResizeObserver
Reflect.set(globalThis, "ResizeObserver", Resizes)
afterAll(() => void Reflect.set(globalThis, "ResizeObserver", observer))

const flashes: string[] = []
const prototype = window.Element.prototype
const own = {
  animate: prototype.animate,
  getBoundingClientRect: prototype.getBoundingClientRect,
  scrollIntoView: prototype.scrollIntoView,
  checkVisibility: prototype.checkVisibility,
}
Object.assign(prototype, {
  animate(this: Element, [start]: ReadonlyArray<Keyframe>) {
    flashes.push(`${this.id === "" ? "the notice" : this.id}: ${String(start?.["outline"])}`)
  },
  getBoundingClientRect(this: Element) {
    if (this === pane) return DOMRect.fromRect({ y: SCROLLER, height: scrollable() })
    if (covered) return DOMRect.fromRect({})
    if (this.matches(`[aria-label="Trust this runbook"], ${HELD_NOTICE}`))
      return DOMRect.fromRect({ y: SCROLLER - scrollTop, height: 200 })
    if (this.matches(CHAPTER_BAR)) return DOMRect.fromRect({ y: SCROLLER, height: BAR })
    return DOMRect.fromRect({ y: topOf(this), height: 20 })
  },
  scrollIntoView(this: Element) {
    // The window's scroll padding, which a runbook with a chapter bar has.
    moveTo(offsetOf(this) - (pane.querySelector(CHAPTER_BAR) === null ? 0 : BAR + 8))
  },
  checkVisibility(this: Element) {
    if (covered || !this.isConnected) return false
    return this.closest("[hidden], details:not([open]) > :not(summary)") === null
  },
})
afterAll(() => void Object.assign(prototype, own))

const trustOf = Schema.decodeUnknownSync(TrustState)
const trusted = trustOf({ trusted: true, hash: HASH })
const untrusted = trustOf({ trusted: false, hash: HASH })

const viewOf = (block: string, more: Record<string, unknown> = {}) =>
  Schema.decodeUnknownSync(BlockView)(
    withCanRun({
      block,
      tag: "Example",
      class: "task",
      status: { _tag: "Idle" },
      actions: [],
      outputs: {},
      ...more,
    }),
  )

type Change = { readonly [Part in keyof Live]?: Live[Part] | undefined }

interface Opening {
  readonly document?: DocumentView
  readonly place?: Place | undefined
  readonly live?: Partial<Live>
  /** Opened as the window opens a session, not as part of one already on screen. */
  readonly fresh?: boolean
  /** In a low window, the notice about the runbook's file is in the page. */
  readonly low?: boolean
}

function open({
  document = THREE,
  place,
  live: fields = { trust: trusted },
  fresh = false,
  low = false,
}: Opening = {}) {
  scrollTop = 0
  pane = globalThis.document.createElement("main")
  pane.style.overflowY = "auto"
  Object.defineProperties(pane, {
    scrollTop: { get: () => (covered ? 0 : scrollTop), set: moveTo },
    clientHeight: { get: scrollable },
    scrollHeight: { get: () => height },
  })
  globalThis.document.body.append(pane)
  const live = makeLiveStore()
  live.set({ blocks: new Map(STEPS.map((id) => [id, viewOf(id)])), document, ...fields })
  const following = fakeFollowing({ live })
  const opening = fresh ? makeOpening({ live, place }) : SETTLED
  render(
    <FollowingContext value={following}>
      <OpeningContext value={opening}>
        <RunbookFileNotice document={document} session={session}>
          {(notice) => (
            <>
              {low ? <div className="runbook-column-notice">{notice}</div> : null}
              <Runbook session={session} document={document} place={place} />
            </>
          )}
        </RunbookFileNotice>
      </OpeningContext>
    </FollowingContext>,
    { container: pane },
  )
  return (change: Change) => act(() => live.set({ ...live.get(), ...change } as Live))
}

const close = () => {
  cleanup()
  pane.remove()
}

afterEach(() => {
  close()
  window.sessionStorage.clear()
  layout()
  flashes.length = 0
})
layout()

function scroll(top: number, ...events: string[]) {
  moveTo(top)
  for (const name of events.length === 0 ? ["scroll"] : events)
    pane.dispatchEvent(new window.Event(name))
}

function leave(): Place | undefined {
  window.dispatchEvent(new window.Event("pagehide"))
  return takePlace("00000000-0000-7000-8000-000000000001")
}

function reload(opening: Opening = {}) {
  const place = leave()
  close()
  return { place, change: open({ ...opening, place }) }
}

const chapter = () => screen.queryByText(/^Part \d+ of \d+$/)?.textContent?.split(" of ")[0]
const focused = () => {
  const active = globalThis.document.activeElement
  if (active === null || active === globalThis.document.body) return undefined
  return active.id !== "" ? active.id : active.getAttribute("data-runbook-page")
}

const goTo = async (title: string) => {
  const user = userEvent.setup()
  await user.click(screen.getByRole("button", { name: new RegExp(`Next part: ${title}`) }))
}

const inChapter = (where: Place["at"], page = 0): Place => ({
  session: "00000000-0000-7000-8000-000000000001",
  page,
  at: where,
})
const step = (id: string, out = false) => ({ _tag: "Step", id, outside: out }) as const
const titled = (value: string, turn = 0, out = false) =>
  ({ _tag: "Heading", text: value, turn, outside: out }) as const
const TOP = { _tag: "Top" } as const
const AT_CHAPTER = { _tag: "PageStart" } as const

const under = (offset: number) => offset - BAR - 8

describe("a page loaded again comes back to where it was", () => {
  it("puts the last step passed just under the bar, with focus on it, and stays there when loaded once more", () => {
    open()
    scroll(1300)
    const { place } = reload()
    expect(place).toEqual(inChapter(step("second")))
    expect(scrollTop).toBe(under(1200))
    expect(focused()).toBe("runbook-block-second")
    expect(reload().place).toEqual(place)
    expect(scrollTop).toBe(under(1200))
  })

  it("tells headings with the same text apart by their turn, and counts those outside the chapters apart", () => {
    open()
    scroll(under(1000))
    expect(reload().place).toEqual(inChapter(titled("Notes", 1)))
    expect([scrollTop, focused()]).toEqual([under(1000), "runbook-section-2"])
    wheel()
    scroll(1850)
    expect(reload().place).toEqual(inChapter(titled("Notes", 1, true)))
    expect([scrollTop, focused()]).toEqual([under(1800), "runbook-section-5"])
  })

  it("leaves the focus on the heading it came back to while Enter is held", () => {
    press({ key: "Escape" })
    open({ place: inChapter(titled("Notes", 1)) })
    expect(repeatOf("Enter")).toBe(false)
    expect(focused()).toBe("runbook-section-2")
  })

  it("counts a heading's turn in its own chapter, so one added to an earlier chapter shifts nothing", () => {
    offsets.set("runbook-section-3", 700)
    open({ place: inChapter(titled("Rollback plan"), 1) })
    expect(focused()).toBe("runbook-section-3")
    close()
    const edited = documentOf(
      ...intro,
      at(0, heading("Rollback plan"), first!),
      chapterTwo,
      chapterThree,
    )
    offsets.set("runbook-section-2", 700)
    open({ document: edited, place: inChapter(titled("Rollback plan"), 1) })
    expect([scrollTop, focused()]).toEqual([under(700), "runbook-section-2"])
  })

  it("takes the lowest of those passed, and the later in the page of two at one height", () => {
    offsets.set("runbook-section-2", 1210)
    open()
    scroll(1300)
    expect(leave()?.at).toEqual(titled("Notes", 1))
    offsets.set("runbook-section-2", 1200)
    expect(leave()?.at).toEqual(step("second"))
  })

  it("gives the chapter's top before its first heading or step, leaving out the introduction", () => {
    open()
    scroll(350)
    expect(reload().place).toEqual(inChapter(AT_CHAPTER))
    expect([scrollTop, focused()]).toEqual([under(CHAPTER), "0"])
  })

  it("gives a later chapter's top under the bar too where little stands above it", async () => {
    offsets.set("a chapter", 90)
    offsets.set("runbook-block-third", 700)
    open()
    await goTo("Two")
    scroll(150)
    expect(reload().place).toEqual(inChapter(AT_CHAPTER, 1))
    expect([scrollTop, focused()]).toEqual([under(90), "1"])
  })

  it("keeps a chapter's start under the bar as the place, though a heading starts the chapter", () => {
    offsets.set("runbook-section-1", CHAPTER)
    open()
    scroll(under(CHAPTER))
    expect(leave()?.at).toEqual(AT_CHAPTER)
    scroll(under(CHAPTER) + 10)
    expect(leave()?.at).toEqual(titled("Notes"))
  })

  it("gives the page's top from the introduction, with the same chapter below and focus nowhere", async () => {
    open()
    await goTo("Two")
    scroll(100)
    expect(reload().place).toEqual(inChapter(TOP, 1))
    expect([chapter(), scrollTop, focused()]).toEqual(["Part 2", 0, undefined])
  })

  it("tells what follows the page where it landed, for the step count it announces", () => {
    const landed: string[] = []
    const unfollow = onJumped((element) => landed.push(element.id))
    try {
      open({ place: inChapter(step("second")) })
      expect(landed).toEqual(["runbook-block-second"])
      close()
      open({ place: inChapter(AT_CHAPTER) })
      expect(landed).toHaveLength(2)
    } finally {
      unfollow()
    }
  })

  it("keeps nothing once the runbook has left the page, even with a place still waiting", () => {
    open({ place: inChapter(step("second")), live: { trust: untrusted } })
    cleanup()
    expect(leave()).toBeUndefined()
  })

  it("gives the page's top when it all fits in the view", () => {
    height = 500
    open()
    expect(leave()?.at).toEqual(TOP)
  })

  it("takes the lowest thing at the end of the scroll, which the line never reaches", () => {
    height = 2150
    open()
    scroll(height - 500 - 1)
    expect(reload().place).toEqual(inChapter(step("outside", true)))
    expect(scrollTop).toBe(height - 500)
  })

  it("comes back to the same heading, or the page's top, in a runbook with no chapters", () => {
    const flat = documentOf(...intro, first!, heading("Notes"))
    open({ document: flat })
    scroll(850)
    expect(reload({ document: flat }).place).toEqual(inChapter(titled("Notes")))
    expect([scrollTop, focused()]).toEqual([800 - 8, "runbook-section-1"])
    wheel()
    scroll(20)
    expect(reload({ document: flat }).place).toEqual(inChapter(TOP))
    expect(scrollTop).toBe(0)
  })

  it("keeps the place last scrolled to while something covers the runbook, in the same chapter only", async () => {
    open()
    scroll(1300, "scroll", "scrollend")
    covered = true
    scroll(0, "scrollend")
    expect(leave()?.at).toEqual(step("second"))
    covered = false
    await goTo("Two")
    covered = true
    expect(leave()).toEqual(inChapter(AT_CHAPTER, 1))
  })
})

describe("a page that still scrolls as it comes back", () => {
  it.each<[string, Place, number]>([
    ["a step", inChapter(step("second")), under(1200)],
    ["a chapter's start", inChapter(AT_CHAPTER), under(CHAPTER)],
    ["the top", inChapter(TOP), 0],
  ])("is at %s a frame later", async (_, place, top) => {
    open({ place })
    scroll(scrollTop + 90)
    await new Promise((resolve) => {
      requestAnimationFrame(resolve)
    })
    expect(scrollTop).toBe(top)
  })

  it("stays where it is a frame later when the step it came back to has gone from the page", async () => {
    open({ place: inChapter(step("second")) })
    const landed = globalThis.document.getElementById("runbook-block-second")!
    const around = landed.parentElement!
    landed.remove()
    landed.getBoundingClientRect = () => new DOMRect()
    await new Promise((resolve) => {
      requestAnimationFrame(resolve)
    })
    expect(scrollTop).toBe(under(1200))
    around.append(landed)
  })
})

describe("what changed meanwhile", () => {
  it("gives the chapter's top for a heading or step that is gone, or a step moved to another chapter", () => {
    for (const where of [
      titled("Gone"),
      titled("Notes", 2),
      step("gone"),
      step("third"),
      step("first", true),
    ]) {
      open({ place: inChapter(where) })
      expect([scrollTop, focused()]).toEqual([under(CHAPTER), "0"])
      close()
    }
  })

  it("gives the chapter's top for a step hidden now, and never keeps a hidden one", () => {
    const hidden = new Map<number, ShownView>([[4, { index: 4, hidden: true }]])
    open({ place: inChapter(step("second")), live: { trust: trusted, shown: hidden } })
    expect([scrollTop, focused()]).toEqual([under(CHAPTER), "0"])
    scroll(1300)
    expect(leave()?.at).toEqual(titled("Notes", 1))
  })

  it("gives the page's top for a heading gone from a runbook with no chapters", () => {
    open({ document: documentOf(first!), place: inChapter(titled("Gone")) })
    expect([scrollTop, focused()]).toEqual([0, undefined])
  })

  it("opens the last chapter at its top when there are fewer, even if it holds the heading", () => {
    open({
      document: documentOf(...intro, chapterOne, chapterTwo),
      place: inChapter(titled("Rollback plan"), 2),
    })
    expect([chapter(), scrollTop, focused()]).toEqual(["Part 2", under(CHAPTER), "1"])
  })

  const parted = documentOf(at(8, heading("In the part")), first!)
  const folded = documentOf(
    {
      type: "mdxJsxFlowElement",
      name: "details",
      props: {},
      children: [heading("Folded away")],
    },
    first!,
  )
  const inPart = inChapter(titled("In the part"))
  const hiddenPart = new Map<number, ShownView>([[8, { index: 8, hidden: true }]])

  it("comes back to a heading in a part once the session says that the part shows", () => {
    offsets.set("runbook-section-part-0", 700)
    const change = open({ document: parted, place: inPart, live: {} })
    expect([scrollTop, focused()]).toEqual([0, undefined])
    change({ trust: trusted, shown: new Map() })
    expect([scrollTop, focused()]).toEqual([700 - 8, "runbook-section-part-0"])
    expect(leave()).toEqual(inPart)
  })

  it("gives the page's top for a heading in a part that is hidden now", () => {
    offsets.set("runbook-section-part-0", 700)
    open({ document: parted, place: inPart, live: { trust: trusted, shown: hiddenPart } })
    expect([scrollTop, focused()]).toEqual([0, undefined])
  })

  it("opens a closed <details> around the heading it comes back to", () => {
    offsets.set("runbook-section-0", 700)
    open({ document: folded, place: inChapter(titled("Folded away")) })
    expect(pane.querySelector("details")?.open).toBe(true)
    expect([scrollTop, focused()]).toEqual([700 - 8, "runbook-section-0"])
  })

  it.each([
    ["a part shows", "In the part", "runbook-section-part-0", parted],
    ["a <details> folds", "Folded away", "runbook-section-0", folded],
  ])("keeps a heading that %s as the place, and comes back to it", (_, title, id, document) => {
    offsets.set(id, 700)
    const live = { trust: trusted, shown: new Map<number, ShownView>() }
    open({ document, live })
    const details = pane.querySelector("details")
    if (details !== null) details.open = true
    scroll(700 - 8)
    expect(reload({ document, live }).place).toEqual(inChapter(titled(title)))
    expect([scrollTop, focused()]).toEqual([700 - 8, id])
  })

  it("gives the page's top when the chapters are gone altogether", () => {
    open({ document: documentOf(first!), place: inChapter(step("first"), 2) })
    expect([scrollTop, focused()]).toEqual([0, undefined])
  })

  it("still finds a step once the chapters around it are gone", () => {
    open({ document: documentOf(outside!), place: inChapter(step("outside", true)) })
    expect(focused()).toBe("runbook-block-outside")
  })

  it("leaves focus with whatever has it", () => {
    const change = open({ place: inChapter(step("second")), live: { trust: untrusted } })
    const contents = screen.getByRole("button", { name: "Contents" })
    contents.focus()
    change({ trust: trusted })
    expect(scrollTop).toBe(under(1200))
    expect(globalThis.document.activeElement).toBe(contents)
    close()

    const again = open({ place: inChapter(AT_CHAPTER), live: { trust: untrusted } })
    const button = screen.getByRole("button", { name: "Contents" })
    button.focus()
    again({ trust: trusted })
    expect(scrollTop).toBe(under(CHAPTER))
    expect(globalThis.document.activeElement).toBe(button)
  })
})

const HELD = { _tag: "Unreadable", message: "gone" } as const

describe("the runbook redrawn just before the page goes away", () => {
  const renamed = documentOf(
    ...intro,
    chapterOne,
    at(1, heading("Undo plan"), third!),
    chapterThree,
    ...after,
  )
  const fewer = documentOf(...intro, chapterOne, chapterTwo, ...after)
  const unreadable = { _tag: "Unreadable", message: "gone" } as const

  it("keeps the place from before, for a renamed heading", async () => {
    const change = open()
    await goTo("Two")
    scroll(under(600))
    change({ document: renamed })
    expect(leave()).toEqual(inChapter(titled("Rollback plan"), 1))
  })

  it("keeps the place from before, for a chapter that is gone", async () => {
    const change = open()
    await goTo("Two")
    await goTo("Three")
    scroll(under(600))
    change({ document: fewer })
    expect(leave()).toEqual(inChapter(step("fourth"), 2))
  })

  it.each([true, false])(
    "keeps the place from before a held notice, and from before what follows it, in a low window: %p",
    (low) => {
      const change = open({ low })
      scroll(1300)
      change({ reloadHeld: unreadable })
      change({ reloadHeld: undefined, document: documentOf(...intro, at(0, first!)) })
      expect(leave()?.at).toEqual(step("second"))
    },
  )

  it("measures the new runbook once the reload would have come", () => {
    const real = performance.now.bind(performance)
    let later = 0
    const clock = spyOn(performance, "now").mockImplementation(() => real() + later)
    try {
      const change = open()
      scroll(1300)
      change({ document: documentOf(...intro, chapterOne, chapterTwo, chapterThree) })
      scroll(under(800))
      later = 1_900
      expect(leave()?.at).toEqual(step("second"))
      later = 2_100
      expect(leave()?.at).toEqual(titled("Notes"))
      change({ document: THREE })
      scroll(1300)
      expect(leave()?.at).toEqual(titled("Notes"))
    } finally {
      clock.mockRestore()
    }
  })

  it("remembers nothing for a change of trust alone", () => {
    const change = open()
    scroll(1300)
    change({ trust: untrusted })
    scroll(under(800))
    expect(leave()?.at).toEqual(titled("Notes"))
  })

  it("remembers nothing as the session first answers", () => {
    const change = open({ live: {} })
    change({ trust: trusted, document: documentOf(...THREE.tree.children!) })
    scroll(1300)
    expect(leave()?.at).toEqual(step("second"))
  })

  it("forgets it once something is jumped to", () => {
    const change = open()
    scroll(1300)
    change({ document: documentOf(...THREE.tree.children!) })
    scroll(under(800))
    act(() => tellJumped(pane))
    expect(leave()?.at).toEqual(titled("Notes"))
  })
})

describe("a notice about the reload comes first", () => {
  const place = inChapter(step("second"))
  const atTop = () => expect([scrollTop, focused()]).toEqual([0, undefined])
  const returned = () =>
    expect([scrollTop, focused()]).toEqual([under(1200), "runbook-block-second"])

  it.each([
    ["the trust notice", { trust: untrusted }, { trust: trusted }],
    [
      "a held reload's in a low window",
      { trust: trusted, reloadHeld: HELD },
      { reloadHeld: undefined },
    ],
  ] as const)("holds the page at its top under %s, and goes there as it goes", (_, held, gone) => {
    const change = open({ place, live: held, low: true })
    atTop()
    change(gone)
    returned()
  })

  it("goes to its place at once under a held reload's notice, which stands above the page, and stays there as trust is asked for", () => {
    const heard: string[] = []
    const unhear = onSaid((words) => heard.push(words))
    const change = open({ place, live: { trust: trusted, reloadHeld: HELD } })
    returned()
    change({
      reloadHeld: undefined,
      document: documentOf(...THREE.tree.children!),
      trust: untrusted,
    })
    returned()
    expect(screen.getByRole("region", { name: "Trust this runbook" })).toBeDefined()
    expect(heard).toEqual(["Make sure you trust this runbook"])
    unhear()
  })

  it("goes to its place in a low window once the held reload's notice is hidden", async () => {
    open({ place, live: { trust: trusted, reloadHeld: HELD }, low: true })
    atTop()
    await userEvent.setup().click(screen.getByRole("button", { name: "Dismiss" }))
    returned()
  })

  it("holds still in a low window when a trust notice follows a held one", () => {
    const change = open({ place, live: { trust: trusted, reloadHeld: HELD }, low: true })
    change({ reloadHeld: undefined, trust: untrusted })
    atTop()
    change({ trust: trusted })
    returned()
  })

  it("waits for the session's answer, and a scroll before it decides nothing", () => {
    const change = open({ place, live: {} })
    atTop()
    scroll(0)
    expect(leave()).toEqual(place)
    change({ trust: trusted })
    returned()
  })

  it("has none in instruction mode, so it goes there at once", () => {
    open({ place, live: { trust: untrusted, instructionMode: true } })
    returned()
  })

  it("keeps the same place when loaded again with the notice still in view", () => {
    open({ place, live: { trust: untrusted } })
    scroll(150)
    const again = reload({ live: { trust: untrusted } })
    expect(again.place).toEqual(place)
    atTop()
    again.change({ trust: trusted })
    returned()
  })

  it("keeps the same place when loaded again while something covers the notice", () => {
    open({ place, live: { trust: untrusted } })
    covered = true
    expect(leave()).toEqual(place)
  })

  it("leaves a person who scrolled past the notice where they are, and keeps that place", () => {
    const change = open({ place, live: { trust: untrusted } })
    scroll(under(800))
    expect(leave()?.at).toEqual(titled("Notes"))
    change({ trust: trusted })
    expect([scrollTop, focused()]).toEqual([under(800), undefined])
  })

  it("goes there when the person scrolled back up to the notice", () => {
    const change = open({ place, live: { trust: untrusted } })
    scroll(900)
    scroll(0)
    change({ trust: trusted })
    returned()
  })

  const stays = (change: (next: Change) => void) => {
    expect(leave()).not.toEqual(place)
    const before = scrollTop
    screen.getByRole("button", { name: "I trust this runbook" }).focus()
    change({ trust: trusted })
    expect(scrollTop).toBe(before)
    expect(globalThis.document.activeElement === partIn(pane, "trust-after")).toBe(true)
  }

  it("drops the place once another chapter is gone to", async () => {
    const change = open({ place, live: { trust: untrusted } })
    await goTo("Two")
    await userEvent.setup().click(screen.getByRole("button", { name: /Previous part/ }))
    stays(change)
  })

  it("goes back from the notice to where the person was, after a held reload that was back at its place already", () => {
    const change = open({ place, live: { trust: trusted, reloadHeld: HELD } })
    change({ reloadHeld: undefined, trust: untrusted })
    returned()
    scroll(0, "wheel", "scroll")
    change({ trust: trusted })
    returned()
  })

  it.each([
    ["a held reload", { reloadHeld: HELD }, { reloadHeld: undefined }],
    ["a save", {}, {}],
  ] as const)(
    "goes back to where the person was when trust is asked for after %s",
    async (_, held, gone) => {
      const change = open()
      await goTo("Two")
      scroll(under(600))
      change(held)
      change({ ...gone, document: documentOf(...THREE.tree.children!), trust: untrusted })
      scroll(0, "wheel", "scroll")
      change({ trust: trusted })
      expect([chapter(), scrollTop]).toEqual(["Part 2", under(600)])
    },
  )

  it("stays in the chapter an agent's request shows from the notice that a save brought", () => {
    const change = open()
    scroll(under(800))
    change({ document: documentOf(...THREE.tree.children!), trust: untrusted })
    change({
      blocks: new Map([
        ["third", viewOf("third", { approval: { block: "third", approval: "a", action: "run" } })],
      ]),
    })
    const before = scrollTop
    change({ trust: trusted })
    expect([chapter(), scrollTop]).toEqual(["Part 2", before])
  })

  it("drops the place once the page goes to another chapter for an agent's request", () => {
    const change = open({ place, live: { trust: untrusted } })
    change({
      blocks: new Map([
        ["third", viewOf("third", { approval: { block: "third", approval: "a", action: "run" } })],
      ]),
    })
    expect(chapter()).toBe("Part 2")
    stays(change)
  })

  it("drops the place once something else is jumped to", () => {
    const change = open({ place, live: { trust: untrusted } })
    act(() => tellJumped(pane))
    stays(change)
  })

  it("keeps the place through a click that goes nowhere, and a look-alike notice in the runbook", async () => {
    const change = open({ place, live: { trust: untrusted } })
    await userEvent.setup().click(screen.getByRole("heading", { name: "Welcome" }))
    inRunbook().insertAdjacentHTML("beforeend", '<p class="trust"></p>')
    change({ trust: trusted })
    returned()
  })

  it("drops the place once a link within the page is followed", async () => {
    const change = open({ place, live: { trust: untrusted } })
    await userEvent.setup().click(screen.getByRole("link", { name: "Elsewhere" }))
    stays(change)
  })

  it("takes a focus on the scroller itself as free for the step it returns to", () => {
    const change = open({ place, live: { trust: untrusted } })
    pane.className = "app-main"
    pane.tabIndex = -1
    pane.focus()
    change({ trust: trusted })
    returned()
  })

  it("is what the page kept, not one a session without this notice kept before", () => {
    keepPlace(inChapter(TOP))
    open({ place, live: { trust: untrusted } })
    expect(leave()).toEqual(place)
  })
})

const press = (init: KeyboardEventInit) =>
  globalThis.document.body.dispatchEvent(
    new window.KeyboardEvent("keydown", { bubbles: true, ...init }),
  )
const wheel = () => pane.dispatchEvent(new window.Event("wheel"))
const pointer = (on: Element) =>
  on.dispatchEvent(new window.Event("pointerdown", { bubbles: true }))
const inRunbook = () => partIn(pane, "runbook-body")!

describe("moving on one's own after the runbook is redrawn", () => {
  const redrawn = () => {
    const change = open()
    scroll(1300)
    change({ document: documentOf(...THREE.tree.children!) })
    scroll(under(800))
  }

  it.each<[string, () => void]>([
    ["the wheel", wheel],
    ["a press in the runbook", () => pointer(inRunbook())],
    ["a key", () => press({ key: "PageDown" })],
    ["a key that selects", () => press({ key: "Enter" })],
    ["a held arrow", () => press({ key: "ArrowDown", repeat: true })],
  ])("keeps where the person is now after %s", (_, move) => {
    redrawn()
    move()
    expect(leave()?.at).toEqual(titled("Notes"))
  })

  it.each<[string, KeyboardEventInit]>([
    ["Command alone", { key: "Meta", metaKey: true }],
    ["Control alone", { key: "Control", ctrlKey: true }],
    ["Shift alone", { key: "Shift", shiftKey: true }],
    ["Command R", { key: "r", metaKey: true }],
    ["Control R", { key: "r", ctrlKey: true }],
    ["Command Shift R", { key: "R", metaKey: true, shiftKey: true }],
    ["Control Shift R", { key: "R", ctrlKey: true, shiftKey: true }],
    ["R held after Command came up", { key: "r", repeat: true }],
    ["Enter held from a menu", { key: "Enter", repeat: true }],
  ])("still keeps the place from before the redraw through %s", (_, key) => {
    redrawn()
    press(key)
    expect(leave()?.at).toEqual(step("second"))
  })

  it("still keeps the place from before the redraw through a press outside the runbook", () => {
    redrawn()
    pointer(globalThis.document.body)
    expect(leave()?.at).toEqual(step("second"))
  })

  it("never drops a place waiting under a notice", () => {
    const change = open({ place: inChapter(step("second")), live: { trust: untrusted } })
    wheel()
    pointer(inRunbook())
    press({ key: "PageDown" })
    change({ trust: trusted })
    expect([scrollTop, focused()]).toEqual([under(1200), "runbook-block-second"])
  })
})

const cover = () => {
  covered = true
  scroll(0, "scroll", "scrollend")
}
const uncover = () => {
  covered = false
  act(() => resized.forEach((tell) => tell()))
}
const field = (html = "<input>") => {
  inRunbook().insertAdjacentHTML("beforeend", html)
  const added = inRunbook().lastElementChild as HTMLElement
  added.focus()
  return added
}
const heldAt = () =>
  open({
    place: inChapter(step("second")),
    live: { trust: trusted, reloadHeld: HELD },
    low: true,
  })
const back = () => expect([scrollTop, focused()]).toEqual([under(1200), "runbook-block-second"])

describe("the runbook covered while a notice is on it", () => {
  it("goes to the place once on screen again when the notice went meanwhile", () => {
    const change = heldAt()
    covered = true
    change({ reloadHeld: undefined })
    expect(focused()).toBeUndefined()
    expect(leave()).toEqual(inChapter(step("second")))
    uncover()
    back()
  })

  it("takes no scroll while covered to mean the notice was scrolled past", () => {
    const change = heldAt()
    cover()
    uncover()
    change({ reloadHeld: undefined })
    back()
  })

  it("stays where the person had scrolled past the notice", () => {
    const change = heldAt()
    scroll(under(800))
    cover()
    change({ reloadHeld: undefined })
    uncover()
    expect([scrollTop, focused()]).toEqual([under(800), undefined])
  })
})

describe("Find showing a runbook that was covered as the page loaded", () => {
  const shownByFind = () => {
    covered = true
    open({ place: inChapter(step("second")) })
    covered = false
    act(() => coverRunbook(false))
  }

  it("is at the place from before by the time Find scrolls, and tells no jump", () => {
    const jumped = jest.fn()
    const unfollow = onJumped(jumped)
    shownByFind()
    expect([scrollTop, jumped.mock.calls.length]).toEqual([under(1200), 0])
    unfollow()
  })

  it("stays on the match as the page changes size", () => {
    shownByFind()
    scroll(1700)
    act(() => tellFound(inRunbook()))
    act(() => resized.forEach((tell) => tell()))
    expect(scrollTop).toBe(1700)
  })
})

describe("a notice that goes while a field has the focus", () => {
  it.each([
    ["an input", "<input>"],
    ["a text area", "<textarea></textarea>"],
    ["editable text", '<div contenteditable="true" tabindex="0"></div>'],
  ])("leaves the page where it is, in %s, and after it loses the focus", (_, html) => {
    const change = heldAt()
    const typing = field(html)
    change({ reloadHeld: undefined })
    expect([scrollTop, globalThis.document.activeElement === typing]).toEqual([0, true])
    typing.blur()
    change({ trust: trustOf({ trusted: true, hash: HASH }) })
    uncover()
    expect([scrollTop, focused()]).toEqual([0, undefined])
    expect(leave()?.at).toEqual(TOP)
  })

  it("is decided once the runbook is back on screen: a field left by then doesn't count", () => {
    const change = heldAt()
    const typing = field()
    covered = true
    change({ reloadHeld: undefined })
    typing.blur()
    uncover()
    back()
  })

  it("is decided once the runbook is back on screen: a field focused by then does", () => {
    const change = heldAt()
    covered = true
    change({ reloadHeld: undefined })
    expect(focused()).toBeUndefined()
    const typing = field()
    uncover()
    typing.blur()
    uncover()
    expect([scrollTop, focused()]).toEqual([0, undefined])
  })

  it("is no reason to stay when there was no notice", () => {
    const elsewhere = globalThis.document.body.appendChild(
      globalThis.document.createElement("input"),
    )
    elsewhere.focus()
    open({ place: inChapter(step("second")) })
    expect(scrollTop).toBe(under(1200))
    elsewhere.remove()
  })
})

describe("a runbook drawn anew under a held reload's notice", () => {
  it("keeps its field and the focus in it as the notice goes, and leaves the page at its top", () => {
    const item = { type: "listItem", checked: false, children: [text("Noted")] }
    const list = { type: "list", children: [item] }
    const document = documentOf(list, ...THREE.tree.children!)
    const change = open({
      document,
      place: inChapter(step("second")),
      live: { document, trust: trusted, reloadHeld: HELD },
      low: true,
    })
    const typing = inRunbook().querySelector("input")!
    pointer(typing)
    typing.focus()
    scroll(0)
    change({
      reloadHeld: undefined,
      document: { ...document, hash: DocumentView.fields.hash.make(`sha256:${"1".repeat(64)}`) },
    })
    expect(inRunbook().querySelector("input") === typing).toBe(true)
    expect(globalThis.document.activeElement === typing).toBe(true)
    expect(scrollTop).toBe(0)
  })

  it("keeps a form's own field and the focus in it", () => {
    const documentAt = (hash: string) =>
      Schema.decodeUnknownSync(DocumentView)({
        hash,
        tree: { type: "root", children: [at(0)] },
        blocks: [{ ...BLOCKS[3], index: 0, id: "who", class: "form", effects: [] }],
        warnings: [],
      })
    const owner = {
      name: "owner",
      type: "string",
      description: { type: "root", children: [] },
      required: true,
      sensitive: false,
      validations: [],
      reviewed: false,
      linkedDefault: false,
      unresolved: [],
    }
    const who = viewOf("who", { class: "form", actions: ["setValues"], fields: [owner] })
    const document = documentAt(HASH)
    const change = open({
      document,
      live: { blocks: new Map([["who", who]]), document, trust: trusted, reloadHeld: HELD },
    })
    const typing = screen.getByRole("textbox")
    typing.focus()
    change({ reloadHeld: undefined, document: documentAt(`sha256:${"1".repeat(64)}`) })
    expect(globalThis.document.activeElement === typing).toBe(true)
  })
})

describe("two elements with one id", () => {
  it("takes the first in the page, so one in the introduction hides a step below", () => {
    height = 2150
    open()
    inRunbook().insertAdjacentHTML("afterbegin", '<p id="runbook-block-outside"></p>')
    scroll(height - 500)
    expect(leave()?.at).toEqual(titled("Notes", 1, true))
  })
})

const resize = () => act(() => resized.forEach((tell) => tell()))
const rewrap = (by = 700) => {
  rewrapped += by
  height += 2 * by
  resize()
}
const blur = () => act(() => (globalThis.document.activeElement as HTMLElement | null)?.blur())
const asking = (block: string) =>
  new Map([[block, viewOf(block, { approval: { block, approval: block, action: "run" } })]])

describe("the column resized after the page has gone back", () => {
  const flat = documentOf(...intro, first!, heading("Notes"))

  it.each<[string, Opening, number]>([
    ["a step", { place: inChapter(step("second")) }, under(1200)],
    ["a heading", { place: inChapter(titled("Notes", 1)) }, under(1000)],
    ["a chapter's top", { place: inChapter(AT_CHAPTER) }, under(CHAPTER)],
    ["a heading that is gone", { place: inChapter(titled("Gone")) }, under(CHAPTER)],
    ["a runbook with no chapters", { document: flat, place: inChapter(titled("Notes")) }, 792],
  ])("keeps %s where it was put, with no focus or announcement again", (_, opening, top) => {
    const landed: Element[] = []
    const unfollow = onJumped((element) => landed.push(element))
    try {
      open(opening)
      expect(scrollTop).toBe(top)
      blur()
      rewrap()
      expect([scrollTop, focused(), landed.length]).toEqual([top + 700, undefined, 1])
      rewrap(-300)
      expect(scrollTop).toBe(top + 400)
    } finally {
      unfollow()
    }
  })

  it("leaves the page's top at the top", () => {
    open({ place: inChapter(TOP) })
    rewrap()
    expect(scrollTop).toBe(0)
  })

  it("keeps the place gone to once a notice has gone", () => {
    const change = heldAt()
    change({ reloadHeld: undefined })
    rewrap()
    expect(scrollTop).toBe(under(1200) + 700)
  })

  it("waits while something covers the runbook", () => {
    open({ place: inChapter(step("second")) })
    covered = true
    rewrap()
    covered = false
    expect(scrollTop).toBe(under(1200))
    resize()
    expect(scrollTop).toBe(under(1200) + 700)
  })

  it("leaves the page be once what was returned to has left it", () => {
    const change = open({ place: inChapter(step("second")) })
    change({ document: documentOf(...intro, at(0, first!), chapterTwo) })
    const before = scrollTop
    rewrap()
    expect(scrollTop).toBe(before)
  })

  it.each<[string, () => void]>([
    ["the wheel in the runbook", wheel],
    [
      "the wheel outside it",
      () => globalThis.document.body.dispatchEvent(new window.Event("wheel", { bubbles: true })),
    ],
    ["a press in the runbook", () => pointer(inRunbook())],
    ["a press outside it", () => pointer(globalThis.document.body)],
    ["a key", () => press({ key: "PageDown" })],
    ["a jump", () => act(() => tellJumped(pane))],
    ["Find from the menu", () => act(() => findInPage())],
    ["Find Next from the menu", () => act(() => find("next"))],
  ])("never pulls the page back after %s", (_, move) => {
    open({ place: inChapter(step("second")) })
    move()
    scroll(100)
    rewrap()
    expect(scrollTop).toBe(100)
    expect(leave()?.at).toEqual(TOP)
  })

  it("never pulls the page back after another chapter shows, or that one again", () => {
    const change = open({ place: inChapter(step("second")) })
    change({ blocks: asking("third") })
    expect(chapter()).toBe("Part 2")
    change({ blocks: asking("second") })
    expect(chapter()).toBe("Part 1")
    scroll(100)
    rewrap()
    expect(scrollTop).toBe(100)
  })

  it.each<[string, KeyboardEventInit]>([
    ["Command alone", { key: "Meta", metaKey: true }],
    ["Command R", { key: "r", metaKey: true }],
    ["Control Shift R", { key: "R", ctrlKey: true, shiftKey: true }],
    ["R held after Command came up", { key: "r", repeat: true }],
    ["Enter held from a menu", { key: "Enter", repeat: true }],
  ])("still holds the place through %s", (_, key) => {
    open({ place: inChapter(step("second")) })
    press(key)
    rewrap()
    expect(scrollTop).toBe(under(1200) + 700)
  })

  it("stops by itself after ten seconds", () => {
    jest.useFakeTimers()
    try {
      open({ place: inChapter(step("second")) })
      act(() => void jest.advanceTimersByTime(9_999))
      rewrap()
      expect(scrollTop).toBe(under(1200) + 700)
      act(() => void jest.advanceTimersByTime(1))
      rewrap()
      expect(scrollTop).toBe(under(1200) + 700)
    } finally {
      jest.useRealTimers()
    }
  })

  it("watches nothing once the runbook has left the page", () => {
    open({ place: inChapter(step("second")) })
    cleanup()
    expect(resized.size).toBe(0)
  })
})

describe("loaded again before the column has resized", () => {
  const place = inChapter(step("second"))

  it("keeps one place through five reloads, each followed by a resize", () => {
    open({ place })
    for (let turn = 0; turn < 5; turn++) {
      expect(reload().place).toEqual(place)
      rewrap()
      expect(scrollTop).toBe(under(1200) + 700)
      rewrapped = 0
      height = 3000
      resize()
    }
  })

  it("keeps the place gone to near the end of the page, not the lowest thing in it", () => {
    const flat = documentOf(...intro, first!, heading("Notes"))
    height = 1000
    open({ document: flat, place: inChapter(step("first")) })
    for (let turn = 0; turn < 5; turn++) {
      expect(scrollTop).toBe(500)
      expect(reload({ document: flat }).place).toEqual(inChapter(step("first")))
    }
    rewrap()
    expect(scrollTop).toBe(600 + 700 - 8)
  })

  it.each<[string, Place, Place]>([
    ["a heading that is gone", inChapter(titled("Gone")), inChapter(AT_CHAPTER)],
    ["a chapter that is gone", inChapter(step("second"), 7), inChapter(AT_CHAPTER, 2)],
  ])("keeps what is on screen after %s", (_, gone, now) => {
    offsets.set("runbook-block-fourth", 900)
    open({ place: gone })
    expect(leave()).toEqual(now)
  })

  it("measures again once the person has moved", () => {
    open({ place })
    wheel()
    scroll(under(800))
    expect(leave()?.at).toEqual(titled("Notes"))
  })
})

describe("a page left after a jump", () => {
  const stepJumpedTo = () => {
    const change = open()
    scroll(under(800))
    act(() => tellJumped(globalThis.document.getElementById("runbook-block-second")!))
    return change
  }

  it("keeps the step jumped to, though an earlier mark is at the line", () => {
    stepJumpedTo()
    scroll(under(800))
    expect(leave()?.at).toEqual(step("second"))
  })

  it.each<[string, () => void]>([
    ["the wheel", wheel],
    ["a press on the scroller", () => pointer(pane)],
    ["a key that scrolls", () => press({ key: "PageUp" })],
    ["Find going to a match", () => tellFound(undefined)],
    ["a Find command", () => find("next")],
  ])("measures the page after %s", (_, move) => {
    stepJumpedTo()
    move()
    expect(leave()?.at).toEqual(titled("Notes"))
  })

  it("keeps the step through a key that doesn't scroll", () => {
    stepJumpedTo()
    press({ key: "Enter" })
    expect(leave()?.at).toEqual(step("second"))
  })

  it("measures the page once the step jumped to is hidden", () => {
    stepJumpedTo()
    globalThis.document.getElementById("runbook-block-second")!.hidden = true
    expect(leave()?.at).toEqual(titled("Notes"))
  })

  it("measures the page once Tab has gone on from the step jumped to", () => {
    offsets.set("runbook-block-second", 620)
    open()
    scroll(under(600))
    act(() => tellJumped(globalThis.document.getElementById("runbook-block-first")!))
    press({ key: "Tab" })
    scroll(under(620))
    expect(leave()?.at).toEqual(step("second"))
  })

  it("measures the page once the step jumped to is out of view with no key or wheel", () => {
    stepJumpedTo()
    offsets.set("runbook-block-second", 2500)
    expect(leave()?.at).toEqual(titled("Notes"))
  })

  it("keeps a step the page is still on its way to", () => {
    open()
    act(() => tellJumped(globalThis.document.getElementById("runbook-block-second")!))
    scroll(300)
    expect(leave()?.at).toEqual(step("second"))
  })

  it("measures the page once it has scrolled to the step jumped to and past it", () => {
    open()
    act(() => tellJumped(globalThis.document.getElementById("runbook-block-second")!))
    scroll(under(1200))
    scroll(0)
    expect(leave()?.at).toEqual(TOP)
  })

  it("drops the step once the chapter changes, though its own shows again", () => {
    const change = stepJumpedTo()
    const asks = (block: string) =>
      change({
        blocks: new Map([
          [block, viewOf(block, { approval: { block, approval: block, action: "run" } })],
        ]),
      })
    asks("third")
    expect(chapter()).toBe("Part 2")
    asks("first")
    expect(chapter()).toBe("Part 1")
    scroll(under(800))
    expect(leave()?.at).toEqual(titled("Notes"))
  })
})

describe("after you trust", () => {
  const waits = () =>
    new Map(
      STEPS.map((id) => [
        id,
        viewOf(id, { status: { _tag: "Blocked", by: [{ _tag: "Untrusted" }] } }),
      ]),
    )
  const notTrusted: Partial<Live> = { trust: untrusted, blocks: waits() }
  const button = () => screen.getByRole("button", { name: "I trust this runbook" })
  const linkOf = (id: string) =>
    within(globalThis.document.getElementById(`runbook-block-${id}`)!).getByRole("button", {
      name: "Go to the trust notice",
    })

  // The link's landing on the notice scrolls to it.
  const toNotice = async (id: string) => {
    await userEvent.setup().click(linkOf(id))
    scroll(0)
  }

  async function trustNow(change: (next: Change) => void) {
    change({ trust: trusted })
    await act(async () => {})
  }

  let said: string[] = []
  let landed: Array<readonly [string, string | undefined]> = []
  let unhear: () => void
  beforeEach(() => {
    said = []
    landed = []
    const unsaid = onSaid((words) => said.push(words))
    const unjumped = onJumped((element, before) => landed.push([element.id, before]))
    unhear = () => {
      unsaid()
      unjumped()
    }
  })
  afterEach(() => unhear())

  it("puts the link on each step's line, and takes the page to the notice with it, telling no jump", async () => {
    open({ live: notTrusted })
    expect(screen.getAllByRole("button", { name: "Go to the trust notice" })).toHaveLength(3)
    expect(linkOf("first").closest("p")?.textContent).toBe(
      "Nothing runs until you trust this runbook. Go to the trust notice",
    )
    scroll(700)
    await userEvent.setup().click(linkOf("first"))
    expect(secondClickArrives()).toBe(false)
    expect(globalThis.document.activeElement?.getAttribute("aria-label")).toBe("Trust this runbook")
    expect(landed).toEqual([])
  })

  it("has no line and no link once the session has ended", () => {
    const change = open({ live: notTrusted })
    change({ ended: "This session is closed." })
    expect(screen.queryByRole("button", { name: "Go to the trust notice" })).toBeNull()
    expect(pane.textContent).not.toContain("Nothing runs until you trust")
  })

  it("holds back a held key's repeats from the link and from the button", async () => {
    open({ live: notTrusted })
    const held = () => {
      const again = new window.KeyboardEvent("keydown", {
        key: "Enter",
        repeat: true,
        cancelable: true,
      })
      window.dispatchEvent(again)
      return again.defaultPrevented
    }
    const release = () =>
      window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape" }))
    release()
    expect(held()).toBe(false)
    await userEvent.setup().click(linkOf("first"))
    expect(held()).toBe(true)
    release()
    expect(held()).toBe(false)
    await userEvent.setup().click(button())
    expect(held()).toBe(true)
    release()
  })

  it("goes back to the step whose link was pressed, and says so ahead of where it landed", async () => {
    const change = open({ live: notTrusted })
    scroll(700)
    await toNotice("second")
    button().focus()
    await trustNow(change)
    expect(focused()).toBe("runbook-block-second")
    expect(landed).toEqual([["runbook-block-second", "Runbook trusted"]])
    expect(said).toEqual([])
    expect(flashes).toEqual([
      "the notice: 3px solid var(--color-warning)",
      "runbook-block-second: 3px solid var(--color-info)",
    ])
  })

  it("goes to the place a reload left, and says so, when no link was pressed", async () => {
    const change = open({ place: inChapter(step("second")), live: notTrusted })
    button().focus()
    await trustNow(change)
    expect([scrollTop, focused()]).toEqual([under(1200), "runbook-block-second"])
    expect(landed).toEqual([["runbook-block-second", "Runbook trusted"]])
    expect(said).toEqual([])
  })

  it("goes to the step rather than the place a reload left, when there are both", async () => {
    const change = open({ place: inChapter(step("second")), live: notTrusted })
    await toNotice("first")
    await trustNow(change)
    expect(focused()).toBe("runbook-block-first")
    expect(landed).toEqual([["runbook-block-first", "Runbook trusted"]])
    expect(leave()?.at).not.toEqual(step("second"))
  })

  it("keeps the step when the notice is gone to again, as Next step goes to it", async () => {
    const change = open({ live: notTrusted })
    await toNotice("second")
    landOnTrust({ files: undefined })
    await trustNow(change)
    expect(focused()).toBe("runbook-block-second")
  })

  it("goes to the step whose link was pressed rather than where a save found the person", async () => {
    const change = open()
    scroll(under(1200))
    change({ ...notTrusted, document: documentOf(...THREE.tree.children!) })
    await toNotice("first")
    await trustNow(change)
    expect(focused()).toBe("runbook-block-first")
  })

  it("keeps the step through a page loaded again", async () => {
    open({ live: notTrusted })
    await toNotice("second")
    const { place } = reload({ live: notTrusted })
    expect(place).toEqual(inChapter(step("second")))
  })

  it("otherwise leaves the page where it is, and puts the focus where the notice was", async () => {
    const change = open({ live: notTrusted })
    button().focus()
    await trustNow(change)
    expect(scrollTop).toBe(0)
    expect(globalThis.document.activeElement).toBe(partIn(pane, "trust-after"))
    expect(globalThis.document.activeElement?.nextElementSibling?.getAttribute("data-testid")).toBe(
      "runbook-body",
    )
    expect(said).toEqual(["Runbook trusted"])
    expect(landed).toEqual([])
  })

  it("leaves the focus with what has it outside the notice", async () => {
    const change = open({ live: notTrusted })
    const contents = screen.getByRole("button", { name: "Contents" })
    contents.focus()
    await trustNow(change)
    expect(globalThis.document.activeElement).toBe(contents)
    expect(said).toEqual(["Runbook trusted"])
  })

  it.each([
    [
      "another chapter is gone to",
      async (): Promise<void> => {
        await goTo("Two")
        await userEvent.setup().click(screen.getByRole("button", { name: /Previous part/ }))
      },
    ],
    [
      "something else is jumped to",
      async (): Promise<void> =>
        act(() => tellJumped(globalThis.document.getElementById("runbook-section-1")!)),
    ],
    [
      "a link within the page is followed",
      async (): Promise<void> => {
        await userEvent.setup().click(screen.getByRole("link", { name: "Elsewhere" }))
      },
    ],
    ["the notice was scrolled past", async (): Promise<void> => scroll(1300)],
  ] as const)("drops the step once %s", async (_, moveOn) => {
    const change = open({ live: notTrusted })
    await toNotice("second")
    await moveOn()
    landed = []
    await trustNow(change)
    expect(focused()).not.toBe("runbook-block-second")
    expect(landed).toEqual([])
    expect(said).toContain("Runbook trusted")
  })

  it("says the notice's title when it comes while the runbook is open, and not as the runbook is first drawn", () => {
    const change = open({ live: notTrusted })
    expect(said).toEqual([])
    change({ trust: trusted })
    said = []
    change({ trust: untrusted })
    expect(said).toEqual(["Make sure you trust this runbook"])
  })

  it("says nothing of trust for a runbook that opens trusted", () => {
    open()
    expect(said).toEqual([])
    expect(landed).toEqual([])
    expect(partIn(pane, "trust-after")).toBeNull()
  })
})

const done = { status: { _tag: "Done", outcome: "success" } }
const waitingFor = { status: { _tag: "Blocked", by: [{ _tag: "Untrusted" }] } }
const statesOf = (more: Record<string, Record<string, unknown>> = {}) =>
  new Map(STEPS.map((id) => [id, viewOf(id, more[id])]))
const STARTED = statesOf({ first: done })
const BEFORE_TRUST = statesOf({ first: done, second: waitingFor })

const opened = async (live: Partial<Live> = {}, more: Opening = {}) => {
  const change = open({
    ...more,
    fresh: true,
    live: { blocks: STARTED, trust: trusted, ...live },
  })
  await Promise.resolve()
  return change
}

const repeatOf = (key: string) => {
  const event = new window.KeyboardEvent("keydown", {
    key,
    repeat: true,
    bubbles: true,
    cancelable: true,
  })
  globalThis.document.body.dispatchEvent(event)
  return event.defaultPrevented
}

describe("a started runbook", () => {
  it("opens at its next step, with the focus on it, and holds back the repeats of a key that is down", async () => {
    const pressTab = () =>
      globalThis.document.body.dispatchEvent(
        new window.KeyboardEvent("keydown", { key: "Tab", bubbles: true }),
      )
    pressTab()
    expect(repeatOf("Enter")).toBe(false)
    await opened()
    expect(focused()).toBe("runbook-block-second")
    expect(flashes).toEqual(["runbook-block-second: 3px solid var(--color-info)"])
    expect(scrollTop).not.toBe(0)
    expect(repeatOf("Enter")).toBe(true)
    pressTab()
    expect(repeatOf("Enter")).toBe(false)
  })

  it("holds the step there while the page fills, until the person scrolls", async () => {
    await opened()
    const held = topOf(pane.querySelector("#runbook-block-second")!)
    rewrapped = 80
    act(() => {
      for (const tell of resized) tell()
    })
    expect(topOf(pane.querySelector("#runbook-block-second")!)).toBe(held)
    scroll(scrollTop, "wheel")
    rewrapped = 200
    act(() => {
      for (const tell of resized) tell()
    })
    expect(topOf(pane.querySelector("#runbook-block-second")!)).toBe(held + 120)
  })

  it("keeps its place through a reload, and doesn't go to the next step", async () => {
    await opened()
    scroll(under(600), "wheel", "scroll")
    const { place } = reload({ fresh: true, live: { blocks: STARTED, trust: trusted } })
    await Promise.resolve()
    expect(place).toEqual(inChapter(step("first")))
    expect(focused()).toBe("runbook-block-first")
    expect(scrollTop).toBe(under(600))
  })

  const trustIt = async (change: (change: Change) => void) => {
    change({ trust: trusted, blocks: STARTED })
    await Promise.resolve()
  }

  it("waits at its top for trust, and then goes to the next step", async () => {
    const change = await opened({ trust: untrusted, blocks: BEFORE_TRUST })
    expect(scrollTop).toBe(0)
    await trustIt(change)
    expect(focused()).toBe("runbook-block-second")
    expect(flashes).toEqual(["runbook-block-second: 3px solid var(--color-info)"])
  })

  it("goes there at once in instruction mode, which asks for no trust", async () => {
    const marked = statesOf({ first: { ...done, markedDone: true }, second: waitingFor })
    await opened({ trust: untrusted, blocks: marked, instructionMode: true })
    expect(focused()).toBe("runbook-block-second")
    expect(screen.queryByRole("region", { name: "Trust this runbook" })).toBeNull()
  })

  it("goes there once the states that trust changes are in", async () => {
    const change = await opened({ trust: untrusted, blocks: BEFORE_TRUST })
    change({ trust: trusted })
    await Promise.resolve()
    expect(focused()).toBeUndefined()
    change({ blocks: STARTED })
    await Promise.resolve()
    expect(focused()).toBe("runbook-block-second")
  })

  it("goes back to the step left for the notice, ahead of the next step", async () => {
    const change = await opened({ trust: untrusted, blocks: BEFORE_TRUST })
    act(() => tellWaiting(pane.querySelector("#runbook-block-first")!))
    await trustIt(change)
    expect(focused()).toBe("runbook-block-first")
  })

  it.each([
    ["went to another chapter", async () => goTo("")],
    ["followed a link", async () => userEvent.setup().click(screen.getByText("Elsewhere"))],
    ["scrolled the notice out of view", async () => scroll(1500, "scroll")],
  ])("stays where it is once trusted when the person %s", async (_, act_) => {
    const change = await opened({ trust: untrusted, blocks: BEFORE_TRUST })
    await act_()
    const stood = scrollTop
    const showing = chapter()
    await trustIt(change)
    expect(scrollTop).toBe(stood)
    expect(chapter()).toBe(showing)
    expect(focused()).not.toBe("runbook-block-second")
  })
})
