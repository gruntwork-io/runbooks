/**
 * The rules of the divider between the runbook and the Files panel, as
 * today's: the runbook is at least 400px wide and leaves the panel at least
 * 432px (27rem, the panel's 25rem and the divider's room), an arrow key
 * moves it 16px, and the width the person dragged is the
 * `Settings.runbookWidth` the engine keeps, null for the layout's own.
 */

/** The narrowest the runbook's pane is dragged. */
export const MIN_RUNBOOK_WIDTH = 400

/** What the pane leaves the divider and the panel, at the least: `max-width: calc(100% - 27rem)` in app.css. */
export const PANEL_ROOM = 432

/** How far an arrow key moves the divider. */
export const KEY_STEP = 16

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
 * The width a drag or key shows while its save is out (`held`), over the
 * settings' `saved`: the held one while the settings still say what they
 * said as the drag began (`basis`); once they change, to the width saved or
 * any other, the settings'.
 */
export interface Held {
  readonly width: number | null
  readonly basis: number | null
}

export const shownWidth = (saved: number | null, held: Held | undefined): number | null =>
  held !== undefined && held.basis === saved ? held.width : saved
