const HEARD = ["mousedown", "mouseup", "click", "dblclick"] as const
const CONTROLS =
  'a, button, input, label, select, summary, textarea, [role^="menuitem"], [role="option"], [role="separator"], [role="treeitem"]'

interface Pressed {
  readonly on: Element
  readonly name: string
  readonly layer: Element
  /** What there was to press: a control drawn since may be the first one, drawn anew. */
  readonly there: WeakSet<Element>
}

let first: Pressed | "unheard" | undefined
let heldBack = false

export const isRepeatedClick = ({ detail }: Pick<UIEvent, "detail">): boolean => detail > 1

export const wasHeldBack = (): boolean => heldBack

const layerOf = (element: Element): Element => element.closest("body > *") ?? document.body

function controlAt(target: EventTarget | null): Element {
  if (!(target instanceof Element)) return document.body
  const control = target.closest(CONTROLS)
  return (
    (control instanceof HTMLLabelElement ? control.control : null) ?? control ?? layerOf(target)
  )
}

const labelOf = (control: Element) =>
  control instanceof HTMLInputElement ||
  control instanceof HTMLSelectElement ||
  control instanceof HTMLTextAreaElement
    ? control.labels?.[0]
    : control

/** A layer has none: its words are all of the page's, which change all the time. */
const nameOf = (on: Element): string =>
  on.matches(CONTROLS)
    ? [
        on.tagName,
        on.getAttribute("role"),
        on.getAttribute("aria-label") ?? labelOf(on)?.textContent,
      ].join("\n")
    : ""

const isFirst = (on: Element): boolean =>
  first !== undefined &&
  first !== "unheard" &&
  (on === first.on ||
    (!first.on.isConnected &&
      !first.there.has(on) &&
      layerOf(on) === first.layer &&
      nameOf(on) === first.name))

function hear(event: MouseEvent): void {
  const repeated = isRepeatedClick(event)
  if (event.type === "mousedown") {
    const on = controlAt(event.target)
    const anew = !repeated || first === "unheard"
    heldBack = !anew && !isFirst(on)
    if (anew) {
      const there = new WeakSet(document.querySelectorAll(CONTROLS))
      first = { on, name: nameOf(on), layer: layerOf(on), there }
    }
  }
  if (!repeated || (first !== undefined && !heldBack)) return
  event.preventDefault()
  event.stopImmediatePropagation()
}

// macOS gives the click that brings a window to the front to no page, yet counts the next with it.
function loseFirst(): void {
  first = document.activeElement?.matches("webview") === true ? undefined : "unheard"
}

export function followPresses(): void {
  window.addEventListener("blur", loseFirst)
  for (const each of HEARD) window.addEventListener(each, hear, true)
}

/** For a control that means something else, or asks again, once pressed: its second press doesn't count either. */
export function ignoreRepeatedClicks(): void {
  first = undefined
}
