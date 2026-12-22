import { lendFocus, onceFocusLeaves } from "../lendFocus.ts"
import { BLOCK_SELECTOR, isDrawn } from "./matches.ts"

const CONTROL_SELECTOR = [
  "a[href]",
  "button",
  "summary",
  "input",
  "select",
  "textarea",
  '[role="button"]',
  '[role="link"]',
  '[role="tab"]',
  '[role="treeitem"]',
  '[role="menuitem"]',
  '[role="option"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="combobox"]',
].join(",")

// The common ancestor, so a match that runs past a link's end isn't held by the link.
function holderOf(match: Range): Element | null {
  const node = match.commonAncestorContainer
  return node instanceof Element ? node : node.parentElement
}

/** The match, unless its text is gone from the page. */
export function ifStillShown(match: Range | undefined): Range | undefined {
  if (match === undefined || match.collapsed) return undefined
  const holder = holderOf(match)
  return holder?.isConnected && isDrawn(holder) ? match : undefined
}

// The browser would tab from the block's start, not from the match inside it.
function tabFromMatch(block: HTMLElement, match: Range): void {
  const onTab = (event: KeyboardEvent) => {
    if (event.key !== "Tab" || event.target !== block || event.defaultPrevented) return
    if (event.ctrlKey || event.altKey || event.metaKey) return
    const before = [...block.querySelectorAll<HTMLElement>("*")]
      .filter((element) => element.tabIndex >= 0 && match.comparePoint(element, 0) < 0)
      .reverse()
    for (const element of before) {
      // Shift+Tab ends here, so it scrolls into view. Tab only passes through on its way on.
      element.focus({ preventScroll: !event.shiftKey })
      if (element.ownerDocument.activeElement !== element) continue
      if (event.shiftKey) event.preventDefault()
      return
    }
  }
  block.addEventListener("keydown", onTab)
  onceFocusLeaves(block, () => block.removeEventListener("keydown", onTab))
}

// Chromium draws no ring for a focus that follows a mouse click, and the ring shows where the match was.
const SHOW_RING: FocusOptions = { focusVisible: true }

/** Puts the keyboard at the match: on the control that holds it, else the text block around it. */
export function focusMatch(match: Range): boolean {
  const holder = holderOf(match)
  if (holder === null) return false

  let refused: Element | undefined
  let control = holder.closest(CONTROL_SELECTOR)
  while (control !== null) {
    if (control instanceof HTMLElement) {
      control.focus({ ...SHOW_RING, preventScroll: true })
      if (control.ownerDocument.activeElement === control) return true
    }
    refused = control
    control = control.parentElement?.closest(CONTROL_SELECTOR) ?? null
  }

  const from = refused === undefined ? holder : refused.parentElement
  let block = from?.closest("pre") ?? from?.closest(BLOCK_SELECTOR)
  while (block instanceof HTMLElement && block !== block.ownerDocument.body) {
    if (lendFocus(block, SHOW_RING)) {
      tabFromMatch(block, match)
      return true
    }
    block = block.parentElement?.closest(BLOCK_SELECTOR)
  }
  return false
}
