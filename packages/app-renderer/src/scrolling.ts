import { scrollsByKey } from "./files/userScrolls.ts"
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
  dropLanding()
  cancelAnimationFrame(again)
  place()
  again = requestAnimationFrame(place)
}

/** Centring what is taller than the room there is would put its top out of view. */
function blockFor(element: HTMLElement, position: ScrollLogicalPosition): ScrollLogicalPosition {
  const scroller = position === "center" ? scrollParent(element) : null
  const tall =
    scroller !== null &&
    element.getBoundingClientRect().height > scroller.clientHeight - scrollPaddingTopOf(scroller)
  return tall ? "start" : position
}

const scrollSmoothly = (element: HTMLElement, position: ScrollLogicalPosition): void =>
  element.scrollIntoView({ behavior: "smooth", block: blockFor(element, position) })

// Chromium adds a smooth scroll's next step to a place set under it, and drops one asked for at once.
const FRAMES_UNTIL_AGAIN = 2
const FRAMES_AT_REST = 20

interface Landing {
  readonly scroller: HTMLElement
  readonly resume: () => void
  readonly stop: () => void
}

let landing: Landing | undefined

export function dropLanding(): void {
  landing?.stop()
  landing = undefined
}

/** For a page moved by the app, which ends a smooth scroll: a landing under way goes on. */
export function resumeLanding(scroller: HTMLElement): void {
  if (landing?.scroller === scroller) landing.resume()
}

function underWay(element: HTMLElement, position: ScrollLogicalPosition, scroller: HTMLElement) {
  let top = scroller.scrollTop
  let still = 0
  let untilAgain = 0
  let frame = 0
  const pressed = (event: KeyboardEvent) => {
    if (event.key === "Tab" || scrollsByKey(event)) dropLanding()
  }
  const watch = () => {
    still = scroller.scrollTop === top ? still + 1 : 0
    top = scroller.scrollTop
    if (!element.isConnected) return dropLanding()
    if (untilAgain > 0 && --untilAgain === 0) {
      still = 0
      scrollSmoothly(element, position)
    }
    if (still === FRAMES_AT_REST) return dropLanding()
    frame = requestAnimationFrame(watch)
  }
  scroller.addEventListener("wheel", dropLanding, { passive: true })
  scroller.addEventListener("pointerdown", dropLanding, true)
  window.addEventListener("keydown", pressed, true)
  frame = requestAnimationFrame(watch)
  return {
    scroller,
    resume: () => {
      untilAgain = FRAMES_UNTIL_AGAIN
    },
    stop: () => {
      cancelAnimationFrame(frame)
      scroller.removeEventListener("wheel", dropLanding)
      scroller.removeEventListener("pointerdown", dropLanding, true)
      window.removeEventListener("keydown", pressed, true)
    },
  }
}

export function bringIntoView(
  element: HTMLElement,
  position: ScrollLogicalPosition,
  atOnce = false,
): void {
  if (atOnce) {
    const block = blockFor(element, position)
    return placeAtOnce(() => element.scrollIntoView({ behavior: "instant", block }))
  }
  dropLanding()
  cancelAnimationFrame(again)
  scrollSmoothly(element, position)
  const scroller = scrollParent(element)
  if (scroller !== null) landing = underWay(element, position, scroller)
}
