import { type RefObject, useLayoutEffect, useRef } from "react"
import { isDrawn } from "./find/matches.ts"
import { type Anchor, trackLastUsed } from "./lastUsed.ts"
import { trackTopText } from "./topText.ts"

const LIMIT_MILLIS = 10_000

const holds = new WeakMap<HTMLElement, () => boolean>()

export interface KeptHeight {
  readonly holds: () => boolean
  readonly stop: () => void
}

export function keepHeight(
  scroller: HTMLElement,
  element: HTMLElement,
  height: number,
): KeptHeight {
  let holding = true
  const correct = () => {
    if (!holding || scroller.clientHeight === 0 || !element.isConnected || !isDrawn(element)) return
    const top = element.getBoundingClientRect().top - scroller.getBoundingClientRect().top
    scroller.scrollTop += top - height
  }
  const sizes = new ResizeObserver(correct)
  sizes.observe(scroller)
  let content = element
  while (content.parentElement !== null && content.parentElement !== scroller)
    content = content.parentElement
  sizes.observe(content)
  const stop = () => {
    holding = false
    sizes.disconnect()
    clearTimeout(limit)
  }
  const limit = setTimeout(stop, LIMIT_MILLIS)
  holds.set(scroller, () => holding && element.isConnected && isDrawn(element))
  return { holds: () => holding, stop }
}

type Column = "shown" | "hidden"

export function useKeptAcross(split: RefObject<HTMLElement | null>, files: Column, wide: boolean) {
  const was = useRef(files)
  const across = useRef<(box: HTMLElement, from: Column, to: Column) => void>(undefined)

  useLayoutEffect(() => {
    const scroller = split.current?.querySelector<HTMLElement>(":scope > .app-main")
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
      if (holds.get(scroller)?.() === true) return
      box.dataset.files = from
      scroller.scrollTop = scrolledTo
      let anchor: Anchor | undefined = lastUsed.anchor()
      if (anchor === undefined && scroller.scrollTop > 0) {
        const text = topText(scroller)
        anchor = text && { element: text, edge: "top" }
      }
      const heightOf = ({ element, edge }: Anchor) =>
        element.getBoundingClientRect()[edge] - scroller.getBoundingClientRect().top
      const before = anchor && heightOf(anchor)
      box.dataset.files = to
      if (anchor !== undefined && before !== undefined)
        scroller.scrollTop += heightOf(anchor) - before
      scrolled()
    }
    return () => {
      scroller.removeEventListener("scroll", scrolled)
      lastUsed.stop()
    }
  }, [split])

  useLayoutEffect(() => {
    const from = was.current
    was.current = files
    if (from !== files && wide && split.current !== null)
      across.current?.(split.current, from, files)
  }, [split, files, wide])
}
