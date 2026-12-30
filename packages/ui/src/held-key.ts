export const MODIFIERS: ReadonlySet<string> = new Set([
  "Shift",
  "Control",
  "Alt",
  "AltGraph",
  "Meta",
  "CapsLock",
  "Fn",
])

const sentByCode = new WeakSet<Event>()

export function sendKey(target: EventTarget, key: string): void {
  const event = new KeyboardEvent("keydown", { key, bubbles: true })
  sentByCode.add(event)
  target.dispatchEvent(event)
}

// No keyup ends this: Shift can come up before Enter, and another window can take a release.
function swallowing(keys?: ReadonlySet<string>) {
  return function swallow(event: KeyboardEvent): void {
    if (event.repeat) {
      if (keys?.has(event.key) === false) return
      event.preventDefault()
      event.stopImmediatePropagation()
    } else if (!MODIFIERS.has(event.key) && !sentByCode.has(event))
      window.removeEventListener("keydown", swallow, true)
  }
}

const everyKey = swallowing()

/**
 * Holds back only the repeats of a key that is down. A keydown handler that moves the focus also
 * calls `preventDefault()`, or the same press can act on what gets the focus.
 */
export function ignoreHeldKey(keys?: ReadonlySet<string>): void {
  window.addEventListener("keydown", keys === undefined ? everyKey : swallowing(keys), true)
}
