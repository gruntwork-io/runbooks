import { isDrawn } from "./find/matches.ts"
import { heightIn, type KeptHeight, keepHeight } from "./keptHeight.ts"
import { movesOn } from "./opening.ts"
import { scrollPaddingTopOf } from "./scrollPadding.ts"
import { scrollParent } from "./scrolling.ts"

const STEP = 'section[data-block-index]:is([data-class="task"], [data-class="form"])'
const ROW = ".block-buttons"
const PRESSED = `:is(${ROW}, .block-approval-actions) button`
const QUESTION = ".block-question"
const LINE = ":scope > .block-result .block-result-line"
const SETTLES_AFTER_MILLIS = 2_000

interface Held {
  readonly step: HTMLElement
  readonly scroller: HTMLElement
  readonly kept: KeptHeight
  readonly question: Element | null
  readonly stop: () => void
}

const rowOf = (step: HTMLElement): HTMLElement | null => step.querySelector<HTMLElement>(ROW)

/** Stop is in the row while a run or its sign-in is under way, and the line is busy while a block checks first. */
const isUnderWay = (step: HTMLElement): boolean =>
  step.querySelector("[data-stop], [data-busy]") !== null

const roomAbove = (scroller: HTMLElement, element: HTMLElement): number =>
  heightIn(scroller, element) - scrollPaddingTopOf(scroller)

const pastEnd = (scroller: HTMLElement, element: HTMLElement): number =>
  element.getBoundingClientRect().bottom - scroller.getBoundingClientRect().bottom

/** A folded step is its header alone, which tells its result. */
function showResult({ step, scroller, kept }: Held, row: HTMLElement | null): void {
  const result = step.dataset["folded"] === "true" ? step : step.querySelector<HTMLElement>(LINE)
  if (result === null) return
  const least = Math.max(0, Math.ceil(pastEnd(scroller, result)))
  const by = Math.min(least, roomAbove(scroller, row ?? result))
  if (by === 0) return
  const from = scroller.scrollTop
  scroller.scrollTop += by
  kept.shift(scroller.scrollTop - from)
}

/** One owner for the page of the height a step's row of buttons keeps from a press in it until its result stands. */
export function followRowPlace(page: Document): () => void {
  let held: Held | undefined
  let look: string | undefined
  let settles: ReturnType<typeof setTimeout> | undefined
  const letGo = () => {
    clearTimeout(settles)
    settles = undefined
    held?.stop()
    held = undefined
  }
  const settle = (step: HTMLElement) => {
    if (!isUnderWay(step)) return void (settles ??= setTimeout(letGo, SETTLES_AFTER_MILLIS))
    clearTimeout(settles)
    settles = undefined
  }
  const changed = () => {
    if (held === undefined) return
    const { step, kept, question } = held
    if (!kept.holds() || kept.scrolledAway() || !isDrawn(step)) return letGo()
    const asked = step.querySelector(QUESTION)
    if (asked !== null && asked !== question) return letGo()
    const row = rowOf(step)
    if (row !== null) kept.follow(row)
    kept.correct()
    const before = look
    look = step.dataset["look"]
    if (look !== before && look !== "running") showResult(held, row)
    if (row === null) return letGo()
    settle(step)
  }
  const pressed = ({ target }: Event) => {
    const step = target instanceof Element ? target.closest(PRESSED)?.closest(STEP) : undefined
    if (!(step instanceof HTMLElement)) return
    letGo()
    const row = rowOf(step)
    const scroller = scrollParent(step)
    if (row === null || scroller === null || !isDrawn(row)) return
    if (roomAbove(scroller, row) < 0 || pastEnd(scroller, row) > 0) return
    const body = scroller.querySelector(".runbook-body")
    const scrolled = () => {
      if (held?.kept.scrolledAway() === true) letGo()
    }
    // Before keepHeight's own observer, which would put a scroll of the same frame back.
    const sizes = new ResizeObserver(scrolled)
    for (const each of [scroller, ...scroller.children]) sizes.observe(each)
    const kept = keepHeight(scroller, row, heightIn(scroller, row), null, body)
    const changes = new MutationObserver(changed)
    changes.observe(step, { childList: true, subtree: true, attributeFilter: ["data-look"] })
    scroller.addEventListener("scroll", scrolled, { passive: true })
    const stop = () => {
      scroller.removeEventListener("scroll", scrolled)
      sizes.disconnect()
      changes.disconnect()
      kept.stop()
    }
    held = { step, scroller, kept, question: step.querySelector(QUESTION), stop }
    look = step.dataset["look"]
    settle(step)
  }
  const keyed = (event: KeyboardEvent) => {
    if (event.key !== "Tab" && movesOn(event)) letGo()
  }
  const focused = ({ target }: Event) => {
    if (target instanceof Node && held?.step.contains(target) === false) letGo()
  }
  const blurred = () => {
    if (page.activeElement?.matches("webview") === true) letGo()
  }
  page.defaultView?.addEventListener("blur", blurred)
  // Not on the window: the second press of a double click is held back there, and ends nothing.
  page.addEventListener("mousedown", letGo, true)
  page.addEventListener("keydown", keyed, true)
  page.addEventListener("click", pressed, true)
  page.addEventListener("focusin", focused, true)
  return () => {
    letGo()
    page.removeEventListener("mousedown", letGo, true)
    page.removeEventListener("keydown", keyed, true)
    page.removeEventListener("click", pressed, true)
    page.removeEventListener("focusin", focused, true)
    page.defaultView?.removeEventListener("blur", blurred)
  }
}
