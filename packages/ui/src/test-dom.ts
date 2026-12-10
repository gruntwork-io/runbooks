/**
 * A DOM for the window's and the kit's tests, from jsdom. `installDom` puts the globals of
 * a jsdom window that `globalThis` lacks on it, and the window's Event and
 * CustomEvent in place of Bun's, and the function it returns puts
 * `globalThis` back, for the test files without a page that run after it in
 * the same global. React DOM, Testing Library and Radix (the form's options
 * popover) decide at load whether there is a DOM, so a test file loads them,
 * through Testing Library or the window's modules, only after `installDom`;
 * scripts/import-graph.test.ts checks that each does.
 *
 * A page is one test file's, in a global of its own: run more than one such
 * file with `bun test --isolate`, as `just test-unit` does. Without it, bun
 * runs every file on one global object and one module registry, so a second
 * file's page would find what the first left in its document, and modules
 * that loaded, with a page or without, in whichever file ran first. A
 * second page in one global is refused.
 *
 * It is the kit's, the package every other that tests a page may import,
 * and no window code imports it.
 */
import { JSDOM } from "jsdom"

/** This global's page, once a test file installed it. */
let installed: (Window & typeof globalThis) | undefined

class NoResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

export function installDom(): () => void {
  if (installed !== undefined)
    throw new Error(
      "This global has a page already: this test file installed one before, or another test file did. A second would find what the first left, so results would depend on which files ran before it. Install a page once in each test file, and run test files that install a page with `bun test --isolate`, as `just test-unit` does.",
    )
  // Visual, so the window has requestAnimationFrame, as a browser's does.
  installed = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "http://localhost/",
    pretendToBeVisual: true,
  }).window
  const window = installed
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
 * returns, answers each with `answer` (it takes the text by default) and
 * reads back the last write it took. Bun's global `navigator` has no
 * clipboard, and the jsdom window's is not the one the page's code reaches.
 * What `installDom` returns takes it away again.
 */
export function installClipboard(
  answer: (text: string) => Promise<void> = () => Promise.resolve(),
): string[] {
  const written: string[] = []
  let held = ""
  Object.defineProperty(navigator, "clipboard", {
    value: {
      writeText: (text: string) => {
        written.push(text)
        return answer(text).then(() => {
          held = text
        })
      },
      readText: () => Promise.resolve(held),
    },
    configurable: true,
  })
  return written
}

/**
 * The id of each element scrolled into view while `during` runs, in order.
 * It stands in on the window's own `Element.prototype`, so putting it back
 * leaves no copy on another prototype to hide `installDom`'s.
 */
export async function scrolledTo(during: () => Promise<unknown>): Promise<string[]> {
  if (installed === undefined) throw new Error("scrolledTo needs the page installDom makes.")
  const prototype = installed.Element.prototype
  const own: unknown = Reflect.get(prototype, "scrollIntoView")
  const scrolled: string[] = []
  Reflect.set(prototype, "scrollIntoView", function (this: Element) {
    scrolled.push(this.id)
  })
  try {
    await during()
  } finally {
    Reflect.set(prototype, "scrollIntoView", own)
  }
  return scrolled
}

/** The event classes the page takes from the window, though Bun has its own. */
const EVENTS = ["Event", "CustomEvent"] as const
