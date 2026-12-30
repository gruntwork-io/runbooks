import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from "bun:test"
import { Schema } from "effect"
import type { View } from "@runbooks/blocks/viewMap"
import { BlockView, DocumentView, SessionSummary } from "@runbooks/core/protocol"
import { FollowingContext } from "./following.ts"
import { makeLiveStore } from "./live.ts"
import { withCanRun } from "./test-utils/canRun.ts"
import { fakeFollowing } from "./test-utils/fakeFollowing.ts"
import { installDom } from "./testDom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render } = await import("@testing-library/react")
const { Runbook } = await import("./runbook.tsx")
const { ViewsContext } = await import("./frame.tsx")
const { keepHeight, shiftHold } = await import("./keptHeight.ts")

type Fields = Readonly<Record<string, unknown>>

const TOP = 50
const VIEW = 500
const ROW = 32
const LINE = 20
/** From the row's top to the line's, and from the step's top to what is drawn above its row. */
const TO_LINE = 45
const HEADER = 40

/** What a page laid out by hand has above its body, then above the step, above the row in it, and below it. */
const laid = { message: 0, before: 600, list: 100, after: 2000 }
let place = 0
let writes = 0
let pane = document.createElement("main")

const observers = new Set<() => void>()
class Resizes {
  readonly tell: () => void
  constructor(tell: () => void) {
    this.tell = tell
  }
  observe() {
    observers.add(this.tell)
  }
  unobserve() {}
  disconnect() {
    observers.delete(this.tell)
  }
}

const step = () => document.getElementById("runbook-block-deploy")!
const rowIn = () => step().querySelector('[role="group"]')
const isLine = (element: Element) =>
  element.querySelector(':scope > [data-testid="block-status"]') !== null
const isFolded = () => step().dataset["folded"] === "true"
const tallStep = () => (isFolded() ? HEADER : HEADER + laid.list + TO_LINE + LINE)
const content = () => laid.message + laid.before + tallStep() + laid.after
const cut = (to: number) => Math.max(0, Math.min(to, content() - VIEW))

const prototype = window.Element.prototype
const own = {
  rect: prototype.getBoundingClientRect,
  visible: prototype.checkVisibility,
  observer: globalThis.ResizeObserver,
}

beforeEach(() => {
  jest.useFakeTimers()
  Object.assign(laid, { message: 0, before: 600, list: 100, after: 2000 })
  place = 0
  writes = 0
  checks = false
  pane = document.body.appendChild(document.createElement("main"))
  pane.style.overflowY = "auto"
  Object.defineProperties(pane, {
    clientHeight: { get: () => VIEW },
    scrollHeight: { get: content },
    scrollTop: {
      get: () => (place = cut(place)),
      set: (to: number) => {
        writes++
        place = cut(to)
      },
    },
  })
  Reflect.set(globalThis, "ResizeObserver", Resizes)
  prototype.checkVisibility = function (this: Element) {
    return this.isConnected && this.closest("[hidden]") === null
  }
  prototype.getBoundingClientRect = function (this: Element) {
    if (this.closest("[hidden]") !== null) return DOMRect.fromRect()
    if (this === pane) return DOMRect.fromRect({ y: TOP, height: VIEW })
    const body = TOP + laid.message - pane.scrollTop
    if (this.matches('[data-testid="runbook-body"]')) return DOMRect.fromRect({ y: body })
    const from = body + laid.before
    if (this === step()) return DOMRect.fromRect({ y: from, height: tallStep() })
    const row = from + HEADER + laid.list
    if (this.matches("#runbook-block-aws *")) return DOMRect.fromRect({ y: row + 100, height: ROW })
    if (this.matches('[role="group"]')) return DOMRect.fromRect({ y: row, height: ROW })
    if (isLine(this)) return DOMRect.fromRect({ y: row + TO_LINE, height: LINE })
    return DOMRect.fromRect()
  }
})
afterEach(() => {
  cleanup()
  pane.remove()
  observers.clear()
  jest.useRealTimers()
  prototype.getBoundingClientRect = own.rect
  prototype.checkVisibility = own.visible
  Reflect.set(globalThis, "ResizeObserver", own.observer)
})

const HASH = `sha256:${"0".repeat(64)}`
const LABELS = { run: "Run", running: "Running", reset: "Reset" }
const IDLE = { status: { _tag: "Idle" }, actions: ["run"] }
const RUNNING = { status: { _tag: "Running" }, actions: ["cancel"] }
const DONE = { status: { _tag: "Done", outcome: "success" }, actions: ["run", "reset"] }
const ASKED = {
  ...IDLE,
  question: {
    subject: "the folder",
    heading: "The folder is there",
    message: "It has files.",
    choices: [{ key: "delete", label: "Delete & Clone", does: "It deletes them." }],
    origin: "person",
  },
}

