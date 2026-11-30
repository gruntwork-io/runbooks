import { afterAll, describe, expect, it } from "bun:test"
import { installDom } from "../testDom.ts"

const restore = installDom()
afterAll(restore)
const { followColorScheme } = await import("./colorScheme.ts")

/** A media query whose match the test sets, as the OS's color scheme changes it. */
function query(matches: boolean) {
  // The window's own EventTarget, whose events are the window's Event.
  const target = document.createElement("div")
  const media = {
    matches,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    set(next: boolean) {
      media.matches = next
      target.dispatchEvent(new Event("change"))
    },
  }
  return media
}

describe("the window's color scheme", () => {
  it("draws dark from the start while the query matches dark, and light once it does not", () => {
    const root = document.createElement("html")
    const dark = query(true)
    followColorScheme(root, dark)
    expect(root.classList.contains("dark")).toBe(true)
    dark.set(false)
    expect(root.classList.contains("dark")).toBe(false)
    dark.set(true)
    expect(root.classList.contains("dark")).toBe(true)
  })

  it("draws light from the start while it does not, and stops following once stopped", () => {
    const root = document.createElement("html")
    const dark = query(false)
    const stop = followColorScheme(root, dark)
    expect(root.classList.contains("dark")).toBe(false)
    stop()
    dark.set(true)
    expect(root.classList.contains("dark")).toBe(false)
  })
})
