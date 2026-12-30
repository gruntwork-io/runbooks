/**
 * Runs in the page, so it names nothing outside itself. It says each notice in the console as it is
 * drawn or renamed: a look after the step would miss one that went again, and a reload empties the page.
 */
export function sayWhatIsDrawn(): void {
  const notices = '[data-notice], [aria-label="Trust this runbook"]'
  const said = new WeakMap<Element, string>()
  const say = (notice: Element) => {
    const name = notice.getAttribute("aria-label") ?? notice.getAttribute("data-notice") ?? ""
    if (said.get(notice) === name) return
    said.set(notice, name)
    console.warn(`walk drew ${name}`)
  }
  new MutationObserver((changes) => {
    for (const { type, target, addedNodes } of changes)
      for (const node of type === "attributes" ? [target] : addedNodes) {
        if (!(node instanceof Element)) continue
        const around = node.closest(notices)
        if (around !== null) say(around)
        node.querySelectorAll(notices).forEach(say)
      }
  }).observe(document, { childList: true, subtree: true, attributeFilter: ["aria-label"] })
}

export interface Kept {
  /** What each polite live region was given, in order, since the page loaded. */
  readonly heard: string[]
  /** How much of it the last look read, and from where the step now under way counts. */
  read: number
  from: number
  /** What the last look's place names, and what the look before this step named. */
  at: { readonly element: Element; readonly top: number } | undefined
  was: Kept["at"]
}

/** Runs in the page, so it names nothing outside itself. */
export function keepWhatIsHeard(): void {
  const kept: Kept = { heard: [], read: 0, from: 0, at: undefined, was: undefined }
  Object.assign(globalThis, { walkKept: kept })
  const last = new WeakMap<Element, string>()
  new MutationObserver(() => {
    for (const region of document.querySelectorAll("[role=status], [aria-live=polite]")) {
      if (!region.checkVisibility({ visibilityProperty: true })) continue
      if (region.closest("[aria-hidden=true]") !== null) continue
      // The walk reads a step's result in its steps: when it is heard depends on how fast its script ends.
      if (region.matches(".block-status, :has(.block-status)")) continue
      const words = (region.textContent ?? "").replace(/\s+/gu, " ").trim()
      if (last.get(region) === words) continue
      last.set(region, words)
      if (words !== "") kept.heard.push(words)
    }
  }).observe(document, { childList: true, subtree: true, characterData: true })
}

export interface First {
  held: boolean
  /** What could be seen while it was to be hidden. */
  readonly early: string[]
}

/** Runs in the page, so it names nothing outside itself. */
export function keepFirstPictures(): void {
  const first: First = { held: false, early: [] }
  Object.assign(globalThis, { walkFirst: first })
  const seen = (selector: string) =>
    document.querySelector(selector)?.checkVisibility({ visibilityProperty: true }) === true
  const found = (what: string) => {
    if (!first.early.includes(what)) first.early.push(what)
  }
  new MutationObserver(() => {
    const opening = document.querySelector(".runbook-column[data-opening]") !== null
    const counting = document.querySelector(".app-header[data-counting]") !== null
    if (opening) first.held = true
    if (opening && seen(".runbook-column[data-opening] > .app-main")) found("the page")
    if ((opening || counting) && seen('[data-testid="runbook-progress-count"]')) found("the count")
  }).observe(document, { childList: true, subtree: true })
}

/** Runs in the page. */
export function stepBegins(): void {
  const kept: Kept = Reflect.get(globalThis, "walkKept")
  kept.from = kept.read
  const was = (kept.was = kept.at)
  // In each frame: what slides back never stands still elsewhere, so no look finds it there.
  const drawn = () => {
    if (was === undefined || kept.was !== was) return
    if (Math.abs(was.element.getBoundingClientRect().top - was.top) > 1) kept.was = undefined
    else requestAnimationFrame(() => setTimeout(drawn))
  }
  drawn()
}

/**
 * In frames: how long the page must stand still to be at rest, and how long a look waits for that. A
 * link's smooth scroll stands still for two at most, and one that the app cuts off goes on within six.
 * A step whose scroll may start later must expect something that changes with it.
 */
export const REST = { still: 10, within: 120 }

/** The notice that a line of the console names. */
export const drawnIn = (line: string): string | undefined => /^walk drew (.*)$/u.exec(line)?.[1]