const viewOf = (block: string, fields: Fields) =>
  Schema.decodeUnknownSync(BlockView)(
    withCanRun({ block, tag: "Example", class: "task", outputs: {}, labels: LABELS, ...fields }),
  )
const session = Schema.decodeUnknownSync(SessionSummary)({
  session: "00000000-0000-7000-8000-000000000001",
  name: "brave-badger",
  path: "/work/runbook.mdx",
  blocks: 2,
  openedBy: "person",
})
const documentOf = (more: Fields) =>
  Schema.decodeUnknownSync(DocumentView)({
    hash: HASH,
    tree: {
      type: "root",
      children: [0, 1].map((index) => ({ type: "block", index, children: [] })),
    },
    blocks: ["deploy", "aws"].map((id, index) => ({
      _tag: "Configured",
      index,
      id,
      tag: "Example",
      block: "Example",
      class: "task",
      props: {},
      span: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
      step: true,
      effects: ["process"],
      ...(index === 0 ? more : {}),
    })),
    warnings: [],
  })

let checks = false
const Example: View<Schema.Json, Schema.Json, Schema.Json> = ({ resultLine }) =>
  checks ? resultLine("Checking…", true) : null

/** The page with its row of buttons `height` below the page's top. */
async function opened(first: Fields = IDLE, height = 300, block: Fields = {}) {
  const live = makeLiveStore()
  const show = (deploy: Fields, change: Partial<typeof laid> = {}) =>
    act(async () => {
      Object.assign(laid, change)
      live.set({
        blocks: new Map([
          ["deploy", viewOf("deploy", deploy)],
          ["aws", viewOf("aws", IDLE)],
        ]),
      })
    })
  live.set({ blocks: new Map() })
  render(
    <FollowingContext value={fakeFollowing({ live })}>
      <ViewsContext value={{ Example }}>
        <Runbook session={session} document={documentOf(block)} />
      </ViewsContext>
    </FollowingContext>,
    { container: pane },
  )
  await show(first)
  scrollTo(laid.before + HEADER + laid.list - height)
  writes = 0
  return show
}

const scrollTo = (to: number) => {
  place = cut(to)
  fireEvent.scroll(pane)
}
const resized = (change: Partial<typeof laid>) =>
  act(async () => {
    Object.assign(laid, change)
    for (const tell of observers) tell()
  })
const wait = (millis: number) => act(async () => void jest.advanceTimersByTime(millis))
const heightOf = (element: Element | null) => element!.getBoundingClientRect().top - TOP
const button = (name: string, within: Element = step()) =>
  [...within.querySelectorAll("button")].find((each) => each.textContent === name)!
const click = (name: string) =>
  act(async () => {
    const pressed = button(name)
    fireEvent.mouseDown(pressed)
    fireEvent.click(pressed)
  })
const anchored = () => pane.style.overflowAnchor !== "none"
/** An embedded page takes the focus with no focusin here, which jsdom's focus() would raise. */
const goTo = (element: Element | null) => {
  Object.defineProperty(document, "activeElement", { configurable: true, get: () => element })
  fireEvent.blur(window)
}

describe("the row of buttons after a press in its step", () => {
  it("stays at its height as what is above it in the step grows and shrinks, until the result stands", async () => {
    const show = await opened()
    await click("Run")
    await show(RUNNING, { list: 130 })
    expect(heightOf(rowIn())).toBe(300)
    await wait(3_000)
    await show(DONE, { list: 218 })
    expect(heightOf(rowIn())).toBe(300)
    await wait(400)
    await show({ ...DONE, status: { _tag: "Done", outcome: "warning" } }, { list: 42 })
    expect(heightOf(rowIn())).toBe(300)
  })

  it("stays there as anything else on the page grows, or the panel makes the page narrower", async () => {
    const show = await opened()
    await click("Run")
    await show(RUNNING)
    await resized({ before: 900, list: 150 })
    expect(heightOf(rowIn())).toBe(300)
  })

  it("stays there on the screen as a notice comes above the page", async () => {
    await opened()
    await click("Run")
    await act(async () => {
      pane.scrollTop += 58
      shiftHold(pane, 58)
    })
    fireEvent.scroll(pane)
    await resized({ list: 130 })
    expect(heightOf(rowIn())).toBe(300 - 58)
  })

  it.each([
    ["at the top of the page", { before: 0, list: 100 }, 140, { list: 42 }, 82],
    ["at its end", { after: 0 }, 435, { list: 42, before: 580 }, 435],
  ])(
    "comes as near as the page can scroll, and is back once it can, %s",
    async (_, from, height, change, then) => {
      Object.assign(laid, from)
      const show = await opened(IDLE, height)
      const before = heightOf(rowIn())
      await click("Run")
      await show(DONE, change)
      await wait(400)
      expect([before, heightOf(rowIn())]).toEqual([height, then])
      await resized({ list: 188 })
      expect(heightOf(rowIn())).toBe(height)
    },
  )
})

