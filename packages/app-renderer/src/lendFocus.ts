import { ignoreHeldKey } from "./heldKey.ts"

const intoDialog = (target: EventTarget | null): boolean =>
  target instanceof Element && target.closest('[role="dialog"], [role="alertdialog"]') !== null

export function onceFocusLeaves(element: Element, then: () => void): void {
  const page = element.ownerDocument
  const left = () => {
    element.removeEventListener("blur", blurred)
    page.removeEventListener("focusin", landed)
    then()
  }
  // Where a dialog leaves the focus: back on the element, or elsewhere.
  const landed = ({ target }: Event) => {
    if (intoDialog(target)) return
    if (target === element) page.removeEventListener("focusin", landed)
    else left()
  }
  const blurred = (event: Event) => {
    // Switching to another window blurs the element, and the page keeps its focus there.
    if (page.activeElement === element) return
    if (intoDialog((event as FocusEvent).relatedTarget)) page.addEventListener("focusin", landed)
    else left()
  }
  element.addEventListener("blur", blurred)
}

const takesFocus = (element: HTMLElement, ringed: boolean): boolean => {
  // A browser shows no ring after a key pressed with ⌘ or Ctrl unless asked.
  element.focus({ preventScroll: true, ...(ringed ? { focusVisible: true } : {}) })
  return element.ownerDocument.activeElement === element
}

/** A tabindex makes a click anywhere inside the element focus it, so it lasts only while it has the focus. */
export function lendFocus(element: HTMLElement, ringed = false): boolean {
  if (takesFocus(element, ringed)) return true
  if (element.hasAttribute("tabindex")) return false
  element.tabIndex = -1
  if (!takesFocus(element, ringed)) {
    element.removeAttribute("tabindex")
    return false
  }
  onceFocusLeaves(element, () => element.removeAttribute("tabindex"))
  return true
}

const FIELD = "input, textarea, select, iframe, [contenteditable]:not([contenteditable=false])"
const BLOCK = "section[data-class]"

/** For a move the person didn't make: leaves the focus in another block's field. */
export function focusUnlessTypingElsewhere(element: HTMLElement | null): void {
  if (element === null) return
  const active = element.ownerDocument.activeElement
  if (active?.matches(FIELD) === true && active.closest(BLOCK) !== element.closest(BLOCK)) return
  // A held Enter would press what gets the focus.
  ignoreHeldKey()
  element.focus()
}
