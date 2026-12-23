import { isDrawn } from "./find/matches.ts"
import { onJumped } from "./jumps.ts"

const CONTROLS =
  'a[href], button, input, select, textarea, summary, [contenteditable], [tabindex]:not([tabindex="-1"])'

export interface Anchor {
  readonly element: Pick<Element, "getBoundingClientRect">
  readonly edge: "top" | "bottom"
}

export interface LastUsed {
  readonly anchor: () => Anchor | undefined
  readonly stop: () => void
}

const onPage = (ref: WeakRef<Element> | undefined): Element | undefined => {
  const element = ref?.deref()
  return element?.isConnected === true ? element : undefined
}

function inView(scroller: Element, element: Element, edge: Anchor["edge"]): boolean {
  if (!isDrawn(element)) return false
  const view = scroller.getBoundingClientRect()
  const bar = element.parentElement?.closest("[data-runbook-page]")?.querySelector(".page-bar")
  const line = Math.max(view.top, bar?.getBoundingClientRect().bottom ?? view.top)
  const at = element.getBoundingClientRect()[edge]
  return edge === "top" ? at >= line && at < view.bottom : at > line && at <= view.bottom
}

export function trackLastUsed(scroller: HTMLElement): LastUsed {
  let control: WeakRef<Element> | undefined
  let step: WeakRef<Element> | undefined
  const take = (element: Element) => {
    control = new WeakRef(element)
    const frame = element.closest(".block, .block-bare")
    step = frame === null ? undefined : new WeakRef(frame)
  }
  const used = ({ target }: Event) => {
    const found = target instanceof Element ? target.closest(CONTROLS) : null
    if (found !== null) take(found)
  }
  const tabbed = (event: KeyboardEvent) => {
    if (event.key === "Tab" && event.target instanceof Element) take(event.target)
  }
  scroller.addEventListener("click", used, true)
  scroller.addEventListener("input", used, true)
  scroller.addEventListener("keyup", tabbed, true)
  const unfollow = onJumped((landed) => {
    if (scroller.contains(landed)) take(landed)
  })
  return {
    anchor: () => {
      const element = onPage(control)
      if (element === undefined) control = undefined
      else if (inView(scroller, element, "top")) return { element, edge: "top" }
      const frame = onPage(step)
      if (frame === undefined) {
        step = undefined
        return
      }
      const edge = (["bottom", "top"] as const).find((one) => inView(scroller, frame, one))
      return edge === undefined ? undefined : { element: frame, edge }
    },
    stop: () => {
      scroller.removeEventListener("click", used, true)
      scroller.removeEventListener("input", used, true)
      scroller.removeEventListener("keyup", tabbed, true)
      unfollow()
    },
  }
}