describe("the line of the result", () => {
  it.each([
    ["is brought whole into view, by the least", 460, VIEW - LINE - TO_LINE],
    ["moves nothing where it is in view already", 435, 435],
  ])("%s", async (_, height, then) => {
    const show = await opened(IDLE, height)
    await click("Run")
    await show(RUNNING)
    expect(heightOf(rowIn())).toBe(height)
    await show(DONE)
    await wait(400)
    expect(heightOf(rowIn())).toBe(then)
    await resized({ list: 150 })
    expect(heightOf(rowIn())).toBe(then)
  })

  it("leaves the row in view under a page's bar where both don't fit", async () => {
    pane.style.scrollPaddingTop = "445px"
    const show = await opened(IDLE, 460)
    await click("Run")
    await show(DONE)
    await wait(400)
    expect(heightOf(rowIn())).toBe(445)
  })

  it("is the header of a step that folds once it is done, brought back into view", async () => {
    laid.list = 700
    const show = await opened(IDLE, 300, { autoCollapse: true })
    expect(heightOf(step())).toBe(300 - 740)
    await click("Run")
    await show(DONE)
    await wait(400)
    expect([isFolded(), rowIn(), heightOf(step())]).toEqual([true, null, 0])
    expect(anchored()).toBe(true)
  })
})

describe("what the app never scrolls for", () => {
  const nothingMoved = async (show: Awaited<ReturnType<typeof opened>>) => {
    expect(anchored()).toBe(true)
    writes = 0
    await show(RUNNING, { list: laid.list + 30 })
    await show(DONE, { list: laid.list + 88 })
    await resized({ before: laid.before + 50 })
    await wait(400)
    expect([writes, anchored()]).toEqual([0, true])
  }

  it.each([
    ["partly below the view", VIEW - ROW + 1],
    ["partly above it", -1],
  ])("a press with the row %s", async (_, height) => {
    const show = await opened(IDLE, height)
    await click("Run")
    await nothingMoved(show)
  })

  it.each<[string, () => unknown]>([
    ["no press, as for an agent's run", () => {}],
    [
      "a press in the step but outside its row",
      () => fireEvent.click(step().querySelector('[data-testid="block-corner"] button')!),
    ],
  ])("%s", async (_, press) => {
    const show = await opened()
    await act(async () => void press())
    await nothingMoved(show)
  })

  it.each<[string, () => unknown]>([
    [
      "tabs on to another step",
      () => {
        const other = button("Run", document.getElementById("runbook-block-aws")!)
        fireEvent.keyDown(button("Run"), { key: "Tab" })
        other.focus()
      },
    ],
    ["scrolls", () => scrollTo(place + 40)],
    ["puts a pointer down anywhere", () => fireEvent.mouseDown(document.body)],
    ["types in another step", () => fireEvent.keyDown(document.body, { key: "a" })],
  ])("a run during which the person %s", async (_, does) => {
    const show = await opened()
    await click("Run")
    await show(RUNNING)
    expect(anchored()).toBe(false)
    await act(async () => void does())
    await nothingMoved(show)
  })

  it("a run during which the person scrolls just as the page grows", async () => {
    const show = await opened()
    await click("Run")
    await show(RUNNING)
    writes = 0
    place = 400
    await resized({ list: 130 })
    expect([place, writes]).toEqual([400, 0])
    await nothingMoved(show)
  })
})

describe("an embedded page", () => {
  it("ends the hold as it takes the focus, which another app doesn't", async () => {
    const show = await opened()
    await click("Run")
    await show(RUNNING)
    await act(async () => goTo(button("Run")))
    await resized({ list: 188 })
    expect(heightOf(rowIn())).toBe(300)
    await act(async () => goTo(pane.appendChild(document.createElement("webview"))))
    writes = 0
    await resized({ list: 250 })
    expect([writes, anchored()]).toEqual([0, true])
    Reflect.deleteProperty(document, "activeElement")
  })
})

