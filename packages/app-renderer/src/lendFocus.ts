const intoDialog = (target: EventTarget | null): boolean =>
  target instanceof Element && target.closest('[role="dialog"], [role="alertdialog"]') !== null

export function onceFocusLeaves(element: Element, then: () => void): void {
  const blurred = (event: Event) => {
    // Switching to another window blurs the element, and the page keeps its focus there.
    if (element.ownerDocument.activeElement === element) return
    if (intoDialog((event as FocusEvent).relatedTarget)) return
    element.removeEventListener("blur", blurred)
    then()
  }
  element.addEventListener("blur", blurred)
}

const takesFocus = (element: HTMLElement): boolean => {
  element.focus({ preventScroll: true })
  return element.ownerDocument.activeElement === element
}

/** A tabindex makes a click anywhere inside the element focus it, so it lasts only while it has the focus. */
export function lendFocus(element: HTMLElement): boolean {
  if (takesFocus(element)) return true
  if (element.hasAttribute("tabindex")) return false
  element.tabIndex = -1
  if (!takesFocus(element)) {
    element.removeAttribute("tabindex")
    return false
  }
  onceFocusLeaves(element, () => element.removeAttribute("tabindex"))
  return true
}
