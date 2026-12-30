import { act } from "react"

/**
 * Whether the second click of a double click reaches `pressed`, or, with none given, a button that
 * stands there by then.
 */
export function secondClickArrives(pressed?: Element): boolean {
  const on = pressed ?? document.body.appendChild(document.createElement("button"))
  let arrived = false
  const hear = () => {
    arrived = true
  }
  on.addEventListener("click", hear)
  act(() => {
    for (const type of ["mousedown", "mouseup", "click"])
      on.dispatchEvent(new MouseEvent(type, { detail: 2, bubbles: true, cancelable: true }))
  })
  on.removeEventListener("click", hear)
  if (pressed === undefined) on.remove()
  return arrived
}
