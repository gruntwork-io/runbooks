import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  spyOn,
} from "bun:test"
import { useEffect, useRef } from "react"
import { installDom } from "../testDom.ts"
import type { Contents, ContentsRow } from "./rows.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { tellFound, tellJumped } = await import("../jumps.ts")
const { useHere } = await import("./here.ts")
afterEach(cleanup)

// jsdom lays nothing out: each element says in data-top where it is on the page.
let scrollTop = 0
const rect = window.Element.prototype.getBoundingClientRect
beforeEach(() => {
  scrollTop = 0
  window.Element.prototype.getBoundingClientRect = function (this: Element) {
    const top = this.closest("[hidden]") === null ? this.getAttribute("data-top") : null
    return { top: top === null ? 0 : Number(top) - scrollTop, height: 0 } as DOMRect
  }
  Object.defineProperty(window.Element.prototype, "checkVisibility", {
    configurable: true,
    value(this: Element) {
      return this.closest("[hidden]") === null
    },
  })
})
afterEach(() => {
  window.Element.prototype.getBoundingClientRect = rect
  Reflect.deleteProperty(window.Element.prototype, "checkVisibility")
})

const stepRow = (index: number, heading?: string) =>
  ({
    kind: "step",
    key: `step-${index}`,
    index,
    name: `Step ${index}`,
    sign: "notDone",
    why: undefined,
    next: false,
    outside: false,
    heading,
  }) as const

const headingRow = (id: string) =>
  ({
    kind: "section",
    key: id,
    section: { id, level: 2, text: id },
    deep: false,
    outside: false,
  }) as const

const chapterRow = (page: number, current: boolean) =>
  ({
    kind: "chapter",
    key: `chapter-${page}`,
    page,
    noun: "part",
    name: `Part ${page}`,
    done: 0,
    total: 0,
    failed: 0,
    cantRun: 0,
    current,
  }) as const

const ROWS: ReadonlyArray<ContentsRow> = [
  headingRow("intro"),
  chapterRow(0, true),
  headingRow("first"),
  stepRow(1),
  stepRow(2, "merged"),
  chapterRow(1, false),
  stepRow(3),
]

const hook: { read?: () => string | undefined; onMoved?: Contents["onMoved"] } = {}
const read = () => hook.read?.()

function Page({ rows }: { readonly rows: ReadonlyArray<ContentsRow> }) {
  const article = useRef<HTMLElement>(null)
  const { here, onMoved } = useHere(article, rows)
  useEffect(() => {
    hook.read = here
    hook.onMoved = onMoved
  })
  return (
    <div style={{ overflowY: "auto" }} data-testid="pane">
      <article ref={article}>
        <div className="page-start" data-testid="page-start" />
        <h2 id="intro" data-top="0">
          Intro
        </h2>
        <div data-runbook-page="0" data-top="400">
          <h2 id="first" data-top="450">
            First
          </h2>
          <h3 id="deep" data-top="500">
            Deep
          </h3>
          <div data-block-index="1" data-top="600">
            <input aria-label="Field" />
          </div>
          <h2 id="merged" data-top="800">
            Merged
          </h2>
          <div data-block-index="2" data-top="850">
            <button type="button">Run</button>
            <div data-block-index="4">
              <input aria-label="Its own form" />
            </div>
            <div data-block-index="5">
              <input aria-label="A step inside" />
            </div>
          </div>
          <p data-testid="after">After</p>
        </div>
        <div data-runbook-page="1" hidden data-top="0">
          <div data-block-index="3" data-top="0" />
        </div>
      </article>
    </div>
  )
}

const HEIGHT = 300
const LENGTH = 2000

async function open(rows = ROWS) {
  render(<Page rows={rows} />)
  const pane = screen.getByTestId("pane")
  Object.defineProperties(pane, {
    scrollTop: { get: () => scrollTop, configurable: true },
    clientHeight: { value: HEIGHT },
    scrollHeight: { value: LENGTH },
  })
  await act(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve())
      }),
  )
  return pane
}

const scrollTo = (pane: HTMLElement, top: number) => {
  fireEvent.wheel(pane)
  scrollTop = top
  fireEvent.scroll(pane)
}

const el = (id: string) => document.getElementById(id)!
const frame = (index: number) => document.querySelector(`[data-block-index="${index}"]`)!

