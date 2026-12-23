const HEARD = ["mousedown", "mouseup", "click", "dblclick"] as const

/** The browser counts presses near one another in time and place, whatever is there by then. */
export const isRepeatedClick = ({ detail }: Pick<UIEvent, "detail">): boolean => detail > 1

function swallow(event: MouseEvent): void {
  if (isRepeatedClick(event)) {
    event.preventDefault()
    event.stopImmediatePropagation()
  } else if (event.type === "mousedown")
    for (const each of HEARD) window.removeEventListener(each, swallow, true)
}

/** `ignoreHeldKey()` for the pointer: call it in a click that changes what is under it. */
export function ignoreRepeatedClicks(): void {
  for (const each of HEARD) window.addEventListener(each, swallow, true)
}
