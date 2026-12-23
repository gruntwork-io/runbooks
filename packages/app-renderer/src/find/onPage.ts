import { foldedAround } from "../introduction.tsx"
import { tellFound } from "../jumps.ts"
import { dropLanding, placeAtOnce } from "../scrolling.ts"
import type { Finding, Searched } from "./finder.ts"
import {
  findMatches,
  findTextRanges,
  indexAtOrAfter,
  inView,
  type Match,
  paintHighlights,
  scrollRangeIntoView,
} from "./matches.ts"
import { coverRunbook, showChapter, showIntroduction } from "./opening.ts"
import {
  filesCover,
  firstFrom,
  firstInChapter,
  type Place,
  placeNow,
  runbookPage,
  shownChapter,
} from "./whereYouAre.ts"

/** The closed `<details>` that keep a match from being drawn. */
function shutAround(range: Range): HTMLDetailsElement[] {
  const shut: HTMLDetailsElement[] = []
  const node = range.startContainer
  let element = node instanceof Element ? node : node.parentElement
  for (; element; element = element.parentElement) {
    if (!(element instanceof HTMLDetailsElement) || element.open) continue
    const summary = element.querySelector(":scope > summary")
    if (summary?.contains(node) !== true) shut.push(element)
  }
  return shut
}

const sameRange = (one: Range, other: Range): boolean => {
  try {
    return (
      one.compareBoundaryPoints(Range.START_TO_START, other) === 0 &&
      one.compareBoundaryPoints(Range.END_TO_END, other) === 0
    )
  } catch {
    return false
  }
}

/** Where the bar shows the words, or the whole title where it draws a mark in another way. */
function inTitle(bar: Element, query: string): Range {
  const [found] = findTextRanges(bar, query)
  if (found !== undefined) return found
  const whole = bar.ownerDocument.createRange()
  whole.selectNodeContents(bar)
  return whole
}

const pageOf = (chapter: number | null) =>
  document.querySelector<HTMLElement>(`[data-runbook-page="${chapter}"]`)

/** The chapter, or Files, that the count names. */
export const placeOfMatch = ({ files, chapter }: Match): string | undefined => {
  if (files) return "Files"
  if (chapter === null) return undefined
  return pageOf(chapter)?.dataset["runbookName"]
}

/** Where the focus and the page are, to tell whether either has moved since. */
interface Spot {
  readonly scrollTop: number
  readonly focused: Element | null
}

const spotNow = (): Spot => ({
  scrollTop: runbookPage()?.scrollTop ?? 0,
  focused: document.activeElement,
})

export function searchPage() {
  let place: Place | undefined
  let closedOn: (Spot & { readonly range: Range }) | undefined
  let openedFrom: Spot | undefined
  // The chapter and the side of Files that the page was last seen on.
  let seen = { chapter: null as number | null, covered: false }

  const look = () => {
    seen = { chapter: shownChapter(), covered: filesCover() }
  }
  const here = () => (place ??= placeNow())

  const atOnce = (match: Match): boolean => {
    if (match.files) return true
    if (filesCover()) return false
    if (match.chapter !== null && match.chapter !== shownChapter()) return false
    if (foldedAround(match.range.startContainer) !== null) return false
    return shutAround(match.range).length === 0
  }

  const go = (match: Match): boolean => {
    const filesLeave = !match.files && filesCover()
    if (filesLeave) {
      coverRunbook(false)
      // The line to come back to is read now that the runbook is drawn.
      if (place !== undefined && place.line === undefined) {
        const under = placeNow()
        place = { ...place, line: under.line, scrollTop: under.scrollTop }
      }
    }
    const { chapter, title } = match
    if (chapter !== null && (title !== null || chapter !== shownChapter()))
      showChapter(chapter, title !== null)
    if (foldedAround(match.range.startContainer) !== null) showIntroduction()
    for (const details of shutAround(match.range)) details.open = true
    // Collapsed once its text has gone from the page.
    if (title === null)
      placeAtOnce(() => {
        if (!match.range.collapsed) scrollRangeIntoView(match.range)
      })
    if (!match.files)
      tellFound(
        (title === null ? null : pageOf(chapter)) ??
          match.range.startContainer.parentElement ??
          undefined,
      )
    look()
    return filesLeave
  }

  const back = () => {
    if (place === undefined) return
    const { covered, chapter, line, scrollTop } = place
    if (!covered && filesCover()) coverRunbook(false)
    if (chapter !== null && chapter !== shownChapter()) showChapter(chapter, false)
    const page = runbookPage()
    dropLanding()
    if (page !== null && !filesCover()) {
      if (scrollTop > 0 && line?.range.startContainer.isConnected === true)
        page.scrollTop += line.range.getBoundingClientRect().top - line.y
      else page.scrollTop = scrollTop
    }
    if (covered && !filesCover()) coverRunbook(true)
    tellFound(undefined)
    look()
  }

  const searched: Searched<Match> = {
    find: (query) => findMatches(document, query),
    first: (matches) => firstFrom(matches, here()),
    firstOfChapter: firstInChapter,
    left: (matches) => {
      if (
        closedOn === undefined ||
        openedFrom?.focused !== closedOn.focused ||
        openedFrom.scrollTop !== closedOn.scrollTop
      )
        return undefined
      const { range } = closedOn
      const index = matches.findIndex((match) => sameRange(match.range, range))
      return index < 0 ? undefined : index
    },
    again: (matches, old) => {
      const current = indexAtOrAfter(
        matches.map((match) => match.range),
        old.range,
      )
      const next = matches[current]
      return { current, gone: next === undefined || !sameRange(next.range, old.range) }
    },
    atOnce,
    inView: (match) =>
      match.title === null
        ? inView(match.range)
        : !filesCover() && match.chapter === shownChapter(),
    go,
    arriveAt: (match) => {
      place = { ...placeNow(), anchor: match.range, titlePassed: match.title === null }
    },
    back,
    forgetPlace: () => {
      place = undefined
    },
  }

  return {
    ...searched,
    /** Before the row comes, which shifts the page and takes the focus. */
    opening: () => {
      openedFrom = spotNow()
    },
    /** Takes the page as it is, so only what happens after counts as the person going somewhere. */
    look: () => {
      look()
      place = undefined
    },
    /** What changed by hand since the page was last looked at. */
    wentElsewhere: (): { readonly toAnotherChapter: boolean } | undefined => {
      const before = seen
      look()
      const toAnotherChapter = seen.chapter !== before.chapter
      return toAnotherChapter || seen.covered !== before.covered ? { toAnotherChapter } : undefined
    },
    closedOn: (match: Match | undefined) => {
      closedOn = match && { range: match.range, ...spotNow() }
    },
    paint: ({ matches, current }: Finding<Match>, query: string) => {
      const bar = document.querySelector(".page-position-name")
      const shown = shownChapter()
      paintHighlights(
        matches.map((match) =>
          match.title !== null && match.chapter === shown && bar !== null
            ? inTitle(bar, query)
            : match.range,
        ),
        current,
      )
    },
  }
}
