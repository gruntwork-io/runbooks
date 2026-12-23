import { trackTopText } from "../topText.ts"
import { firstMatchInView, isDrawn, type Match } from "./matches.ts"

export const runbookPage = (): HTMLElement | null =>
  document.querySelector<HTMLElement>(".runbook-column > .app-main")

export const shownSection = (): HTMLElement | null =>
  document.querySelector<HTMLElement>("[data-runbook-page]:not([hidden])")

export const shownChapter = (): number | null => {
  const section = shownSection()
  return section === null ? null : Number(section.getAttribute("data-runbook-page"))
}

/** Files covers the runbook: its page is not drawn. */
export const filesCover = (): boolean => {
  const page = runbookPage()
  return page !== null && !isDrawn(page)
}

/** Where the person is, to count matches from and to come back to. */
export interface Place {
  readonly chapter: number | null
  readonly covered: boolean
  /** Matches before it are behind the person. Unknown where the page has no text in view. */
  readonly anchor: Range | undefined
  /** Whether the start of the chapter shown, where its title matches, is behind the person. */
  readonly titlePassed: boolean
  /** The text at the top of the view, and its height in the window. */
  readonly line: { readonly range: Range; readonly y: number } | undefined
  readonly scrollTop: number
}

export function placeNow(): Place {
  const page = runbookPage()
  const covered = filesCover()
  // A range has no box in a page without layout.
  const laidOut = page !== null && !covered && "getBoundingClientRect" in Range.prototype
  const text = laidOut ? trackTopText()(page) : undefined
  const section = shownSection()
  const bar = document.querySelector(".page-bar")?.getBoundingClientRect()
  const top = Math.max(page?.getBoundingClientRect().top ?? 0, bar?.bottom ?? 0)
  return {
    chapter: shownChapter(),
    covered,
    anchor: text,
    titlePassed: !covered && section !== null && section.getBoundingClientRect().top < top - 1,
    line: text && { range: text, y: text.getBoundingClientRect().top },
    scrollTop: page?.scrollTop ?? 0,
  }
}

function isBefore(range: Range, anchor: Range): boolean {
  try {
    return range.compareBoundaryPoints(Range.START_TO_START, anchor) < 0
  } catch {
    return false
  }
}

/** The first match that is not behind the person, else the first of all. */
export function firstFrom(matches: ReadonlyArray<Match>, place: Place): number {
  if (matches.length === 0) return -1
  const anchor = place.anchor
  const ahead = (match: Match): boolean => {
    if (match.files) return anchor === undefined || !place.covered || !isBefore(match.range, anchor)
    if (place.covered) return false
    if (match.chapter !== null && place.chapter !== null && match.chapter < place.chapter)
      return false
    if (match.title !== null && match.chapter === place.chapter) return !place.titlePassed
    return anchor === undefined || !isBefore(match.range, anchor)
  }
  const left = matches.flatMap((match, index) => (ahead(match) ? [index] : []))
  if (left.length === 0) return 0
  if (anchor !== undefined || place.covered) return left[0]!
  return left[firstMatchInView(left.map((index) => matches[index]!.range))]!
}

/** The first match from the start of the chapter shown. */
export function firstInChapter(matches: ReadonlyArray<Match>): number {
  if (matches.length === 0) return -1
  const section = shownSection()
  if (section === null) return 0
  const start = section.ownerDocument.createRange()
  start.setStart(section, 0)
  return Math.max(
    0,
    matches.findIndex((match) => !isBefore(match.range, start)),
  )
}
