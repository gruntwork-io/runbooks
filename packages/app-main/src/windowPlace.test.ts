import { describe, expect, it } from "bun:test"
import { EventEmitter } from "node:events"
import type { BrowserWindow, Rectangle, Screen } from "electron"
import { placeBeforeShow, withinArea } from "./windowPlace.ts"

const AREA = { x: 0, y: 25, width: 1920, height: 1055 }
const MINIMUM = { width: 1024, height: 600 }
const INSIDE = { x: 100, y: 100, width: 1100, height: 700 }

const CASES = [
  ["inside", INSIDE, AREA, INSIDE],
  ["larger than the screen", { x: -10, y: 0, width: 6000, height: 4000 }, AREA, AREA],
  [
    "outside every screen",
    { ...INSIDE, x: 30_000, y: 30_000 },
    AREA,
    { ...INSIDE, x: 820, y: 380 },
  ],
  ["off the left edge", { ...INSIDE, x: -500 }, AREA, { ...INSIDE, x: 0 }],
  ["off the right edge", { ...INSIDE, x: 1500 }, AREA, { ...INSIDE, x: 820 }],
  ["off the top edge", { ...INSIDE, y: -300 }, AREA, { ...INSIDE, y: 25 }],
  ["off the bottom edge", { ...INSIDE, y: 900 }, AREA, { ...INSIDE, y: 380 }],
  [
    "on a screen with a negative origin",
    { x: -100, y: -2000, width: 1100, height: 700 },
    { x: -1280, y: -1024, width: 1280, height: 1024 },
    { x: -1100, y: -1024, width: 1100, height: 700 },
  ],
  [
    "on a screen smaller than the minimum",
    INSIDE,
    { x: 10, y: 20, width: 800, height: 500 },
    { x: 10, y: 20, ...MINIMUM },
  ],
] as const

describe("withinArea", () => {
  for (const [name, bounds, area, expected] of CASES)
    it(`places a window ${name}`, () => {
      expect(withinArea(bounds, area, MINIMUM)).toEqual(expected)
    })
})

// As macOS does, it reads as maximized within 10 px of the screen's height.
function placedWindow(platform: NodeJS.Platform, saved: Rectangle) {
  const events = new EventEmitter()
  const window = {
    bounds: saved,
    minimum: [MINIMUM.width, MINIMUM.height],
    getBounds: () => window.bounds,
    setBounds: (to: Rectangle) => void (window.bounds = to),
    setSize: (width: number, height: number) => void (window.bounds = { ...saved, width, height }),
    getMinimumSize: () => window.minimum,
    setMinimumSize: (width: number, height: number) => void (window.minimum = [width, height]),
    isMaximized: () =>
      window.bounds.width === AREA.width && window.bounds.height > AREA.height - 10,
    isDestroyed: () => false,
    on: events.on.bind(events),
    once: events.once.bind(events),
    off: events.off.bind(events),
  }
  const screen = { getDisplayMatching: () => ({ workArea: AREA }) }
  placeBeforeShow(window as unknown as BrowserWindow, platform, screen as unknown as Screen)
  const shownBy = async (show: () => void) => {
    events.once("ready-to-show", show)
    events.emit("ready-to-show")
    await new Promise<void>((resolve) => {
      setImmediate(resolve)
    })
  }
  return { window, close: () => events.emit("close"), shownBy }
}

const NOTHING_TO_SAVE = { bounds: { width: 0, height: 0 }, minimum: [0, 0] }

describe("placeBeforeShow on macOS", () => {
  for (const [name, saved] of [
    ["a window of the saved size", INSIDE],
    ["a window that fills the screen", AREA],
  ] as const)
    it(`leaves no size to save when ${name} closes before it shows`, () => {
      const { window, close } = placedWindow("darwin", saved)
      close()
      expect(window).toMatchObject(NOTHING_TO_SAVE)
    })

  it("keeps the size of a window that closes after it has shown", async () => {
    const { window, close, shownBy } = placedWindow("darwin", INSIDE)
    await shownBy(() => {})
    close()
    expect(window.bounds).toEqual(INSIDE)
  })

  it("leaves a window that fills the screen at its size until it is about to show", () => {
    const { window } = placedWindow("darwin", AREA)
    expect(window.bounds).toEqual(AREA)
  })

  it("makes it just short enough not to read as maximized for show(), then gives it its size back, though macOS says nothing of the show", async () => {
    const { window, shownBy } = placedWindow("darwin", AREA)
    let atShow: { readonly bounds: Rectangle; readonly maximized: boolean } | undefined
    await shownBy(() => (atShow = { bounds: window.bounds, maximized: window.isMaximized() }))
    expect(atShow).toEqual({ bounds: { ...AREA, height: AREA.height - 20 }, maximized: false })
    expect(window.bounds).toEqual(AREA)
  })

  it("leaves the size alone when show() maximized the window", async () => {
    const zoomed = { ...AREA, height: AREA.height - 1 }
    const { window, shownBy } = placedWindow("darwin", AREA)
    await shownBy(() => window.setBounds(zoomed))
    expect(window.bounds).toEqual(zoomed)
  })
})

describe("placeBeforeShow elsewhere", () => {
  for (const platform of ["linux", "win32"] as const)
    it(`fits the window to the screen on ${platform}, and leaves closing and showing alone`, async () => {
      const { window, close, shownBy } = placedWindow(platform, { ...INSIDE, x: -500 })
      await shownBy(() => {})
      close()
      expect(window.bounds).toEqual({ ...INSIDE, x: 0 })
      expect(window.minimum).toEqual([MINIMUM.width, MINIMUM.height])
    })

  it("makes a window saved under the minimum size the least size, where it was", () => {
    const { window } = placedWindow("linux", { x: 100, y: 100, width: 500, height: 300 })
    expect(window.bounds).toEqual({ x: 100, y: 100, width: 1024, height: 600 })
  })
})
