import { type RefObject, useLayoutEffect, useRef } from "react"
import { isDrawn } from "./find/matches.ts"
import { type Anchor, trackLastUsed } from "./lastUsed.ts"
import { resumeLanding } from "./scrolling.ts"
import { trackTopText } from "./topText.ts"

const LIMIT_MILLIS = 10_000

export interface KeptHeight {
  readonly holds: () => boolean
  readonly correct: () => void
  readonly follow: (element: HTMLElement) => void
  /** The scroller, or its scroll, was moved by `by` on purpose. */
  readonly shift: (by: number) => void
  /** Whether anything else has scrolled since. The end of a page that got shorter doesn't count. */
  readonly scrolledAway: () => boolean
  readonly stop: () => void
}

interface Holding extends Pick<KeptHeight, "correct" | "shift" | "stop"> {
  readonly keeps: () => boolean
}

const holds = new WeakMap<HTMLElement, Holding>()

/** For a scroller that moved down by `by` in the window, so what it holds stays on the screen. */
export const shiftHold = (scroller: HTMLElement, by: number): void => holds.get(scroller)?.shift(by)

export const heightIn = (scroller: HTMLElement, element: Anchor["element"]): number =>
  element.getBoundingClientRect().top - scroller.getBoundingClientRect().top

/** One at a time for a scroller, and the browser keeps no place of its own there meanwhile. */
export function keepHeight(
  scroller: HTMLElement,
  element: HTMLElement,
  height: number,
  limitMillis: number | null = LIMIT_MILLIS,
  atTop?: Element | null,
): KeptHeight {
  holds.get(scroller)?.stop()
  let holding = true
  let held = element
  let wanted = height
  let left = scroller.scrollTop
  const keeps = () => holding && held.isConnected && isDrawn(held)
  const placeOf = () => (atTop ? heightIn(scroller, atTop) + scroller.scrollTop : 0)
  let placed = placeOf()
  const correct = () => {
    if (scroller.clientHeight === 0 || !keeps()) return
    const place = placeOf()
    if (scroller.scrollTop === 0) wanted += place - placed
    placed = place
    scroller.scrollTop += heightIn(scroller, held) - wanted
    left = scroller.scrollTop
  }
  const shift = (by: number) => {
    wanted -= by
    left = scroller.scrollTop
  }
  const sizes = new ResizeObserver(correct)
  for (const each of [scroller, ...scroller.children]) sizes.observe(each)
  const stop = () => {
    if (!holding) return
    holding = false
    sizes.disconnect()
    clearTimeout(limit)
    scroller.style.overflowAnchor = ""
  }
  const limit = limitMillis === null ? undefined : setTimeout(stop, limitMillis)
  scroller.style.overflowAnchor = "none"
  holds.set(scroller, { keeps, correct, shift, stop })
  return {
    holds: () => holding,
    correct,
    follow: (next) => {
      held = next
    },
    shift,
    scrolledAway: () => {
      const { scrollTop, scrollHeight, clientHeight } = scroller
      const cut = scrollTop < left && scrollTop + clientHeight >= scrollHeight - 1
      return !cut && Math.abs(scrollTop - left) >= 1
    },
    stop,
  }
}

type Column = "shown" | "hidden"

export interface Beside {
  readonly files: Column
  readonly contents: Column
}

function show(split: HTMLElement, { files, contents }: Beside): void {
  split.dataset.files = files
  split.parentElement!.dataset.contents = contents
}

export function useKeptAcross(
  split: RefObject<HTMLElement | null>,
  { files, contents }: Beside,
  wide: boolean,
) {
  const was = useRef<Beside>({ files, contents })
  const across = useRef<(box: HTMLElement, from: Beside, to: Beside) => void>(undefined)

  useLayoutEffect(() => {
    const scroller = split.current?.querySelector<HTMLElement>(
      ":scope > .runbook-column > .app-main",
    )
    if (!scroller) return
    const lastUsed = trackLastUsed(scroller)
    const topText = trackTopText()
    // The browser may move the scroll as the column changes, before this can measure.
    let scrolledTo = scroller.scrollTop
    const scrolled = () => {
      scrolledTo = scroller.scrollTop
    }
    scroller.addEventListener("scroll", scrolled, { passive: true })
    across.current = (box, from, to) => {
      const hold = holds.get(scroller)
      if (hold?.keeps() === true) return hold.correct()
      show(box, from)
      scroller.scrollTop = scrolledTo
      let anchor: Anchor | undefined = lastUsed.anchor()
      if (anchor === undefined && scroller.scrollTop > 0) {
        const text = topText(scroller)
        anchor = text && { element: text, edge: "top" }
      }
      const heightOf = ({ element, edge }: Anchor) =>
        element.getBoundingClientRect()[edge] - scroller.getBoundingClientRect().top
      const before = anchor && heightOf(anchor)
      show(box, to)
      if (anchor !== undefined && before !== undefined)
        scroller.scrollTop += heightOf(anchor) - before
      scrolled()
      resumeLanding(scroller)
    }
    return () => {
      scroller.removeEventListener("scroll", scrolled)
      lastUsed.stop()
    }
  }, [split])

  useLayoutEffect(() => {
    const from = was.current
    was.current = { files, contents }
    const changed = from.files !== files || from.contents !== contents
    if (changed && wide && split.current !== null)
      across.current?.(split.current, from, { files, contents })
  }, [split, files, contents, wide])
}
