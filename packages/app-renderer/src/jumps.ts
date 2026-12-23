const JUMPED = "runbooks:jumped"

const landedBy = new WeakMap<Event, Element>()

const SAID = "runbooks:said"

const saidBy = new WeakMap<Event, string>()

export function tellSaid(words: string): void {
  const event = new window.Event(SAID)
  saidBy.set(event, words)
  window.dispatchEvent(event)
}

export function onSaid(handle: (words: string) => void): () => void {
  const listener = (event: Event) => {
    const words = saidBy.get(event)
    if (words !== undefined) handle(words)
  }
  window.addEventListener(SAID, listener)
  return () => window.removeEventListener(SAID, listener)
}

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
