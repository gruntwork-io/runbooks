/**
 * The rules of the divider between the runbook and the Files panel, as
 * today's: the runbook is at least 400px wide and leaves the panel at least
 * 432px (27rem, the panel's 25rem and the divider's room), an arrow key
 * moves it 16px, and the width the person dragged is the
 * `Settings.runbookWidth` the engine keeps, null for the layout's own. Not
 * as today's: a press drags only once it moves past `DRAG_THRESHOLD`.
 */

/** The narrowest the runbook's pane is dragged. */
export const MIN_RUNBOOK_WIDTH = 400

/** What the pane leaves the divider and the panel, at the least: `max-width: calc(100% - 27rem)` in app.css. */
export const PANEL_ROOM = 432

/** How far an arrow key moves the divider. */
export const KEY_STEP = 16

/**
 * How far a press moves, in CSS pixels, before it drags the divider: one
 * that moves no further is a click, so a double-click's presses save no
 * width beside its reset. Windows' default drag width (SM_CXDRAG); a
 * renderer can't read the OS's own.
 */
export const DRAG_THRESHOLD = 4

/** `width`, whole pixels, in the bounds a split `splitWidth` wide gives the runbook. */
export const clampWidth = (width: number, splitWidth: number): number =>
  Math.round(Math.max(MIN_RUNBOOK_WIDTH, Math.min(width, splitWidth - PANEL_ROOM)))

/** The width an arrow key gives, or undefined for any other key. */
export const keyedWidth = (key: string, width: number, splitWidth: number): number | undefined => {
  if (key === "ArrowLeft") return clampWidth(width - KEY_STEP, splitWidth)
  if (key === "ArrowRight") return clampWidth(width + KEY_STEP, splitWidth)
  return undefined
}

/**
 * A width the window shows in place of the settings': where a drag has the
 * divider, or a width the window asked the engine to keep, from the ask
 * until the engine answers it. Each ask holds its own value, and its
 * answer drops only that value, so one a later drag or ask holds stays.
 */
export type Held =
  | { readonly _tag: "Dragged"; readonly width: number }
  | { readonly _tag: "Asked"; readonly width: number | null }

/** The width the split shows: the held one, else the settings' `saved`. */
export const shownWidth = (saved: number | null, held: Held | undefined): number | null =>
  held === undefined ? saved : held.width
