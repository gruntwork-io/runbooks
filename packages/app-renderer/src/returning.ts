import { type RefObject, useContext, useEffect, useLayoutEffect, useRef } from "react"
import { type DocumentView, framedBlocksIn, stepsAmong } from "@runbooks/core/protocol"
import { frameId } from "./blockLink.tsx"
import { FIELDS, SCROLL_KEYS } from "./files/userScrolls.ts"
import { onFindCommand } from "./find/commands.ts"
import { isDrawn } from "./find/matches.ts"
import { FollowingContext, useReloadHeld, useTrust } from "./following.ts"
import { MODIFIERS } from "./heldKey.ts"
import { onJumped, tellJumped } from "./jumps.ts"
import { type KeptHeight, keepHeight } from "./keptHeight.ts"
import { lendFocus } from "./lendFocus.ts"
import type { PageMoves } from "./pages.tsx"
import type { Sections } from "./palette/sections.ts"
import { type At, keepPlace, type Place } from "./place.ts"
import { scrollParent } from "./scrolling.ts"

const GAP = 8
// More than GAP, so a page measured again where it was returned to finds the same landmark.
const SLACK = 16
// Long enough for the load that follows a reload of the runbook to reach the page.
const REMEMBERED_MILLIS = 2_000

const TOP: At = { _tag: "Top" }
const PAGE_START: At = { _tag: "PageStart" }

interface Landmark {
  readonly element: HTMLElement
  readonly at: Extract<At, { readonly _tag: "Step" | "Heading" }>
}

interface Shown {
  readonly article: HTMLElement
  readonly scroller: HTMLElement
  readonly section: HTMLElement | null
  readonly landmarks: ReadonlyArray<Landmark>
}

