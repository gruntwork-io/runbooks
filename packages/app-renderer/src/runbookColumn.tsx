import {
  type ReactNode,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from "react"
import { ContentsIcon } from "./contents/contentsIcon.tsx"
import { liesOverThePage } from "./contents/open.ts"
import { scrollsByKey } from "./files/userScrolls.ts"
import { FindBar } from "./find/findBar.tsx"
import { onRunbookShown } from "./find/opening.ts"
import { useOpening } from "./following.ts"
import { shiftHold } from "./keptHeight.ts"
import { lendFocus } from "./lendFocus.ts"
import { mediaStore } from "./mediaQuery.ts"
import { OVER_THE_PAGE } from "./nextStep.tsx"
import { resumeLanding } from "./scrolling.ts"
import type { makeStore } from "./store.ts"

const LOW = mediaStore("(height < 450px)", false)

/** Lends the page the focus for a key that scrolls, only until a press or a focus elsewhere. */
function lendForKeyScroll(page: HTMLElement): () => void {
  let touched = false
  const touch = () => {
    touched = true
  }
  const focused = ({ target }: Event) => {
    if (target !== page) touch()
  }
  const onKeyDown = (event: KeyboardEvent) => {
    const shortcut = event.ctrlKey || event.metaKey || event.altKey
    if (touched || shortcut || event.defaultPrevented) return
    if (event.target !== page.ownerDocument.body || !scrollsByKey(event)) return
    if (page.ownerDocument.querySelector(OVER_THE_PAGE) === null && !liesOverThePage())
      lendFocus(page)
  }
  window.addEventListener("pointerdown", touch, true)
  window.addEventListener("focusin", focused, true)
  window.addEventListener("keydown", onKeyDown)
  return () => {
    window.removeEventListener("pointerdown", touch, true)
    window.removeEventListener("focusin", focused, true)
    window.removeEventListener("keydown", onKeyDown)
  }
}

/**
 * The runbook's page, with what stays above it: one notice, then Find's row. In a low window the
 * notice is in the page instead. The notice is drawn again as it goes from one place to the other.
 */
export function RunbookColumn({
  notice,
  findWords,
  children,
}: {
  readonly notice?: ReactNode
  readonly findWords: ReturnType<typeof makeStore<string>>
  readonly children: ReactNode
}) {
  const low = useSyncExternalStore(LOW.subscribe, LOW.get, LOW.get)
  const { known, late } = useOpening()
  const page = useRef<HTMLElement>(null)
  const above = useRef(0)
  /** The page's scroll as last seen, and the height from there to the page's end. */
  const seen = useRef({ top: 0, below: 0 })
  const noticeBox = <div className="runbook-column-notice">{notice}</div>

  const look = ({ scrollTop, scrollHeight, clientHeight }: HTMLElement) => {
    if (clientHeight > 0) seen.current = { top: scrollTop, below: scrollHeight - scrollTop }
  }

  /**
   * Keeps each line where it is on the screen as what stands above the page gets taller or lower.
   * The browser does so for what changes in the page, but cuts the scroll off at the page's end.
   */
  const follow = () => {
    const scroller = page.current
    const column = scroller?.parentElement
    if (!scroller || !column || scroller.clientHeight === 0) return
    const now = scroller.getBoundingClientRect().top - column.getBoundingClientRect().top
    const by = now - above.current
    above.current = now
    if (by === 0) return
    // At the very top nothing is shifted: the page's text moves with what comes and goes.
    if (seen.current.top !== 0) {
      const { scrollTop, scrollHeight, clientHeight } = scroller
      const atEnd = scrollTop + clientHeight >= scrollHeight - 1
      const from = atEnd ? Math.max(scrollTop, scrollHeight - seen.current.below) : scrollTop
      scroller.scrollTop = from + by
      look(scroller)
      shiftHold(scroller, by)
    }
    resumeLanding(scroller)
  }

  const followResize = useEffectEvent(follow)
  const lookAgain = useEffectEvent(look)
  useLayoutEffect(() => followResize())
  useEffect(() => onRunbookShown(() => followResize()), [])
  useEffect(() => lendForKeyScroll(page.current!), [])
  useLayoutEffect(() => {
    const main = page.current!
    // What is in the page can get taller with no scroll.
    const sizes = new ResizeObserver(() => {
      followResize()
      lookAgain(main)
    })
    for (const each of [main, ...main.children]) sizes.observe(each)
    return () => sizes.disconnect()
  }, [])

  return (
    <div className="runbook-column" data-opening={known || late ? undefined : ""}>
      <ContentsIcon />
      {low ? null : noticeBox}
      <div className="runbook-column-find">
        <FindBar words={findWords} onRow={follow} />
      </div>
      <main ref={page} className="app-main" onScroll={({ currentTarget }) => look(currentTarget)}>
        {low ? noticeBox : null}
        {children}
      </main>
    </div>
  )
}
