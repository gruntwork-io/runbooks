const JUMPED = "runbooks:jumped"

const landedBy = new WeakMap<Event, Element>()

export function tellJumped(landed: Element): void {
  const view = landed.ownerDocument.defaultView
  if (view === null) return
  const event = new view.Event(JUMPED)
  landedBy.set(event, landed)
  view.dispatchEvent(event)
}

export function onJumped(handle: (landed: Element) => void): () => void {
  const listener = (event: Event) => {
    const landed = landedBy.get(event)
    if (landed !== undefined) handle(landed)
  }
  window.addEventListener(JUMPED, listener)
  return () => window.removeEventListener(JUMPED, listener)
}