const follows = (first: Element, second: Element): boolean =>
  (first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0

function landmarksOf(
  article: HTMLElement,
  document: Pick<DocumentView, "tree" | "blocks">,
  sections: Sections,
  moves: PageMoves | undefined,
  section: HTMLElement | null,
): ReadonlyArray<Landmark> {
  const wanted = new Map<string, (element: Element) => Landmark["at"]>()
  for (const { id } of stepsAmong(framedBlocksIn(document.tree, document.blocks))) {
    if (id === undefined) continue
    wanted.set(frameId(id), (element) => {
      const outside = section !== null && element.closest("[data-runbook-page]") === null
      return { _tag: "Step", id, outside }
    })
  }
  const turns = new Map<string, number>()
  for (const { id, text, page } of sections.list) {
    if (moves !== undefined && page !== undefined && page !== moves.shown) continue
    const outside = moves !== undefined && page === undefined
    const key = JSON.stringify([outside, text])
    const turn = turns.get(key) ?? 0
    turns.set(key, turn + 1)
    wanted.set(id, () => ({ _tag: "Heading", text, turn, outside }))
  }
  const found: Landmark[] = []
  for (const element of article.querySelectorAll<HTMLElement>("[id]")) {
    const at = wanted.get(element.id)
    if (at === undefined) continue
    wanted.delete(element.id)
    found.push({ element, at: at(element) })
  }
  return found
}

const barIn = (article: HTMLElement): DOMRect | undefined =>
  article.querySelector(":scope > .page-bar")?.getBoundingClientRect()

const noticesIn = (article: HTMLElement): ReadonlyArray<Element> => [
  ...article.querySelectorAll(":scope > .trust, :scope > .reload-held"),
]

function inView(scroller: HTMLElement, notices: ReadonlyArray<Element>): boolean {
  const view = scroller.getBoundingClientRect()
  return notices.some((notice) => {
    const { top, bottom } = notice.getBoundingClientRect()
    return bottom > view.top && top < view.bottom
  })
}

function measured({ article, scroller, section, landmarks }: Shown): At {
  if (scroller.scrollTop === 0) return TOP
  const top = scroller.getBoundingClientRect().top
  let line = Number.POSITIVE_INFINITY
  if (scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 1) {
    const bar = Math.max(top, barIn(article)?.bottom ?? top)
    line = bar + SLACK
    if (section !== null) {
      const start = section.getBoundingClientRect().top
      if (start > line) return TOP
      if (start >= bar - 1) return PAGE_START
    }
  }
  let last: { readonly top: number; readonly at: At } | undefined
  for (const { element, at } of landmarks) {
    if (!isDrawn(element) || (section !== null && !follows(section, element))) continue
    const reached = element.getBoundingClientRect().top
    if (reached <= line && (last === undefined || reached >= last.top)) last = { top: reached, at }
  }
  return last?.at ?? (section === null ? TOP : PAGE_START)
}

function matches(one: At, other: Landmark["at"], paged: boolean): boolean {
  if (one._tag === "Step")
    return other._tag === "Step" && other.id === one.id && (!paged || other.outside === one.outside)
  return (
    one._tag === "Heading" &&
    other._tag === "Heading" &&
    other.text === one.text &&
    other.turn === one.turn &&
    (!paged || other.outside === one.outside)
  )
}

// Not what asked for the page to load again: a shortcut's keys, or a key held from a menu.
function movesOn({ key, repeat, metaKey, ctrlKey }: KeyboardEvent): boolean {
  if (MODIFIERS.has(key)) return false
  if (repeat) return SCROLL_KEYS.has(key)
  return !((metaKey || ctrlKey) && key.toLowerCase() === "r")
}

const typing = (): boolean => globalThis.document.activeElement?.closest(FIELDS) != null

const focusIsFree = (): boolean => {
  const active = globalThis.document.activeElement
  return active === null || active === globalThis.document.body
}

interface Landing {
  readonly element: HTMLElement
  readonly height: number
  readonly place: Place | undefined
}

interface Hold {
  readonly kept: KeptHeight
  readonly chapter: number
  readonly place: Place | undefined
}

function toChapter({ article, scroller, section }: Shown): Landing | undefined {
  if (section === null) {
    scroller.scrollTop = 0
    return
  }
  section.scrollIntoView({ block: "start" })
  if (focusIsFree()) section.focus({ preventScroll: true })
  tellJumped(section)
  const bar = barIn(article)?.height ?? 0
  return { element: section, height: bar + GAP, place: undefined }
}

function returnTo(shown: Shown, place: Place, current: number): Landing | undefined {
  const { article, scroller, section, landmarks } = shown
  const { page, at } = place
  if (page > current) return toChapter(shown)
  if (at._tag === "Top") {
    scroller.scrollTop = 0
    return
  }
  const found = landmarks.find(
    (landmark) => matches(at, landmark.at, section !== null) && isDrawn(landmark.element),
  )
  if (found === undefined) {
    const chapter = toChapter(shown)
    return chapter && at._tag === "PageStart" ? { ...chapter, place } : chapter
  }
  const { element } = found
  const bar = barIn(article)?.height ?? 0
  const line = scroller.getBoundingClientRect().top + bar
  scroller.scrollTop += element.getBoundingClientRect().top - line - GAP
  if (focusIsFree()) lendFocus(element)
  tellJumped(element)
  return { element, height: bar + GAP, place }
}

export function useReturning({
  session,
  document,
  sections,
  moves,
  moved,
  unfolded,
  place,
}: {
  readonly session: string
  readonly document: Pick<DocumentView, "tree" | "blocks">
  readonly sections: Sections
  readonly moves: PageMoves | undefined
  readonly moved: boolean
  readonly unfolded: boolean
  readonly place: Place | undefined
}): RefObject<HTMLElement | null> {
  const article = useRef<HTMLElement>(null)
  const kept = useRef(place)
  const noticed = useRef(false)
  const noticeSeen = useRef(true)
  const rested = useRef<Pick<Place, "page" | "at">>(undefined)
  const remembered = useRef<{ readonly place: Place; readonly time: number }>(undefined)
  const hold = useRef<Hold>(undefined)
  const { live } = useContext(FollowingContext)
  const trust = useTrust()
  const held = useReloadHeld()
  const current = moves?.current ?? 0

  const shown = (): Shown | undefined => {
    const box = article.current
    const scroller = box === null ? null : scrollParent(box)
    if (box === null || scroller === null) return undefined
    const section = box.querySelector<HTMLElement>(".runbook-page:not([hidden])")
    const landmarks = landmarksOf(box, document, sections, moves, section)
    return { article: box, scroller, section, landmarks }
  }

  const letGo = () => {
    hold.current?.kept.stop()
    hold.current = undefined
  }

  const comeBack = () => {
    const returning = kept.current
    if (returning === undefined) return
    if (moved) {
      kept.current = undefined
      return
    }
    const box = article.current
    if (trust === undefined || box === null) return
    if (noticesIn(box).length > 0) {
      noticed.current = true
      return
    }
    if (scrollParent(box)?.clientHeight === 0) return
    const now = shown()
    if (now === undefined) return
    kept.current = undefined
    if (!noticeSeen.current || (noticed.current && typing())) {
      remembered.current = undefined
      return
    }
    const landing = returnTo(now, returning, current)
    if (landing === undefined) return
    hold.current = {
      kept: keepHeight(now.scroller, landing.element, landing.height),
      chapter: current,
      place: landing.place,
    }
  }

  useLayoutEffect(comeBack)

  useEffect(() => {
    const box = article.current
    const scroller = box === null ? null : scrollParent(box)
    if (box === null || scroller === null) return
    if (hold.current !== undefined && hold.current.chapter !== current) letGo()
    const forget = () => {
      letGo()
      kept.current = undefined
      remembered.current = undefined
    }
    const placeNow = (): Place | undefined => {
      const holding = hold.current
      if (holding?.place !== undefined && holding.kept.holds()) return holding.place
      const waiting = kept.current
      if (waiting !== undefined && (trust === undefined || noticeSeen.current)) return waiting
      const now = shown()
      if (now === undefined) return
      const covered = scroller.clientHeight === 0
      const last = rested.current?.page === current ? rested.current.at : undefined
      const at = covered ? (last ?? (now.section === null ? TOP : PAGE_START)) : measured(now)
      return { session, page: current, at }
    }
    const fresh = (): Place | undefined => {
      const last = remembered.current
      return last !== undefined && performance.now() - last.time < REMEMBERED_MILLIS
        ? last.place
        : undefined
    }
    const leaving = () => {
      const left = fresh() ?? placeNow()
      if (left !== undefined) keepPlace({ ...left, introduction: unfolded || undefined })
    }
    // A store's listener runs before React draws what changed, so this measures the old page.
    const redrawing = () => {
      const next = live.get()
      if (trust === undefined || (next.document === document && next.reloadHeld === held)) return
      if (fresh() !== undefined) return
      const before = placeNow()
      if (before !== undefined) remembered.current = { place: before, time: performance.now() }
    }
    const unsubscribe = live.subscribe(redrawing)
    const moveOn = () => {
      remembered.current = undefined
    }
    const pressed = (event: KeyboardEvent) => {
      if (!movesOn(event)) return
      letGo()
      moveOn()
    }
    const unfind = onFindCommand(letGo)
    const resized = kept.current === undefined ? undefined : new ResizeObserver(comeBack)
    resized?.observe(scroller)
    const scrolled = () => {
      if (scroller.clientHeight === 0) return
      const notices = noticesIn(box)
      if (notices.length > 0) noticeSeen.current = inView(scroller, notices)
    }
    const settled = () => {
      const now = shown()
      if (now !== undefined && scroller.clientHeight > 0)
        rested.current = { page: current, at: measured(now) }
    }
    const clicked = (event: Event) => {
      if (event.target instanceof Element && event.target.closest("a[href^='#']") !== null) forget()
    }
    window.addEventListener("pagehide", leaving)
    window.addEventListener("keydown", pressed, true)
    window.addEventListener("wheel", letGo, { capture: true, passive: true })
    window.addEventListener("pointerdown", letGo, true)
    scroller.addEventListener("wheel", moveOn, { capture: true, passive: true })
    scroller.addEventListener("pointerdown", moveOn, true)
    scroller.addEventListener("scroll", scrolled)
    scroller.addEventListener("scrollend", settled)
    box.addEventListener("click", clicked)
    const unfollow = onJumped(forget)
    return () => {
      window.removeEventListener("pagehide", leaving)
      window.removeEventListener("keydown", pressed, true)
      window.removeEventListener("wheel", letGo, true)
      window.removeEventListener("pointerdown", letGo, true)
      if (!box.isConnected) letGo()
      unfind()
      scroller.removeEventListener("wheel", moveOn, true)
      scroller.removeEventListener("pointerdown", moveOn, true)
      resized?.disconnect()
      scroller.removeEventListener("scroll", scrolled)
      scroller.removeEventListener("scrollend", settled)
      box.removeEventListener("click", clicked)
      unsubscribe()
      unfollow()
    }
  })

  return article
}
