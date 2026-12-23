/** PopoverContent's `sideOffset`, and a margin to the window's edge. */
const TAKEN = 4 + 8

export const listPlace = ({ top, bottom }: DOMRect, tallest: number) => {
  const below = window.innerHeight - bottom - TAKEN
  const above = top - TAKEN
  const side = below >= tallest || below >= above ? ("bottom" as const) : ("top" as const)
  return { side, height: Math.min(side === "bottom" ? below : above, tallest) }
}
