export function onceFocusLeaves(element: HTMLElement, then: () => void): void {
  const blurred = () => {
    // Switching to another window blurs the element, and the page keeps its focus there.
    if (element.ownerDocument.activeElement === element) return
    element.removeEventListener("blur", blurred)
    then()
  }
  element.addEventListener("blur", blurred)
}

const takesFocus = (element: HTMLElement, options: FocusOptions): boolean => {
  element.focus({ ...options, preventScroll: true })
  return element.ownerDocument.activeElement === element
}

/** A tabindex makes a click anywhere inside the element focus it, so it lasts only while it has the focus. */
export function lendFocus(element: HTMLElement, options: FocusOptions = {}): boolean {
  if (takesFocus(element, options)) return true
  if (element.hasAttribute("tabindex")) return false
  element.tabIndex = -1
  if (!takesFocus(element, options)) {
    element.removeAttribute("tabindex")
    return false
  }
  onceFocusLeaves(element, () => element.removeAttribute("tabindex"))
  return true
}
