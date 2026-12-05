/**
 * A DOM for the window's and the kit's tests, from jsdom. `installDom` puts the globals of
 * a jsdom window that `globalThis` lacks on it, and the window's Event and
 * CustomEvent in place of Bun's, and the function it returns puts
 * `globalThis` back: bun runs every test file on one global object, so a
 * test file installs it for itself alone. React DOM, Testing Library and
 * Radix (the form's options popover) decide at load whether there is a DOM,
 * so a test file loads them, through Testing Library or the window's
 * modules, only after `installDom`; scripts/import-graph.test.ts checks that
 * each does.
 *
 * It is the kit's, the package every other that tests a page may import,
 * and no window code imports it.
 *
 * Every test file gets the same window: Testing Library loads once for the
 * run, and its `screen` keeps the body of the document it loaded with.
 */
import { JSDOM } from "jsdom"

let shared: (Window & typeof globalThis) | undefined

class NoResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

export function installDom(): () => void {
  // Visual, so the window has requestAnimationFrame, as a browser's does.
  shared ??= new JSDOM("<!doctype html><html><body></body></html>", {
    url: "http://localhost/",
    pretendToBeVisual: true,
  }).window
  const window = shared
  // jsdom has no ResizeObserver, and no Element.scrollIntoView, which cmdk
  // calls as it draws its list (the form's options list). jsdom lays nothing
  // out, so there is nothing to observe or to scroll to.
  if (!("ResizeObserver" in window)) Reflect.set(window, "ResizeObserver", NoResizeObserver)
  if (!("scrollIntoView" in window.Element.prototype))
    Reflect.set(window.Element.prototype, "scrollIntoView", () => {})
  const added = Object.getOwnPropertyNames(window).filter((key) => !(key in globalThis))
  for (const key of added)
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: Reflect.get(window, key),
    })
  // Bun has its own Event and CustomEvent, which a jsdom node refuses to
  // dispatch, so the page gets the window's, as in a browser.
  const replaced = EVENTS.map((key) => [key, Reflect.get(globalThis, key)] as const)
  for (const key of EVENTS) Reflect.set(globalThis, key, Reflect.get(window, key))
  // React's `act` warns unless the test environment says it uses it.
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)
  return () => {
    for (const key of [...added, "IS_REACT_ACT_ENVIRONMENT"])
      Reflect.deleteProperty(globalThis, key)
    for (const [key, own] of replaced) Reflect.set(globalThis, key, own)
    Reflect.deleteProperty(navigator, "clipboard")
  }
}

/**
 * Gives the page a clipboard that keeps each write, in the array it
 * returns, and answers each with `answer` (it takes the text by default).
 * It goes on the global `navigator`, which Bun has and the kit's copy
 * helper writes through (clipboard.ts); the jsdom window's is another. A
 * block's test uses this, as the lint refuses it the global. What
 * `installDom` returns takes the clipboard away again.
 */
export function installClipboard(answer: () => Promise<void> = () => Promise.resolve()): string[] {
  const written: string[] = []
  Object.defineProperty(navigator, "clipboard", {
    value: {
      writeText: (text: string) => {
        written.push(text)
        return answer()
      },
    },
    configurable: true,
  })
  return written
}

/** The event classes the page takes from the window, though Bun has its own. */
const EVENTS = ["Event", "CustomEvent"] as const
