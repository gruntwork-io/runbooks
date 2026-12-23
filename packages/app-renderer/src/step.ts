import { flushSync } from "react-dom"
import { elementOf } from "./blockLink.tsx"
import { isDrawn } from "./find/matches.ts"
import { flash } from "./issues.tsx"
import { tellJumped } from "./jumps.ts"
import { lendFocus } from "./lendFocus.ts"
import type { PageMoves } from "./pages.tsx"
import type { Published } from "./palette/commands.ts"
import type { Section } from "./palette/sections.ts"
import { bringIntoView, scrollParent } from "./scrolling.ts"

function land(
  element: HTMLElement,
  tone: Parameters<typeof flash>[1],
  byShortcut: boolean,
  position: ScrollLogicalPosition = "center",
): void {
  bringIntoView(element, position)
  lendFocus(element, byShortcut)
  flash(element, tone)
}

export function openAround(element: Element): void {
  for (let at = element.parentElement; at !== null; at = at.parentElement)
    if (at.tagName === "DETAILS") at.setAttribute("open", "")
}

/**
 * Brings a step to the reader, from whatever covers or folds it, and gives it the focus. Not from a
 * render or an effect: it draws the step's chapter with flushSync.
 */
export function landOnStep(
  { files, navigation }: Pick<Published, "files" | "navigation">,
  index: number,
  tone: "info" | "destructive",
  byShortcut = false,
  before?: string,
): void {
  files?.revealRunbook()
  flushSync(() => navigation?.showHidden(index, "center", false))
  const step = elementOf(globalThis.document, index)
  if (step === null) return
  openAround(step)
  land(step, tone, byShortcut)
  tellJumped(step, before)
}

/** Where a heading that isn't on the page leaves the reader: its chapter's start, or the top. */
function toStartOf(moves: PageMoves | undefined, page: number | undefined): void {
  const chapter = page === undefined ? -1 : (moves?.indices.indexOf(page) ?? -1)
  if (chapter !== -1) {
    flushSync(() => moves?.goTo(chapter))
    return
  }
  const body = globalThis.document.querySelector<HTMLElement>(".runbook-body")
  if (body === null) return
  const scroller = scrollParent(body)
  if (scroller !== null) scroller.scrollTop = 0
  const start = body.parentElement?.querySelector<HTMLElement>(":scope > .page-start") ?? body
  lendFocus(start)
  tellJumped(start)
}

/** As `landOnStep`, for a heading. One that isn't drawn gives its chapter's start. */
export function landOnHeading(
  { files, navigation }: Pick<Published, "files" | "navigation">,
  { id, page }: Section,
  byShortcut = false,
): void {
  files?.revealRunbook()
  flushSync(() => navigation?.showHidden(id, "start", false))
  const heading = globalThis.document.getElementById(id)
  if (heading !== null) {
    openAround(heading)
    if (isDrawn(heading)) {
      land(heading, "info", byShortcut, "start")
      tellJumped(heading)
      return
    }
  }
  toStartOf(navigation?.pages, page)
}

/** Tells no jump: the place kept for after trust would be forgotten. */
export function landOnTrust({ files }: Pick<Published, "files">, byShortcut = false): void {
  files?.revealRunbook()
  const notice = globalThis.document.querySelector<HTMLElement>(".runbook > .trust")
  if (notice !== null) land(notice, "warning", byShortcut)
}
