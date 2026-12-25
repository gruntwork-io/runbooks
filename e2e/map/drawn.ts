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

/**
 * In frames: how long the page must stand still to be at rest, and how long a look waits for that. A
 * link's smooth scroll stands still for two at most, and one that the app cuts off goes on within six.
 * A step whose scroll may start later must expect something that changes with it.
 */
export const REST = { still: 10, within: 120 }

/** The notice that a line of the console names. */
export const drawnIn = (line: string): string | undefined => /^walk drew (.*)$/u.exec(line)?.[1]
