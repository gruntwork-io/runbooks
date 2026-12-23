export const MODIFIERS: ReadonlySet<string> = new Set([
  "Shift",
  "Control",
  "Alt",
  "AltGraph",
  "Meta",
  "CapsLock",
  "Fn",
])

// No keyup ends this: Shift can come up before Enter, and another window can take a release.
function swallow(event: KeyboardEvent): void {
  if (event.repeat) {
    event.preventDefault()
    event.stopImmediatePropagation()
  } else if (!MODIFIERS.has(event.key)) window.removeEventListener("keydown", swallow, true)
}

/**
 * Holds back only the repeats of a key that is down. A keydown handler that moves the focus also
 * calls `preventDefault()`, or the same press can act on what gets the focus.
 */
export function ignoreHeldKey(): void {
  window.addEventListener("keydown", swallow, true)
}
