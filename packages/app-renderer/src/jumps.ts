const JUMPED = "runbooks:jumped"

const landedBy = new WeakMap<
  Event,
  { readonly landed: Element; readonly before: string | undefined; readonly quiet: boolean }
>()

const WAITING = "runbooks:waiting"

const waitingBy = new WeakMap<Event, Element>()

/** A step was left for the trust notice, to come back to once the runbook is trusted. */
export function tellWaiting(from: Element): void {
  const event = new window.Event(WAITING)
  waitingBy.set(event, from)
  window.dispatchEvent(event)
}

export function onWaiting(handle: (from: Element) => void): () => void {
  const listener = (event: Event) => {
    const from = waitingBy.get(event)
    if (from !== undefined) handle(from)
  }
  window.addEventListener(WAITING, listener)
  return () => window.removeEventListener(WAITING, listener)
}

const FOUND = "runbooks:found"

const foundBy = new WeakMap<Event, { readonly match: Element | undefined }>()

/** Find went to a match, or back from one. Nothing announces it, as Find says its own count. */
export function tellFound(match: Element | undefined): void {
  const event = new window.Event(FOUND)
  foundBy.set(event, { match })
  window.dispatchEvent(event)
}

export function onFound(handle: (match: Element | undefined) => void): () => void {
  const listener = (event: Event) => {
    const found = foundBy.get(event)
    if (found !== undefined) handle(found.match)
  }
  window.addEventListener(FOUND, listener)
  return () => window.removeEventListener(FOUND, listener)
}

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

/** `before` is announced ahead of where the page went, in the same words. `quiet` says neither. */
export function tellJumped(landed: Element, before?: string, quiet = false): void {
  const view = landed.ownerDocument.defaultView
  if (view === null) return
  const event = new view.Event(JUMPED)
  landedBy.set(event, { landed, before, quiet })
  view.dispatchEvent(event)
}

export function onJumped(
  handle: (landed: Element, before?: string, quiet?: boolean) => void,
): () => void {
  const listener = (event: Event) => {
    const jump = landedBy.get(event)
    if (jump !== undefined) handle(jump.landed, jump.before, jump.quiet)
  }
  window.addEventListener(JUMPED, listener)
  return () => window.removeEventListener(JUMPED, listener)
}
