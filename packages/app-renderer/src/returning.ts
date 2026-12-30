import { type RefObject, useContext, useEffect, useLayoutEffect, useRef } from "react"
import { type DocumentView, framedBlocksIn, stepsAmong } from "@runbooks/core/protocol"
import { elementOf, frameId } from "./blockLink.tsx"
import { FIELDS, scrollsByKey } from "./files/userScrolls.ts"
import { onFindCommand } from "./find/commands.ts"
import { isDrawn } from "./find/matches.ts"
import { onRunbookShown } from "./find/opening.ts"
import {
  FollowingContext,
  OpeningContext,
  useOpening,
  useReloadHeld,
  useTrust,
} from "./following.ts"
import { ignoreHeldKey } from "./heldKey.ts"
import { onFound, onJumped, onWaiting, tellJumped, tellSaid } from "./jumps.ts"
import { type KeptHeight, keepHeight } from "./keptHeight.ts"
import { lendFocus } from "./lendFocus.ts"
import { movesOn, type Opening } from "./opening.ts"
import type { PageMoves } from "./pages.tsx"
import type { Published } from "./palette/commands.ts"
import type { Sections } from "./palette/sections.ts"
import { WindowCommandsContext } from "./palette/windowCommands.ts"
import { type At, keepPlace, type Place } from "./place.ts"
import { bringIntoView, lastReached, placeAtOnce, scrollParent } from "./scrolling.ts"
import { landOnStep, openAround } from "./step.ts"
import { TRUST_TITLE } from "./trustPrompt.tsx"

const TRUSTED = "Runbook trusted"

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

/** Those that stand in the page: a held reload's does in a low window only. */
const noticesIn = (article: HTMLElement): ReadonlyArray<Element> => [
  ...article.querySelectorAll(":scope > .trust"),
  ...(article.parentElement?.querySelectorAll(":scope > .runbook-column-notice > .reload-held") ??
    []),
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
  const last = lastReached(
    landmarks,
    line,
    (element) => section === null || follows(section, element),
  )
  return last?.at ?? (section === null ? TOP : PAGE_START)
}

interface Jumped {
  readonly element: Element
  arrived: boolean
}

/** Whether it is in view, which also ends its way there. */
function arrives(scroller: HTMLElement, jumped: Jumped): boolean {
  const here = inView(scroller, [jumped.element])
  jumped.arrived ||= here
  return here
}

