import { beforeEach, describe, expect, it } from "bun:test"
import type confetti from "canvas-confetti"
import { celebrate as celebrateHere, celebration, type Stage } from "./celebrate.ts"
import { installDom } from "./test-utils/test-dom.ts"

interface Fake {
  readonly stage: Stage
  readonly page: EventTarget
  readonly made: Array<confetti.GlobalOptions>
  readonly bursts: Array<confetti.Options | undefined>
  readonly resets: () => number
  readonly settle: () => void
  reduced: boolean
}

function fake(): Fake {
  const pending: Array<() => void> = []
  const made: Array<confetti.GlobalOptions> = []
  const bursts: Array<confetti.Options | undefined> = []
  let resets = 0
  const page = new EventTarget()
  const cannon = Object.assign(
    (options?: confetti.Options) => {
      bursts.push(options)
      return new Promise<undefined>((resolve) => {
        pending.push(() => resolve(undefined))
      })
    },
    { reset: () => void resets++ },
  )
  const state: Fake = {
    stage: {
      reducedMotion: () => state.reduced,
      make: (options) => {
        made.push(options)
        return cannon as unknown as confetti.CreateTypes
      },
      events: () => page,
    },
    page,
    made,
    bursts,
    resets: () => resets,
    settle: () => {
      for (const resolve of pending.splice(0)) resolve()
    },
    reduced: false,
  }
  return state
}

const flush = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 0)
  })

const key = (name: string) => Object.assign(new Event("keydown"), { key: name })

describe("the celebration", () => {
  let page: Fake
  beforeEach(() => {
    page = fake()
  })

  it("fires one burst from each bottom corner, from a cannon on the page's own thread, never a blob: worker the window's policy refuses", () => {
    celebration(page.stage)()
    expect(page.made).toEqual([{ resize: true, useWorker: false }])
    expect(page.bursts).toEqual([
      { particleCount: 90, spread: 70, startVelocity: 55, angle: 60, origin: { x: 0, y: 0.9 } },
      { particleCount: 90, spread: 70, startVelocity: 55, angle: 120, origin: { x: 1, y: 0.9 } },
    ])
  })

  it("makes its cannon once, for every celebration after the first too", () => {
    const celebrate = celebration(page.stage)
    celebrate()
    celebrate()
    expect(page.made).toHaveLength(1)
    expect(page.bursts).toHaveLength(4)
  })

  it("fires nothing while the person asks for less motion, which it reads each time", () => {
    const celebrate = celebration(page.stage)
    page.reduced = true
    celebrate()
    expect(page.made).toEqual([])
    expect(page.bursts).toEqual([])
    page.reduced = false
    celebrate()
    expect(page.bursts).toHaveLength(2)
    page.reduced = true
    celebrate()
    expect(page.bursts).toHaveLength(2)
  })

  it("draws one canvas in the page's body, for the person who lets it move, until Escape", async () => {
    const uninstall = installDom()
    try {
      let reduced = true
      Reflect.set(window, "matchMedia", (query: string) => ({
        matches: reduced && query === "(prefers-reduced-motion: reduce)",
      }))
      const context = new Proxy({}, { get: () => () => {} })
      Reflect.set(window.HTMLCanvasElement.prototype, "getContext", () => context)
      const canvases = () => document.querySelectorAll("body > canvas").length
      celebrateHere()
      expect(canvases()).toBe(0)
      reduced = false
      celebrateHere()
      expect(canvases()).toBe(1)
      window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape" }))
      expect(canvases()).toBe(0)
    } finally {
      await uninstall()
    }
  })

  it("clears the confetti on Escape, and on no other key", () => {
    celebration(page.stage)()
    page.page.dispatchEvent(key("Enter"))
    expect(page.resets()).toBe(0)
    page.page.dispatchEvent(key("Escape"))
    expect(page.resets()).toBe(1)
  })

  it("clears the confetti on a click anywhere", () => {
    celebration(page.stage)()
    page.page.dispatchEvent(new Event("pointerdown"))
    expect(page.resets()).toBe(1)
  })

  it("stops listening once the confetti is gone", async () => {
    celebration(page.stage)()
    page.settle()
    await flush()
    page.page.dispatchEvent(key("Escape"))
    page.page.dispatchEvent(new Event("pointerdown"))
    expect(page.resets()).toBe(0)
  })
})
