export const MIN_RUNBOOK_WIDTH = 400

export const PANEL_ROOM = 432

export const KEY_STEP = 16

/** Windows' default drag width (SM_CXDRAG): a renderer can't read the OS's own. */
export const DRAG_THRESHOLD = 4

export const clampWidth = (width: number, splitWidth: number): number =>
  Math.round(Math.max(MIN_RUNBOOK_WIDTH, Math.min(width, splitWidth - PANEL_ROOM)))

export const keyedWidth = (key: string, width: number, splitWidth: number): number | undefined => {
  if (key === "ArrowLeft") return clampWidth(width - KEY_STEP, splitWidth)
  if (key === "ArrowRight") return clampWidth(width + KEY_STEP, splitWidth)
  return undefined
}

export type Held =
  | { readonly _tag: "Dragged"; readonly width: number }
  | { readonly _tag: "Asked"; readonly width: number | null }

export const shownWidth = (saved: number | null, held: Held | undefined): number | null =>
  held === undefined ? saved : held.width
