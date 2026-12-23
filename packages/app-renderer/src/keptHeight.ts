import { isDrawn } from "./find/matches.ts"

const LIMIT_MILLIS = 10_000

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
  return { holds: () => holding, stop }
}
