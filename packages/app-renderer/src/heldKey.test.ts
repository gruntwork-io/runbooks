import { afterAll, describe, expect, it } from "bun:test"
import { installDom } from "./testDom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { ignoreHeldKey, sendKey } = await import("./heldKey.ts")

const press = (key: string, repeat = false): boolean =>
  document.body.dispatchEvent(
    new KeyboardEvent("keydown", { key, repeat, bubbles: true, cancelable: true }),
  )

describe("ignoreHeldKey", () => {
  it("swallows every repeat before anything else in the page hears it", () => {
    const heard: string[] = []
    const hear = (event: KeyboardEvent) => heard.push(event.key)
    document.addEventListener("keydown", hear, true)
    try {
      ignoreHeldKey()
      for (const key of ["Enter", "Escape", " ", "Shift"]) expect(press(key, true)).toBe(false)
      expect(heard).toEqual([])
      press("a")
    } finally {
      document.removeEventListener("keydown", hear, true)
    }
  })

  it.each(["Shift", "Control", "Alt", "AltGraph", "Meta", "CapsLock", "Fn"])(
    "goes on after %s",
    (modifier) => {
      ignoreHeldKey()
      expect(press(modifier)).toBe(true)
      expect(press("Enter", true)).toBe(false)
      press("a")
    },
  )

  it("goes on after a key the app sends itself, which the page still hears", () => {
    const heard: string[] = []
    const hear = (event: KeyboardEvent) => heard.push(event.key)
    document.addEventListener("keydown", hear)
    try {
      ignoreHeldKey()
      sendKey(document.body, "Home")
      expect(heard).toEqual(["Home"])
      expect(press("Enter", true)).toBe(false)
      press("a")
    } finally {
      document.removeEventListener("keydown", hear)
    }
  })

  it("ends at a new press, which goes through with no release seen, also after two calls", () => {
    ignoreHeldKey()
    ignoreHeldKey()
    expect(press("Enter")).toBe(true)
    expect(press("Enter", true)).toBe(true)
  })
})
