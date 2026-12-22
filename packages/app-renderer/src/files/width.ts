export const MIN_RUNBOOK_WIDTH = 400

export const PANEL_ROOM = 432

export const KEY_STEP = 16

/** Windows' default drag width (SM_CXDRAG): a renderer can't read the OS's own. */
export const DRAG_THRESHOLD = 4

export const clampWidth = (width: number, splitWidth: number): number =>
  Math.round(Math.max(MIN_RUNBOOK_WIDTH, Math.min(width, splitWidth - PANEL_ROOM)))

const stepped = (
  key: string,
  width: number,
  clamp: (width: number) => number,
): number | undefined => {
  if (key === "ArrowLeft") return clamp(width - KEY_STEP)
  if (key === "ArrowRight") return clamp(width + KEY_STEP)
  return undefined
}

export const keyedWidth = (key: string, width: number, splitWidth: number): number | undefined =>
  stepped(key, width, (next) => clampWidth(next, splitWidth))

export const TREE_DEFAULT_WIDTH = 225

export const MIN_TREE_WIDTH = 150

export const MAX_TREE_WIDTH = 400

export const TREE_HANDLE_WIDTH = 9

export const MIN_VIEWER_WIDTH = 160

export const clampTreeWidth = (width: number, rowWidth: number): number =>
  Math.round(
    Math.max(
      MIN_TREE_WIDTH,
      Math.min(width, MAX_TREE_WIDTH, rowWidth - TREE_HANDLE_WIDTH - MIN_VIEWER_WIDTH),
    ),
  )

export const keyedTreeWidth = (key: string, width: number, rowWidth: number): number | undefined =>
  stepped(key, width, (next) => clampTreeWidth(next, rowWidth))

export type Held =
  | { readonly _tag: "Dragged"; readonly width: number }
  | { readonly _tag: "Asked"; readonly width: number | null }

export const shownWidth = (saved: number | null, held: Held | undefined): number | null =>
  held === undefined ? saved : held.width
