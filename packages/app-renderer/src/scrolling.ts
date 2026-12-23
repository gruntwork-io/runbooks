import { isDrawn } from "./find/matches.ts"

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

/** Of the marks that are drawn, the lowest whose top is at or above the line. */
export function lastReached<T extends { readonly element: Element }>(
  marks: Iterable<T>,
  line: number,
  within: (element: Element) => boolean = () => true,
): T | undefined {
  let last: { readonly top: number; readonly mark: T } | undefined
  for (const mark of marks) {
    if (!isDrawn(mark.element) || !within(mark.element)) continue
    const top = mark.element.getBoundingClientRect().top
    if (top <= line && (last === undefined || top >= last.top)) last = { top, mark }
  }
  return last?.mark
}

let again = 0

/** A smooth scroll under way still adds its next step to this place, so it is set again a frame later. */
export function placeAtOnce(place: () => void): void {
  cancelAnimationFrame(again)
  place()
  again = requestAnimationFrame(place)
}

/** Centring what is taller than the room there is would put its top out of view. */
export function bringIntoView(
  element: HTMLElement,
  position: ScrollLogicalPosition,
  atOnce = false,
): void {
  const scroller = position === "center" ? scrollParent(element) : null
  const tall =
    scroller !== null &&
    element.getBoundingClientRect().height > scroller.clientHeight - scrollPaddingTopOf(scroller)
  const block = tall ? "start" : position
  if (atOnce) return placeAtOnce(() => element.scrollIntoView({ behavior: "instant", block }))
  cancelAnimationFrame(again)
  element.scrollIntoView({ behavior: "smooth", block })
}
