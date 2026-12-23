import {
  type ReactNode,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from "react"
import { FindBar } from "./find/findBar.tsx"
import { onRunbookShown } from "./find/opening.ts"
import { useOpening } from "./following.ts"
import { shiftHold } from "./keptHeight.ts"
import { mediaStore } from "./mediaQuery.ts"
import { resumeLanding } from "./scrolling.ts"
import type { makeStore } from "./store.ts"

const LOW = mediaStore("(height < 450px)", false)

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
  // The browser may move the scroll as the page's height changes, before this can measure.
  const scrolledTo = useRef(0)
  const noticeBox = <div className="runbook-column-notice">{notice}</div>

  /** Keeps each line where it is on the screen as what stands above it gets taller or lower. */
  const follow = () => {
    const scroller = page.current
    const column = scroller?.parentElement
    if (!scroller || !column || scroller.clientHeight === 0) return
    const inPage = scroller.querySelector(":scope > .runbook-column-notice")
    const now =
      scroller.getBoundingClientRect().top -
      column.getBoundingClientRect().top +
      (inPage?.getBoundingClientRect().height ?? 0)
    const by = now - above.current
    above.current = now
    if (by === 0) return
    // At the very top nothing is shifted: the page's text moves with what comes and goes.
    if (scrolledTo.current !== 0) {
      scroller.scrollTop = scrolledTo.current + by
      scrolledTo.current = scroller.scrollTop
      shiftHold(scroller, by)
    }
    resumeLanding(scroller)
  }

  const followResize = useEffectEvent(follow)
  useLayoutEffect(() => followResize())
  useEffect(() => onRunbookShown(() => followResize()), [])
  useLayoutEffect(() => {
    const sizes = new ResizeObserver(() => followResize())
    const scroller = page.current!
    sizes.observe(scroller)
    const inPage = scroller.querySelector(":scope > .runbook-column-notice")
    if (inPage !== null) sizes.observe(inPage)
    return () => sizes.disconnect()
  }, [low])

  return (
    <div className="runbook-column" data-opening={known || late ? undefined : ""}>
      {low ? null : noticeBox}
      <div className="runbook-column-find">
        <FindBar words={findWords} onRow={follow} />
      </div>
      <main
        ref={page}
        className="app-main"
        onScroll={(event) => {
          const { clientHeight, scrollTop } = event.currentTarget
          if (clientHeight > 0) scrolledTo.current = scrollTop
        }}
      >
        {low ? noticeBox : null}
        {children}
      </main>
    </div>
  )
}