describe("a run with the page at its very top", () => {
  const running = async (before: number, height: number, message = 0) => {
    Object.assign(laid, { before, message })
    const show = await opened(IDLE, height)
    await click("Run")
    await show(RUNNING)
    return show
  }
  const placed = () => [pane.scrollTop, heightOf(rowIn())]

  it("leaves a message that comes above the runbook in view, and holds the row where that put it", async () => {
    await running(100, 240)
    await resized({ message: 60 })
    expect(placed()).toEqual([0, 300])
    await resized({ list: 140 })
    expect(placed()).toEqual([40, 300])
  })

  it("scrolls for that message where the page is scrolled", async () => {
    await running(200, 240)
    expect(placed()).toEqual([100, 240])
    await resized({ message: 60 })
    expect(placed()).toEqual([160, 240])
  })

  it("scrolls for what grows in the runbook above the step", async () => {
    await running(100, 240)
    await resized({ before: 150 })
    expect(placed()).toEqual([50, 240])
  })

  it("scrolls nothing as that message goes, and holds the row where that put it", async () => {
    await running(100, 300, 60)
    await resized({ message: 0 })
    expect(placed()).toEqual([0, 240])
    await resized({ list: 140 })
    expect(placed()).toEqual([40, 240])
  })
})

describe("how long the row is held", () => {
  it("is until its step is hidden, as in another chapter", async () => {
    const show = await opened()
    await click("Run")
    await show(RUNNING)
    await wait(400)
    writes = 0
    step().hidden = true
    await show(DONE)
    expect([writes, anchored()]).toEqual([0, true])
  })

  it("is until something else holds the page, as a reload does", async () => {
    await opened()
    await click("Run")
    const other = keepHeight(pane, step(), 0)
    await resized({ before: 700 })
    expect([heightOf(step()), anchored()]).toEqual([0, false])
    other.stop()
    writes = 0
    await resized({ before: 800 })
    expect([writes, anchored()]).toEqual([0, true])
  })

  it("is as long as the run, and two seconds more", async () => {
    const show = await opened()
    await click("Run")
    await show(RUNNING)
    for (const millis of [500, 400, 180_000]) await wait(millis)
    await resized({ list: 188 })
    expect(heightOf(rowIn())).toBe(300)
    await show(DONE)
    await wait(1_999)
    expect(anchored()).toBe(false)
    await wait(1)
    expect(anchored()).toBe(true)
  })

  it("goes on through a modifier and a held key", async () => {
    await opened()
    await click("Run")
    fireEvent.keyDown(button("Run"), { key: "Shift" })
    fireEvent.keyDown(button("Run"), { key: "Enter", repeat: true })
    await resized({ list: 188 })
    expect(heightOf(rowIn())).toBe(300)
  })

  it.each([
    ["Tab", false],
    ["Shift+Tab", true],
  ])("goes on as %s moves the focus to Stop", async (_, shiftKey) => {
    const show = await opened()
    await act(async () => button("Run").focus())
    fireEvent.keyDown(button("Run"), { key: "Enter" })
    await act(async () => void fireEvent.click(button("Run")))
    await show(RUNNING)
    await act(async () => {
      fireEvent.keyDown(button("Run"), { key: "Tab", shiftKey })
      button("Stop").focus()
    })
    await resized({ list: 188 })
    expect(heightOf(rowIn())).toBe(300)
  })

  it("is also as long as what a block checks before its run, as for Git Push", async () => {
    const show = await opened()
    await click("Run")
    checks = true
    await show(IDLE)
    await wait(5_000)
    await resized({ list: 188 })
    expect(heightOf(rowIn())).toBe(300)
    checks = false
    await show(IDLE)
    await wait(2_000)
    expect(anchored()).toBe(true)
  })

  it("goes over to the step pressed last", async () => {
    const show = await opened()
    await click("Run")
    await show(RUNNING)
    const aws = document.getElementById("runbook-block-aws")!
    const second = aws.querySelector('[role="group"]')
    const before = heightOf(second)
    await act(async () => {
      fireEvent.mouseDown(button("Run", aws))
      fireEvent.click(button("Run", aws))
    })
    await resized({ list: 188 })
    expect(heightOf(second)).toBe(before)
  })

  it("holds the row again from a press on Stop, on Reset and on a question's answer", async () => {
    const show = await opened(RUNNING)
    await click("Stop")
    await show(DONE)
    laid.list = 188
    await wait(400)
    expect(heightOf(rowIn())).toBe(300)
    await wait(1_000)
    await click("Reset")
    await show(IDLE, { list: 100 })
    expect(heightOf(rowIn())).toBe(300)
    await click("Run")
    await show(ASKED, { list: 250 })
    expect([heightOf(rowIn()), anchored()]).toEqual([450, true])
    await click("Delete & Clone")
    await show(RUNNING, { list: 100 })
    expect(heightOf(rowIn())).toBe(450)
  })
})
