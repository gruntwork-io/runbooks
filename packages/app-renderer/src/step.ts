import { flushSync } from "react-dom"
import { elementOf, type Target } from "./blockLink.tsx"
import { isDrawn } from "./find/matches.ts"
import { flash } from "./issues.tsx"
import { tellJumped } from "./jumps.ts"
import { lendFocus } from "./lendFocus.ts"
import type { PageMoves } from "./pages.tsx"
import type { Published } from "./palette/commands.ts"
import type { Section, Spot } from "./palette/sections.ts"
import { bringIntoView, placeAtOnce, scrollParent } from "./scrolling.ts"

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

/** A place to land on, with what to fall back on while it isn't on the page. */
export interface Destination extends Partial<Pick<Spot, "page" | "steps">> {
  readonly target: Target
  /** Announced ahead of where the page went. */
  readonly before?: string | undefined
}

function reach(
  { navigation }: Pick<Published, "navigation">,
  { target, before }: Pick<Destination, "target" | "before">,
  tone: "info" | "destructive",
  byShortcut: boolean,
  position: ScrollLogicalPosition,
): boolean {
  flushSync(() => navigation?.showHidden(target, position, false))
  const element = elementOf(globalThis.document, target)
  if (element === null) return false
  openAround(element)
  if (!isDrawn(element)) return false
  land(element, tone, byShortcut, position)
  tellJumped(element, before)
  return true
}

/** The page at its top, with the focus on what stands below the bar. */
function toTop(): void {
  const body = globalThis.document.querySelector<HTMLElement>(".runbook-body")
  if (body === null) return
  const scroller = scrollParent(body)
  if (scroller !== null) placeAtOnce(() => (scroller.scrollTop = 0))
  const start = body.parentElement?.querySelector<HTMLElement>(":scope > .page-start") ?? body
  lendFocus(start)
  tellJumped(start)
}

/** Where a place that isn't on the page leaves the reader: its chapter's start, or the top. */
function toStartOf(moves: PageMoves | undefined, page: number | undefined): void {
  const chapter = page === undefined ? -1 : (moves?.indices.indexOf(page) ?? -1)
  if (chapter === -1) return toTop()
  flushSync(() => moves?.goTo(chapter))
}

/**
 * Brings a place to the reader, from whatever covers or folds it, and gives it the focus. One that
 * isn't drawn gives the nearest step around it, then its chapter's start. Not from a render or an
 * effect: it draws the place's chapter with flushSync.
 */
export function landOn(
  published: Pick<Published, "files" | "navigation">,
  { target, page, steps = [], before }: Destination,
  tone: "info" | "destructive",
  byShortcut = false,
  position: ScrollLogicalPosition = "center",
): void {
  published.files?.revealRunbook()
  if (reach(published, { target, before }, tone, byShortcut, position)) return
  for (const step of [...steps].reverse())
    if (reach(published, { target: step, before }, tone, byShortcut, "center")) return
  toStartOf(published.navigation?.pages, page)
}

export function landOnStep(
  published: Pick<Published, "files" | "navigation">,
  index: number,
  tone: "info" | "destructive",
  byShortcut = false,
  before?: string,
): void {
  const destination = published.navigation?.blockAt?.(index) ?? { target: index }
  landOn(published, { ...destination, before }, tone, byShortcut)
}

export function landOnHeading(
  published: Pick<Published, "files" | "navigation">,
  { id, page, steps }: Section & Partial<Pick<Spot, "steps">>,
  byShortcut = false,
): void {
  const destination = {
    target: id,
    ...(page === undefined ? {} : { page }),
    ...(steps && { steps }),
  }
  landOn(published, destination, "info", byShortcut, "start")
}

export function goToPage({ files, navigation }: Published, page: number): void {
  files?.revealRunbook()
  flushSync(() => navigation?.pages?.goTo(page))
}

export function landOnTop({ files }: Published): void {
  files?.revealRunbook()
  toTop()
}

/** Tells no jump: the place kept for after trust would be forgotten. */
export function landOnTrust({ files }: Pick<Published, "files">, byShortcut = false): void {
  files?.revealRunbook()
  const notice = globalThis.document.querySelector<HTMLElement>(".runbook > .trust")
  if (notice !== null) land(notice, "warning", byShortcut)
}
