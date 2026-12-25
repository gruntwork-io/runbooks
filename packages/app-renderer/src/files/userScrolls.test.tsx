import { afterAll, afterEach, describe, expect, it, spyOn } from "bun:test"
import { useState } from "react"
import { installDom } from "../testDom.ts"
import type { Scroll } from "./review.ts"

const uninstall = installDom()
afterAll(uninstall)
const { USER_SCROLL_WINDOW_MS, useUserScrolls } = await import("./userScrolls.ts")
const { cleanup, fireEvent, render, screen } = await import("@testing-library/react")

function Page({ onScroll }: { readonly onScroll: (scroll: Scroll) => void }) {
  const [pane, setPane] = useState<HTMLDivElement | null>(null)
  useUserScrolls(pane, onScroll)
  return (
    <>
      <div ref={setPane} data-testid="pane">
        <button type="button">Inside</button>
      </div>
      <input aria-label="Field" />
      <button type="button">Elsewhere</button>
    </>
  )
}

const setUp = () => {
  const scrolls: Scroll[] = []
  render(<Page onScroll={(scroll) => scrolls.push(scroll)} />)
  const pane = screen.getByTestId("pane")
  // jsdom lays nothing out: a test sets where the pane is scrolled to.
  Object.defineProperty(pane, "scrollTop", { value: 0, writable: true, configurable: true })
  const scrollTo = (top: number) => {
    pane.scrollTop = top
    fireEvent.scroll(pane)
  }
  return { scrolls, pane, scrollTo }
}

describe("the scrolls of an element the person makes", () => {
  afterEach(cleanup)

  it("are those made with the wheel, from where the last scroll left the element", () => {
    const { scrolls, pane, scrollTo } = setUp()
    scrollTo(50)
    expect(scrolls).toEqual([])
    fireEvent.wheel(pane)
    scrollTo(120)
    expect(scrolls).toEqual([{ from: 50, to: 120 }])
  })

  it("are those made by touch", () => {
    const { scrolls, pane, scrollTo } = setUp()
    fireEvent.touchMove(pane)
    scrollTo(40)
    expect(scrolls).toEqual([{ from: 0, to: 40 }])
  })

  it("are those made by key, but not by a key typed in a field or that presses a button", () => {
    const { scrolls, scrollTo } = setUp()
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Field" }), { key: "ArrowDown" })
    scrollTo(10)
    fireEvent.keyDown(screen.getByRole("button", { name: "Inside" }), { key: " " })
    scrollTo(20)
    fireEvent.keyDown(screen.getByRole("button", { name: "Inside" }), { key: "a" })
    scrollTo(30)
    expect(scrolls).toEqual([])
    fireEvent.keyDown(screen.getByRole("button", { name: "Inside" }), { key: "PageDown" })
    scrollTo(110)
    expect(scrolls).toEqual([{ from: 30, to: 110 }])
  })

  it("are those made while its scrollbar is dragged, and for a while after", () => {
    const { scrolls, pane, scrollTo } = setUp()
    fireEvent.pointerDown(pane)
    scrollTo(300)
    fireEvent.pointerUp(pane)
    scrollTo(320)
    expect(scrolls).toEqual([
      { from: 0, to: 300 },
      { from: 300, to: 320 },
    ])
  })

  it("are none for a press let go outside its scrollbar, in the pane or beside it", () => {
    const { scrolls, scrollTo } = setUp()
    for (const name of ["Elsewhere", "Inside"]) {
      const button = screen.getByRole("button", { name })
      fireEvent.pointerDown(button)
      fireEvent.pointerUp(button)
    }
    scrollTo(100)
    expect(scrolls).toEqual([])
  })

  it("end with a key that doesn't scroll: Tab moving focus scrolls the element, not the person", () => {
    const { scrolls, pane, scrollTo } = setUp()
    fireEvent.wheel(pane)
    fireEvent.keyDown(screen.getByRole("button", { name: "Inside" }), { key: "Tab" })
    scrollTo(400)
    expect(scrolls).toEqual([])
  })

  it("end with a press elsewhere, or a while after the wheel", () => {
    const { scrolls, pane, scrollTo } = setUp()
    fireEvent.wheel(pane)
    fireEvent.pointerDown(screen.getByRole("button", { name: "Elsewhere" }))
    scrollTo(100)
    expect(scrolls).toEqual([])

    const now = performance.now()
    const clock = spyOn(performance, "now").mockReturnValue(now)
    try {
      fireEvent.wheel(pane)
      clock.mockReturnValue(now + USER_SCROLL_WINDOW_MS)
      scrollTo(150)
      clock.mockReturnValue(now + USER_SCROLL_WINDOW_MS + 1)
      scrollTo(200)
    } finally {
      clock.mockRestore()
    }
    expect(scrolls).toEqual([{ from: 100, to: 150 }])
  })
})
