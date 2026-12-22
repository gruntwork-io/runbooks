const MODIFIERS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "Fn"])

// No keyup ends this: Shift can come up before Enter, and another window can take a release.
function swallow(event: KeyboardEvent): void {
  if (event.repeat) {
    event.preventDefault()
    event.stopImmediatePropagation()
  } else if (!MODIFIERS.has(event.key)) window.removeEventListener("keydown", swallow, true)
}

/** Holds back the repeats of a key that is down, so they don't press whatever takes the focus next. */
export function ignoreHeldKey(): void {
  window.addEventListener("keydown", swallow, true)
}
