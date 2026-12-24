/** Whether the second click of a double click reaches a button that stands there by then. */
export function secondClickArrives(): boolean {
  const button = document.createElement("button")
  let pressed = false
  button.addEventListener("click", () => {
    pressed = true
  })
  document.body.append(button)
  for (const type of ["mousedown", "mouseup", "click"])
    button.dispatchEvent(new MouseEvent(type, { detail: 2, bubbles: true, cancelable: true }))
  button.remove()
  return pressed
}
