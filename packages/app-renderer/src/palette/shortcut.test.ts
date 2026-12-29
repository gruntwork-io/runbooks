import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { installDom } from "../testDom.ts"

// jsdom's user agent isn't macOS's; a test sets one that is.
const uninstall = installDom()
afterAll(uninstall)
const { shortcutOf, useShortcut } = await import("./shortcut.ts")
const { cleanup, fireEvent, renderHook } = await import("@testing-library/react")

const onMac = () => {
  Object.defineProperty(globalThis.navigator, "userAgent", {
    value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
    configurable: true,
  })
}
afterEach(() => {
  Reflect.deleteProperty(globalThis.navigator, "userAgent")
})

describe("shortcutOf", () => {
  it("is ⌘ then the key on macOS, after ⇧ with Shift", () => {
    onMac()
    expect(shortcutOf("K")).toBe("⌘K")
    expect(shortcutOf("W", { shift: true })).toBe("⇧⌘W")
  })

  it("is Ctrl+ then the key elsewhere, with Shift+ between with Shift", () => {
    expect(shortcutOf("K")).toBe("Ctrl+K")
    expect(shortcutOf("W", { shift: true })).toBe("Ctrl+Shift+W")
  })
})

describe("useShortcut", () => {
  it("runs once for a press that is held, taking its repeats, and leaves composing alone", () => {
    let runs = 0
    renderHook(() => useShortcut("K", () => runs++))
    const press = (more: KeyboardEventInit = {}) =>
      !fireEvent.keyDown(document.body, { key: "k", ctrlKey: true, ...more })
    expect([press(), runs]).toEqual([true, 1])
    expect([press({ repeat: true }), runs]).toEqual([true, 1])
    expect([press({ isComposing: true }), runs]).toEqual([false, 1])
    cleanup()
  })

  it("is Command on macOS, and Control is left alone there", () => {
    onMac()
    let runs = 0
    renderHook(() => useShortcut("K", () => runs++))
    const press = (more: KeyboardEventInit) =>
      !fireEvent.keyDown(document.body, { key: "k", ...more })
    expect([press({ metaKey: true }), runs]).toEqual([true, 1])
    expect([press({ ctrlKey: true }), runs]).toEqual([false, 1])
    cleanup()
  })
})