function standing({ scroller, landmarks }: Shown, jumped: Jumped | undefined): At | undefined {
  const found = landmarks.find((each) => each.element === jumped?.element)
  if (jumped === undefined || found === undefined || !isDrawn(found.element)) return
  return arrives(scroller, jumped) || !jumped.arrived ? found.at : undefined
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

const typing = (): boolean => globalThis.document.activeElement?.closest(FIELDS) != null

const focusIsFree = (): boolean => {
  const active = globalThis.document.activeElement
  return active === null || active === globalThis.document.body || active.matches("main.app-main")
}

interface Remembered {
  readonly place: Place
  readonly time: number
}

const recent = (last: Remembered | undefined): Place | undefined =>
  last !== undefined && performance.now() - last.time < REMEMBERED_MILLIS ? last.place : undefined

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

type Tell = (landed: Element) => void

const tellNobody: Tell = () => {}

function toChapter({ article, scroller, section }: Shown, tell: Tell): Landing | undefined {
  if (section === null) {
    placeAtOnce(() => (scroller.scrollTop = 0))
    return
  }
  placeAtOnce(() => section.scrollIntoView({ block: "start" }))
  if (focusIsFree()) section.focus({ preventScroll: true })
  tell(section)
  const bar = barIn(article)?.height ?? 0
  return { element: section, height: bar + GAP, place: undefined }
}

function returnTo(shown: Shown, place: Place, current: number, tell: Tell): Landing | undefined {
  const { article, scroller, section, landmarks } = shown
  const { page, at } = place
  if (page > current) return toChapter(shown, tell)
  if (at._tag === "Top") {
    placeAtOnce(() => (scroller.scrollTop = 0))
    return
  }
  const found = landmarks.find((landmark) => matches(at, landmark.at, section !== null))
  if (found !== undefined) openAround(found.element)
  if (found === undefined || !isDrawn(found.element)) {
    const chapter = toChapter(shown, tell)
    return chapter && at._tag === "PageStart" ? { ...chapter, place } : chapter
  }
  const { element } = found
  const bar = barIn(article)?.height ?? 0
  placeAtOnce(() => {
    if (!isDrawn(element)) return
    const line = scroller.getBoundingClientRect().top + bar
    scroller.scrollTop += element.getBoundingClientRect().top - line - GAP
  })
  if (focusIsFree()) lendFocus(element)
  tell(element)
  return { element, height: bar + GAP, place }
}

/** Where the runbook was opened on its next step, and holds it there as the page fills. */
function openOnStep(
  box: HTMLElement,
  { step, trusted }: Extract<Opening, { _tag: "Next" }>,
  published: Published | undefined,
  holdAs: (hold: Hold) => void,
): void {
  // The notice above the page names the step, so a screen reader isn't told it twice.
  const named = box
    .closest(".runbook-column")
    ?.querySelector('.runbook-column-notice [data-notice="opened"]')
  const reached = { files: published?.files, navigation: published?.navigation }
  queueMicrotask(() => {
    ignoreHeldKey()
    if (trusted) return landOnStep(reached, step, "info", false, TRUSTED)
    landOnStep(reached, step, "info", false, undefined, { atOnce: true, quiet: named != null })
    const element = elementOf(box.ownerDocument, step)
    const scroller = scrollParent(box)
    if (element === null || scroller === null || !isDrawn(element)) return
    const height = element.getBoundingClientRect().top - scroller.getBoundingClientRect().top
    const chapter = element.closest("[data-runbook-page]")?.getAttribute("data-runbook-page")
    holdAs({
      kept: keepHeight(scroller, element, height),
      chapter: Number(chapter ?? 0),
      place: undefined,
    })
  })
}

function useJumped(article: RefObject<HTMLElement | null>): RefObject<Jumped | undefined> {
  const jumped = useRef<Jumped>(undefined)
  useEffect(() => {
    if (jumped.current?.element.closest("[hidden]")) jumped.current = undefined
    const box = article.current
    const scroller = box === null ? null : scrollParent(box)
    if (scroller === null) return
    const drop = () => {
      jumped.current = undefined
    }
    const pressed = (event: KeyboardEvent) => {
      if (event.key === "Tab" || scrollsByKey(event)) drop()
    }
    const scrolled = () => {
      if (jumped.current !== undefined) arrives(scroller, jumped.current)
    }
    scroller.addEventListener("scroll", scrolled)
    window.addEventListener("keydown", pressed, true)
    scroller.addEventListener("wheel", drop, { capture: true, passive: true })
    scroller.addEventListener("pointerdown", drop, true)
    const unfollow = onJumped((landed) => {
      jumped.current = { element: landed, arrived: false }
      scrolled()
    })
    const unwait = onWaiting(drop)
    const unfind = onFindCommand(drop)
    const unfound = onFound(drop)
    return () => {
      window.removeEventListener("keydown", pressed, true)
      scroller.removeEventListener("wheel", drop, true)
      scroller.removeEventListener("pointerdown", drop, true)
      scroller.removeEventListener("scroll", scrolled)
      unfollow()
      unwait()
      unfind()
      unfound()
    }
  })
  return jumped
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
  const remembered = useRef<Remembered>(undefined)
  const keptAtNotice = useRef<number>(undefined)
  const jumped = useJumped(article)
  const hold = useRef<Hold>(undefined)
  // The step whose link led to the trust notice.
  const stepLeft = useRef<{ readonly at: Landmark["at"]; readonly chapter: number }>(undefined)
  const noticeThere = useRef<boolean>(undefined)
  const toTrust = useRef(false)
  const noticeFocused = useRef(false)
  const arrived = useRef(false)
  // Trusting went nowhere yet, so a screen reader is still to hear of it.
  const unsaid = useRef(false)
  const chapterWaited = useRef<number>(undefined)
  const opening = useContext(OpeningContext)
  useOpening()
  const commands = useContext(WindowCommandsContext)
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

  const keepForNotice = () => {
    noticeSeen.current = true
    if (kept.current !== undefined) return
    const now = shown()
    if (now === undefined) return
    const last = recent(remembered.current)
    kept.current = last ?? { session, page: current, at: measured(now) }
    keptAtNotice.current = current
  }

  const comeBack = (tell: Tell = tellJumped): boolean => {
    const returning = kept.current
    if (returning === undefined) return false
    if (moved && keptAtNotice.current === undefined) {
      kept.current = undefined
      return false
    }
    const box = article.current
    if (trust === undefined || box === null) return false
    if (noticesIn(box).length > 0) {
      noticed.current = true
      return false
    }
    if (scrollParent(box)?.clientHeight === 0) return false
    const now = shown()
    if (now === undefined) return false
    kept.current = undefined
    keptAtNotice.current = undefined
    if (!noticeSeen.current || (noticed.current && typing())) {
      remembered.current = undefined
      return false
    }
    const landing = returnTo(now, returning, current, tell)
    if (landing === undefined) return false
    letGo()
    hold.current = {
      kept: keepHeight(now.scroller, landing.element, landing.height),
      chapter: current,
      place: landing.place,
    }
    return true
  }

  // A step left for the notice comes before the place a reload left.
  const goToStepLeft = (): boolean => {
    const step = stepLeft.current
    stepLeft.current = undefined
    const now = step && noticeSeen.current && !typing() ? shown() : undefined
    if (step === undefined || now === undefined) return false
    const found = now.landmarks.find((each) => matches(step.at, each.at, now.section !== null))
    if (found === undefined) return false
    kept.current = undefined
    remembered.current = undefined
    const index = Number(found.element.getAttribute("data-block-index"))
    const published = commands?.published.get()
    // Not from an effect itself: landing draws with flushSync.
    queueMicrotask(() =>
      landOnStep(
        { files: published?.files, navigation: published?.navigation },
        index,
        "info",
        false,
        TRUSTED,
      ),
    )
    return true
  }

  const showAsked = (box: HTMLElement, block: string) =>
    queueMicrotask(() => {
      const element = box.ownerDocument.getElementById(frameId(block))
      if (element !== null) bringIntoView(element, "center", true)
    })

  const arrive = (box: HTMLElement) => {
    const { at } = opening.get()
    if (at._tag === "Next" || (at._tag === "Stays" && at.asked !== undefined)) {
      if (!arrived.current) {
        arrived.current = true
        if (at._tag === "Next")
          openOnStep(box, at, commands?.published.get(), (opened) => {
            letGo()
            hold.current = opened
          })
        else if (at.asked !== undefined) showAsked(box, at.asked)
      }
      if (at._tag === "Next") unsaid.current = false
    }
    if (unsaid.current && at._tag === "Stays") {
      unsaid.current = false
      tellSaid(TRUSTED)
    }
  }

  const trustGiven = (box: HTMLElement) => {
    if (goToStepLeft()) return opening.trusted(false)
    const went = comeBack((landed) => tellJumped(landed, TRUSTED))
    unsaid.current = !went
    opening.trusted(!went && noticeSeen.current && !typing())
    if (noticeFocused.current && focusIsFree())
      box.querySelector<HTMLElement>(":scope > .trust-after")?.focus({ preventScroll: true })
  }

  useLayoutEffect(() => {
    const box = article.current
    if (box === null || trust === undefined) {
      comeBack()
      return
    }
    if (chapterWaited.current !== undefined && chapterWaited.current !== current) opening.forget()
    chapterWaited.current = current
    const notice = box.querySelector(":scope > .trust") !== null
    if (notice && noticeThere.current === false) {
      tellSaid(TRUST_TITLE)
      keepForNotice()
    }
    noticeThere.current = notice
    if (notice) toTrust.current = true
    if (notice || !toTrust.current || !trust.trusted) comeBack()
    else {
      toTrust.current = false
      trustGiven(box)
    }
    arrive(box)
  })

  // A store's listener runs before React takes the notice, and the focus in it, from the page.
  useEffect(
    () =>
      live.subscribe(() => {
        if (live.get().trust?.trusted !== true) return
        const notice = article.current?.querySelector(":scope > .trust")
        if (notice) noticeFocused.current = notice.contains(globalThis.document.activeElement)
      }),
    [live],
  )

  useEffect(() => {
    const box = article.current
    const scroller = box === null ? null : scrollParent(box)
    if (box === null || scroller === null) return
    if (hold.current !== undefined && hold.current.chapter !== current) letGo()
    if (stepLeft.current !== undefined && stepLeft.current.chapter !== current)
      stepLeft.current = undefined
    if (keptAtNotice.current !== undefined && keptAtNotice.current !== current) {
      kept.current = undefined
      keptAtNotice.current = undefined
    }
    const forget = () => {
      letGo()
      kept.current = undefined
      remembered.current = undefined
      stepLeft.current = undefined
      opening.forget()
    }
    const leftForNotice = (from: Element) => {
      const frame = from.closest("[data-block-index]")
      const found = shown()?.landmarks.find((each) => each.element === frame)
      stepLeft.current = found && { at: found.at, chapter: current }
    }
    const placeNow = (): Place | undefined => {
      const step = stepLeft.current
      if (step !== undefined && noticeSeen.current)
        return { session, page: step.chapter, at: step.at }
      const holding = hold.current
      if (holding?.place !== undefined && holding.kept.holds()) return holding.place
      const waiting = kept.current
      if (waiting !== undefined && (trust === undefined || noticeSeen.current)) return waiting
      const now = shown()
      if (now === undefined) return
      const covered = scroller.clientHeight === 0
      const last = rested.current?.page === current ? rested.current.at : undefined
      const at =
        standing(now, jumped.current) ??
        (covered ? (last ?? (now.section === null ? TOP : PAGE_START)) : measured(now))
      return { session, page: current, at }
    }
    const leaving = () => {
      const left = recent(remembered.current) ?? placeNow()
      if (left !== undefined) keepPlace({ ...left, introduction: unfolded || undefined })
    }
    // A store's listener runs before React draws what changed, so this measures the old page.
    const redrawing = () => {
      const next = live.get()
      if (trust === undefined || (next.document === document && next.reloadHeld === held)) return
      if (recent(remembered.current) !== undefined) return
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
    const unshown = onRunbookShown(() => void comeBack(tellNobody))
    const unfound = onFound(letGo)
    const resized =
      kept.current === undefined ? undefined : new ResizeObserver(() => void comeBack())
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
    const unwait = onWaiting(leftForNotice)
    return () => {
      unwait()
      window.removeEventListener("pagehide", leaving)
      window.removeEventListener("keydown", pressed, true)
      window.removeEventListener("wheel", letGo, true)
      window.removeEventListener("pointerdown", letGo, true)
      if (!box.isConnected) letGo()
      unfind()
      unshown()
      unfound()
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
