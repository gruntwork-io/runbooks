import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { installDom } from "./testDom.ts"
import { quickTimers } from "./test-utils/quickTimers.ts"

const uninstall = installDom()
afterAll(uninstall)
const { bringIntoView, dropLanding, placeAtOnce, resumeLanding } = await import("./scrolling.ts")
quickTimers()

const press = (key: string) => window.dispatchEvent(new window.KeyboardEvent("keydown", { key }))

const frame = () =>
  new Promise((resolve) => {
    requestAnimationFrame(resolve)
  })

function placing(): { readonly placed: string[]; readonly place: (name: string) => void } {
  const placed: string[] = []
  return { placed, place: (name) => placeAtOnce(() => void placed.push(name)) }
}

describe("a place set at once", () => {
  it("is set again a frame later, once", async () => {
    const { placed, place } = placing()
    place("here")
    expect(placed).toEqual(["here"])
    await frame()
    await frame()
    expect(placed).toEqual(["here", "here"])
  })

  it("isn't set again once another place is set", async () => {
    const { placed, place } = placing()
    place("first")
    place("second")
    await frame()
    expect(placed).toEqual(["first", "second", "second"])
  })

  it("isn't set again once something is brought into view", async () => {
    const { placed, place } = placing()
    place("here")
    bringIntoView(document.createElement("div"), "center")
    await frame()
    expect(placed).toEqual(["here"])
  })
})

const frames = async (count: number) => {
  for (let at = 0; at < count; at++) await frame()
}

function landing() {
  const scroller = document.createElement("div")
  scroller.style.overflowY = "auto"
  const element = scroller.appendChild(document.createElement("div"))
  document.body.append(scroller)
  const asked: unknown[] = []
  element.scrollIntoView = (options) => void asked.push(options)
  bringIntoView(element, "start")
  const smooth = { behavior: "smooth", block: "start" }
  return {
    scroller,
    element,
    smooth,
    times: () => asked.length,
    asked,
    moved: async () => {
      resumeLanding(scroller)
      await frames(3)
    },
  }
}

describe("a landing under way", () => {
  afterEach(() => {
    dropLanding()
    document.body.replaceChildren()
  })

  it("is asked for again after the page is moved, each time", async () => {
    const { asked, smooth, moved } = landing()
    await moved()
    await moved()
    expect(asked).toEqual([smooth, smooth, smooth])
  })

  it("waits a frame after the page is moved", async () => {
    const { scroller, times } = landing()
    resumeLanding(scroller)
    await frame()
    expect(times()).toBe(1)
  })

  it("isn't asked for when another scroller is moved", async () => {
    const { times } = landing()
    resumeLanding(document.createElement("div"))
    await frames(3)
    expect(times()).toBe(1)
  })

  const readers: ReadonlyArray<readonly [string, (scroller: HTMLElement) => void]> = [
    ["a wheel", (scroller) => scroller.dispatchEvent(new window.WheelEvent("wheel"))],
    ["a press on the page", (scroller) => scroller.dispatchEvent(new window.Event("pointerdown"))],
    ["a scrolling key", () => press("PageDown")],
    ["Tab", () => press("Tab")],
    ["a place set at once", () => placeAtOnce(() => {})],
  ]
  it.each(readers)("is over after %s", async (_, act) => {
    const { scroller, times, moved } = landing()
    act(scroller)
    await moved()
    expect(times()).toBe(1)
  })

  it("goes on through a key that doesn't scroll", async () => {
    const { times, moved } = landing()
    press("Enter")
    await moved()
    expect(times()).toBe(2)
  })

  it("is over once the page has stood still", async () => {
    const { times, moved } = landing()
    await frames(25)
    await moved()
    expect(times()).toBe(1)
  })

  it("isn't over while the page moves", async () => {
    const { scroller, times, moved } = landing()
    for (let at = 1; at <= 25; at++) {
      scroller.scrollTop = at
      await frame()
    }
    await moved()
    expect(times()).toBe(2)
  })

  it("is over once its element is gone", async () => {
    const { element, times, moved } = landing()
    element.remove()
    await moved()
    expect(times()).toBe(1)
  })

  it("gives way to the next one", async () => {
    const first = landing()
    const second = landing()
    await first.moved()
    await second.moved()
    expect([first.times(), second.times()]).toEqual([1, 2])
  })
})
