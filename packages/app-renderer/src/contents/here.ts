import { type RefObject, useEffect, useEffectEvent, useRef, useState } from "react"
import { elementOf } from "../blockLink.tsx"
import { useUserScrolls } from "../files/userScrolls.ts"
import { isDrawn } from "../find/matches.ts"
import { onFound, onJumped } from "../jumps.ts"
import { lastReached, scrollParent } from "../scrolling.ts"
import type { Contents, ContentsRow } from "./rows.ts"

const FRAME = "[data-block-index]"

interface Mark {
  readonly key: string
  readonly element: HTMLElement
}

interface Moves {
  readonly tell: () => void
  readonly on: (moved: () => void) => () => void
}

function makeMoves(): Moves {
  const listeners = new Set<() => void>()
  return {
    tell: () => listeners.forEach((listener) => listener()),
    on: (moved) => {
      listeners.add(moved)
      return () => void listeners.delete(moved)
    },
  }
}

function elementFor(article: HTMLElement, row: ContentsRow): HTMLElement | null {
  const document = article.ownerDocument
  if (row.kind === "chapter")
    return article.querySelector<HTMLElement>(`[data-runbook-page="${row.page}"]`)
  if (row.kind === "section") return document.getElementById(row.section.id)
  const heading = row.heading === undefined ? null : document.getElementById(row.heading)
  return heading !== null && isDrawn(heading) ? heading : elementOf(document, row.index)
}

/** Only the rows of the chapter on screen and those outside the chapters can be on the page. */
function marksOf(article: HTMLElement, rows: ReadonlyArray<ContentsRow>): ReadonlyArray<Mark> {
  let onScreen = true
  return rows.flatMap((row) => {
    if (row.kind === "chapter") onScreen = row.current
    else if (!onScreen && !row.outside) return []
    const element = elementFor(article, row)
    return element === null || !isDrawn(element) ? [] : [{ key: row.key, element }]
  })
}

/**
 * The row the reader is at: that of the place they went to or worked in last, or, once they have
 * scrolled, the last one above a line a third of the way down.
 */
export function hereOf(
  article: HTMLElement,
  rows: ReadonlyArray<ContentsRow>,
  place: Element | undefined,
): string | undefined {
  const marks = marksOf(article, rows)
  const chapter = rows.find((row) => row.kind === "chapter" && row.current)?.key
  if (place?.isConnected === true && isDrawn(place)) {
    if (place.matches(".page-start")) return chapter
    const found = [...marks]
      .reverse()
      .find(
        ({ element }) =>
          element === place ||
          (element.compareDocumentPosition(place) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
      )
    return found?.key ?? chapter
  }
  const scroller = scrollParent(article)
  if (scroller === null) return chapter
  const { scrollTop, scrollHeight, clientHeight } = scroller
  const atEnd = scrollTop > 0 && scrollTop + clientHeight >= scrollHeight - 1
  const line = atEnd
    ? Number.POSITIVE_INFINITY
    : scroller.getBoundingClientRect().top + clientHeight / 3
  return lastReached(marks, line)?.key ?? chapter
}

/** Gives what reads the row the reader is at. The reader's own scrolling forgets the last place. */
export function useHere(
  article: RefObject<HTMLElement | null>,
  rows: ReadonlyArray<ContentsRow> | undefined,
): Pick<Contents, "here" | "onMoved"> {
  const place = useRef<Element>(undefined)
  const lastRead = useRef<string>(undefined)
  const [moves] = useState(makeMoves)
  const [scroller, setScroller] = useState<HTMLElement | null>(null)
  useEffect(() => {
    // A frame later: the runbook is in its scroller by then.
    const frame = requestAnimationFrame(() => {
      const box = article.current
      setScroller(box === null ? null : scrollParent(box))
    })
    return () => cancelAnimationFrame(frame)
  }, [article])
  useUserScrolls(scroller, () => {
    place.current = undefined
    lastRead.current = undefined
    moves.tell()
  })
  const worked = useEffectEvent((event: Event) => {
    const { target } = event
    let frame = target instanceof Element ? target.closest<HTMLElement>(FRAME) : null
    while (frame !== null) {
      const index = Number(frame.dataset["blockIndex"])
      if (rows?.some((row) => row.kind === "step" && row.index === index) === true) {
        place.current = frame
        lastRead.current = undefined
        moves.tell()
        return
      }
      frame = frame.parentElement?.closest<HTMLElement>(FRAME) ?? null
    }
  })
  useEffect(() => {
    const box = article.current
    if (box === null) return
    const listen = (event: Event) => worked(event)
    box.addEventListener("click", listen, true)
    box.addEventListener("input", listen, true)
    const went = (to: Element | undefined) => {
      place.current = to
      lastRead.current = undefined
      moves.tell()
    }
    const sizes = new ResizeObserver(moves.tell)
    sizes.observe(box)
    const unfollow = [onJumped(went), onFound(went)]
    return () => {
      box.removeEventListener("click", listen, true)
      box.removeEventListener("input", listen, true)
      unfollow.forEach((stop) => stop())
      sizes.disconnect()
    }
  }, [article, moves])
  return {
    here: () => {
      const box = article.current
      if (box === null || rows === undefined) return undefined
      if (isDrawn(box)) return (lastRead.current = hereOf(box, rows, place.current))
      const kept = rows.find(({ key }) => key === lastRead.current)?.key
      return kept ?? hereOf(box, rows, place.current)
    },
    onMoved: moves.on,
  }
}
