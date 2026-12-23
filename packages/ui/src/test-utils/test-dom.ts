import { JSDOM } from "jsdom"

let installed: (Window & typeof globalThis) | undefined

class NoResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

declare const setImmediate: (run: () => void) => unknown

const TURNS = 100
const TIMERS_DUE_IN_MS = 2

async function eventLoopTurns(): Promise<void> {
  for (let turn = 0; turn < TURNS; turn++)
    await new Promise<void>((resolve) => {
      setImmediate(resolve)
    })
}

function untilTimersAreDue(): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, TIMERS_DUE_IN_MS)
}

export function installDom(): () => Promise<void> {
  if (installed !== undefined)
    throw new Error(
      "This global has a page already: this test file installed one before, or another test file did. A second would find what the first left, so results would depend on which files ran before it. Install a page once in each test file, and run test files that install a page with `bun test --isolate`, as `just test-unit` does.",
    )
  // pretendToBeVisual gives the window requestAnimationFrame, as a browser's has.
  installed = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "http://localhost/",
    pretendToBeVisual: true,
  }).window
  const window = installed
  // jsdom has no ResizeObserver or Element.scrollIntoView, which cmdk calls as it draws its list.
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
  // A jsdom node won't dispatch Bun's own Event or CustomEvent, so the page gets the window's.
  const replaced = EVENTS.map((key) => [key, Reflect.get(globalThis, key)] as const)
  for (const key of EVENTS) Reflect.set(globalThis, key, Reflect.get(window, key))
  // React's `act` warns unless the test environment says it uses it.
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)
  return async () => {
    await eventLoopTurns()
    untilTimersAreDue()
    await eventLoopTurns()
    for (const key of [...added, "IS_REACT_ACT_ENVIRONMENT"])
      Reflect.deleteProperty(globalThis, key)
    for (const [key, own] of replaced) Reflect.set(globalThis, key, own)
    Reflect.deleteProperty(navigator, "clipboard")
  }
}

/** Bun's global navigator has no clipboard, and the jsdom window's is not the one the page reaches. */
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

/** On the window's own Element.prototype, so putting it back leaves no copy to hide installDom's. */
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

const EVENTS = ["Event", "CustomEvent"] as const