describe("the row the reader is at", () => {
  it("is the last heading or step above a line a third of the way down, or the chapter", async () => {
    const pane = await open()
    expect(read()).toBe("intro")
    scrollTo(pane, 299)
    expect(read()).toBe("intro")
    scrollTo(pane, 300)
    expect(read()).toBe("chapter-0")
    scrollTo(pane, 350)
    expect(read()).toBe("first")
    scrollTo(pane, 420)
    expect(read()).toBe("first")
    scrollTo(pane, 500)
    expect(read()).toBe("step-1")
    scrollTo(pane, 700)
    expect(read()).toBe("step-2")
  })

  it("looks only at the rows of the chapter on screen and those outside the chapters", async () => {
    await open([...ROWS, stepRow(8), { ...stepRow(9), outside: true }])
    const asked = spyOn(window.Document.prototype, "querySelector")
    try {
      read()
      const looked = asked.mock.calls.map(([selector]) => String(selector))
      expect(looked).toContain('[data-block-index="1"]')
      expect(looked).toContain('[data-block-index="9"]')
      expect(looked).not.toContain('[data-block-index="3"]')
      expect(looked).not.toContain('[data-block-index="8"]')
    } finally {
      asked.mockRestore()
    }
  })

  it("tells what may have moved it: a scroll of the reader's, a jump, Find, work in a step and another height", async () => {
    const { ResizeObserver } = globalThis
    let resized = () => {}
    class Sizes extends ResizeObserver {
      constructor(changed: ResizeObserverCallback) {
        super(changed)
        resized = () => changed([], this)
      }
    }
    Reflect.set(globalThis, "ResizeObserver", Sizes)
    onTestFinished(() => void Reflect.set(globalThis, "ResizeObserver", ResizeObserver))
    const pane = await open()
    let told = 0
    const stop = hook.onMoved!(() => told++)
    const after = (move: () => void) => {
      told = 0
      move()
      return told > 0
    }
    scrollTop = 500
    expect(after(() => void fireEvent.scroll(pane))).toBe(false)
    expect(after(() => scrollTo(pane, 350))).toBe(true)
    expect(after(() => act(() => tellJumped(frame(2))))).toBe(true)
    expect(after(() => act(() => tellFound(frame(1))))).toBe(true)
    expect(after(() => void fireEvent.click(screen.getByRole("button", { name: "Run" })))).toBe(
      true,
    )
    expect(after(() => void fireEvent.click(screen.getByTestId("after")))).toBe(false)
    expect(after(() => resized())).toBe(true)
    stop()
    expect(after(() => act(() => tellJumped(frame(2))))).toBe(false)
  })

  it("is the last of all at the very end of the page", async () => {
    const pane = await open()
    scrollTo(pane, LENGTH - HEIGHT)
    expect(read()).toBe("step-2")
  })

  it("is the chapter on screen where nothing is above the line", async () => {
    await open([chapterRow(0, true)])
    expect(read()).toBe("chapter-0")
  })

  it("is the chapter on screen while the page is out of sight, and the step gone to once back", async () => {
    const pane = await open()
    scrollTo(pane, 420)
    act(() => tellJumped(frame(1)))
    pane.hidden = true
    expect(read()).toBe("chapter-0")
    pane.hidden = false
    expect(read()).toBe("step-1")
  })

  it("stays the row last read while the page is out of sight", async () => {
    const pane = await open()
    act(() => tellJumped(frame(1)))
    expect(read()).toBe("step-1")
    pane.hidden = true
    expect(read()).toBe("step-1")
  })

  it.each([
    { by: "a jump", move: () => act(() => tellJumped(frame(2))) },
    {
      by: "work in a step",
      move: () => fireEvent.click(screen.getByRole("button", { name: "Run" })),
    },
    { by: "a scroll", move: () => scrollTo(screen.getByTestId("pane"), 700) },
  ])("forgets the row last read on $by", async ({ move }) => {
    const pane = await open()
    act(() => tellJumped(frame(1)))
    expect(read()).toBe("step-1")
    move()
    pane.hidden = true
    expect(read()).toBe("chapter-0")
  })

  it("forgets the row last read once its step isn't listed", async () => {
    const view = render(<Page rows={ROWS} />)
    act(() => tellJumped(frame(1)))
    expect(read()).toBe("step-1")
    view.rerender(<Page rows={ROWS.filter(({ key }) => key !== "step-1")} />)
    screen.getByTestId("pane").hidden = true
    expect(read()).toBe("chapter-0")
  })

  it("is the place gone to last, or the row above one that has none, until the reader scrolls", async () => {
    const pane = await open()
    for (const [place, row] of [
      [frame(2), "step-2"],
      [el("merged"), "step-2"],
      [el("deep"), "first"],
      [screen.getByTestId("after"), "step-2"],
      [document.querySelector('[data-runbook-page="0"]')!, "chapter-0"],
      [screen.getByTestId("page-start"), "chapter-0"],
    ] as const) {
      act(() => tellJumped(place))
      expect(read()).toBe(row)
    }
    act(() => tellJumped(frame(2)))
    // A landing scrolls by itself, which isn't the reader's.
    scrollTop = 500
    fireEvent.scroll(pane)
    expect(read()).toBe("step-2")
    scrollTo(pane, 500)
    expect(read()).toBe("step-1")
  })

  it("is where Find went, and what the scroll says once Find went back", async () => {
    const pane = await open()
    scrollTo(pane, 420)
    act(() => tellJumped(frame(1)))
    act(() => tellFound(screen.getByTestId("after")))
    expect(read()).toBe("step-2")
    act(() => tellFound(undefined))
    expect(read()).toBe("first")
  })

  it("is the step last clicked or typed in, and no other click changes it", async () => {
    await open()
    fireEvent.click(screen.getByRole("button", { name: "Run" }))
    expect(read()).toBe("step-2")
    fireEvent.input(screen.getByRole("textbox", { name: "Field" }), { target: { value: "a" } })
    expect(read()).toBe("step-1")
    fireEvent.click(screen.getByTestId("after"))
    expect(read()).toBe("step-1")
  })

  it("is the innermost step that has a row: a step inside a step, and the step a form without one is in", async () => {
    await open([...ROWS.slice(0, -2), stepRow(5), ...ROWS.slice(-2)])
    const type = (name: string) =>
      fireEvent.input(screen.getByRole("textbox", { name }), { target: { value: "a" } })
    type("A step inside")
    expect(read()).toBe("step-5")
    type("Its own form")
    expect(read()).toBe("step-2")
  })

  it("forgets a place that isn't drawn any more", async () => {
    await open()
    act(() => tellJumped(frame(3)))
    expect(read()).toBe("intro")
  })

  it.each(["button", "menuitem"])("stays where a %s was chosen with Space", async (role) => {
    const pane = await open()
    act(() => tellJumped(frame(2)))
    const item = document.createElement("div")
    item.setAttribute("role", role)
    document.body.append(item)
    fireEvent.keyDown(item, { key: " " })
    scrollTop = 500
    fireEvent.scroll(pane)
    expect(read()).toBe("step-2")
    item.remove()
  })
})
