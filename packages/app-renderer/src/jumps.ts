/**
 * A jump: a move a person makes to a place in the runbook, by the palette's
 * Jump to section, a page's bar, Contents or links (`pages.tsx`), a link to
 * a block's frame (`goToBlock`), or the title bar's step count, which goes
 * by a link's way. Each tells where it landed (`tellJumped`), and the title
 * bar says where that is among the runbook's steps (`progress.tsx`).
 *
 * It goes as an event at the window, as find's commands do
 * (find/commands.ts), so a place that jumps needs nothing of the title bar.
 */

const JUMPED = "runbooks:jumped"

/**
 * Where each jump's event landed. The event is made by the window it goes
 * to, as an event of another window's making is refused there, so it
 * carries nothing of its own.
 */
const landedBy = new WeakMap<Event, Element>()

/** Tells the window a jump landed at `landed`: a heading, a page or a block's frame. */
export function tellJumped(landed: Element): void {
  const view = landed.ownerDocument.defaultView
  if (view === null) return
  const event = new view.Event(JUMPED)
  landedBy.set(event, landed)
  view.dispatchEvent(event)
}

/** Calls `handle` with where each jump lands, until the returned function is called. */
export function onJumped(handle: (landed: Element) => void): () => void {
  const listener = (event: Event) => {
    const landed = landedBy.get(event)
    if (landed !== undefined) handle(landed)
  }
  window.addEventListener(JUMPED, listener)
  return () => window.removeEventListener(JUMPED, listener)
}
