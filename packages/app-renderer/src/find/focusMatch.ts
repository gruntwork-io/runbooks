import { lendFocus, onceFocusLeaves } from "../lendFocus.ts"
import { BLOCK_SELECTOR, inView, isDrawn, type Match } from "./matches.ts"
import { filesCover, shownChapter, shownSection } from "./whereYouAre.ts"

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

/** Puts the keyboard at the match: on the control that holds it, else the text block around it. */
export function focusMatch(match: Range): boolean {
  const holder = holderOf(match)
  if (holder === null) return false

  let refused: Element | undefined
  let control = holder.closest(CONTROL_SELECTOR)
  while (control !== null) {
    if (control instanceof HTMLElement) {
      control.focus({ preventScroll: true })
      if (control.ownerDocument.activeElement === control) return true
    }
    refused = control
    control = control.parentElement?.closest(CONTROL_SELECTOR) ?? null
  }

  const from = refused === undefined ? holder : refused.parentElement
  let block = from?.closest("pre") ?? from?.closest(BLOCK_SELECTOR)
  while (block instanceof HTMLElement && block !== block.ownerDocument.body) {
    if (lendFocus(block)) {
      tabFromMatch(block, match)
      return true
    }
    block = block.parentElement?.closest(BLOCK_SELECTOR)
  }
  return false
}

const titleOnScreen = (match: Match): boolean => !filesCover() && match.chapter === shownChapter()

/** The start of the chapter, as going to it gives the focus. */
function focusChapter(section: HTMLElement): boolean {
  const first = section.getAttribute("data-runbook-page") === "0"
  const start = first ? document.querySelector<HTMLElement>(".page-start") : null
  return lendFocus(start ?? section)
}

/** Where closing Find puts the keyboard: at the match, else back where it was before Find. */
export function focusOnClosing(
  match: Match | undefined,
  arrived: boolean,
  back: HTMLElement | null,
): boolean {
  if (match?.title != null) {
    if (titleOnScreen(match)) return focusChapter(match.title)
  } else {
    const shown = ifStillShown(match?.range)
    if (shown !== undefined && (arrived || inView(shown)) && focusMatch(shown)) return true
  }
  if (back === null) return false
  if (back.isConnected && inView(back)) return lendFocus(back)
  const section = shownSection()
  if (section !== null) return focusChapter(section)
  const body = document.querySelector<HTMLElement>(".runbook-body")
  return body !== null ? lendFocus(body) : back.isConnected && lendFocus(back)
}
