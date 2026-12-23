export function scrollParent(element: HTMLElement): HTMLElement | null {
  const view = element.ownerDocument.defaultView
  for (let at = element.parentElement; at !== null; at = at.parentElement) {
    const overflow = view?.getComputedStyle(at).overflowY
    if (overflow === "auto" || overflow === "scroll") return at
  }
  return null
}

export const scrollPaddingTopOf = (element: Element): number =>
  Number.parseFloat(
    element.ownerDocument.defaultView?.getComputedStyle(element).scrollPaddingTop ?? "",
  ) || 0

/** Centring what is taller than the room there is would put its top out of view. */
export function bringIntoView(element: HTMLElement, position: ScrollLogicalPosition): void {
  const scroller = position === "center" ? scrollParent(element) : null
  const tall =
    scroller !== null &&
    element.getBoundingClientRect().height > scroller.clientHeight - scrollPaddingTopOf(scroller)
  element.scrollIntoView({ behavior: "smooth", block: tall ? "start" : position })
}
