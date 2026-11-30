/**
 * A log body, as today's log view's LogScroll draws one
 * (web/src/components/mdx/_shared/components/ViewLogs.tsx): a run's lines
 * on a dark box, each a text node of its own, which find in page reads.
 * It scrolls itself and keeps to its end as lines arrive while it is
 * there. Jump to top and Jump to bottom show when they would move it, as
 * Home and End do; while a run goes, the second counts the lines that
 * arrived since the person scrolled up.
 */
import { ArrowDown, ArrowDownToLine, ArrowUpToLine } from "lucide-react"
import {
  type ReactNode,
  type RefObject,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useState,
} from "react"
import type { LogPage } from "@runbooks/core/protocol"
import { cn } from "@runbooks/ui/cn"

/** Leaves the view's own words out of find in page, as today's FIND_IGNORE does. */
export const FIND_IGNORE = { "data-find-ignore": "" }

/** A view within this many pixels of its end counts as at its end, and follows new lines. */
const END_SLACK = 32

export const atEnd = (el: HTMLElement) =>
  el.scrollHeight - el.scrollTop - el.clientHeight < END_SLACK

/** A run's log in a body: inline under the block. */
export function LogBody({
  bodyRef,
  followingRef,
  page,
  running,
}: {
  readonly bodyRef: RefObject<HTMLPreElement | null>
  /** Whether new lines scroll the body to its end: until the person scrolls up. */
  readonly followingRef: RefObject<boolean>
  readonly page: LogPage
  /** Whether the run goes on, which counts new lines and keeps jumps instant. */
  readonly running: boolean
}) {
  const [showTop, setShowTop] = useState(false)
  const [showBottom, setShowBottom] = useState(false)
  /** Where the run's log ended when the person scrolled up from its end. */
  const [pausedAt, setPausedAt] = useState<{ readonly run: string; readonly total: number } | null>(
    null,
  )
  // A new run starts its log over.
  if (pausedAt !== null && pausedAt.run !== page.run)
    setPausedAt({ run: page.run, total: page.total })

  useLayoutEffect(() => {
    const el = bodyRef.current
    if (el !== null && followingRef.current) el.scrollTop = el.scrollHeight
  }, [bodyRef, followingRef, page])

  /** Shows the jump buttons that would move the view, and counts new lines from when it left the end. */
  const updateControls = (el: HTMLElement) => {
    const end = atEnd(el)
    setShowTop(el.scrollTop > el.clientHeight)
    setShowBottom(!end)
    if (end) setPausedAt(null)
    else if (pausedAt === null) setPausedAt({ run: page.run, total: page.total })
  }

  // A change in size without a scroll, such as a resized window: a
  // following view keeps to its end, and the jump buttons keep up.
  const onResize = useEffectEvent(() => {
    const el = bodyRef.current
    if (el === null) return
    if (followingRef.current) el.scrollTop = el.scrollHeight
    else followingRef.current = atEnd(el)
    updateControls(el)
  })
  useEffect(() => {
    const el = bodyRef.current
    if (el === null) return
    const observer = new ResizeObserver(() => onResize())
    observer.observe(el)
    return () => observer.disconnect()
  }, [bodyRef])

  const jump = (to: "top" | "bottom") => {
    const el = bodyRef.current
    if (el === null) return
    const top = to === "top" ? 0 : el.scrollHeight - el.clientHeight
    // Smooth over a few screens; further would take seconds. Never while a
    // run goes: a new line would scroll a view near its end back to it, or
    // move the end on.
    const smooth =
      Math.abs(top - el.scrollTop) <= el.clientHeight * 4 &&
      !running &&
      !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    followingRef.current = to === "bottom"
    if (smooth && typeof el.scrollTo === "function") el.scrollTo({ top, behavior: "smooth" })
    else el.scrollTop = top
    // Without a scroll event when the view was already there.
    updateControls(el)
    el.focus({ preventScroll: true })
  }

  const whole = page.offset === 0 && page.lines.length === page.total
  const newLines = running && pausedAt !== null ? page.total - pausedAt.total : 0

  return (
    <>
      {whole ? null : (
        <p className="block-log-part" {...FIND_IGNORE}>
          {`Lines ${page.offset + 1} to ${page.offset + page.lines.length} of ${page.total}.`}
        </p>
      )}
      <div className="relative">
        <pre
          ref={bodyRef}
          className="block-log"
          role="region"
          aria-label="Log output"
          // Focusable, so Home, End and the arrow keys scroll it, and Find…
          // knows the log has focus.
          tabIndex={0}
          onScroll={(event) => {
            followingRef.current = atEnd(event.currentTarget)
            updateControls(event.currentTarget)
          }}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget || event.altKey || event.shiftKey) return
            const to =
              event.key === "Home" || (event.metaKey && event.key === "ArrowUp")
                ? "top"
                : event.key === "End" || (event.metaKey && event.key === "ArrowDown")
                  ? "bottom"
                  : undefined
            if (to === undefined) return
            event.preventDefault()
            jump(to)
          }}
        >
          {page.lines.map((line, at) => (
            <span
              key={page.offset + at}
              className={`log-${line.stream}`}
              data-log-line={page.offset + at}
            >
              {line.text}
              {"\n"}
            </span>
          ))}
        </pre>
        <div className="absolute right-4 bottom-3 flex flex-col items-end gap-1.5" {...FIND_IGNORE}>
          {showTop ? (
            <JumpButton label="Jump to top" shortcut="Home" onClick={() => jump("top")}>
              <ArrowUpToLine className="size-3.5" aria-hidden="true" />
            </JumpButton>
          ) : null}
          {!showBottom ? null : newLines > 0 ? (
            <JumpButton
              label={`Jump to bottom: ${newLines} new ${newLines === 1 ? "line" : "lines"}`}
              shortcut="End"
              pill
              onClick={() => jump("bottom")}
            >
              <ArrowDown className="size-3.5" aria-hidden="true" />
              {`${newLines} new ${newLines === 1 ? "line" : "lines"}`}
            </JumpButton>
          ) : (
            <JumpButton label="Jump to bottom" shortcut="End" onClick={() => jump("bottom")}>
              <ArrowDownToLine className="size-3.5" aria-hidden="true" />
            </JumpButton>
          )}
        </div>
      </div>
    </>
  )
}

/** A button floating in a log body's corner, drawn for its dark background, as today's. */
function JumpButton({
  label,
  shortcut,
  pill = false,
  onClick,
  children,
}: {
  readonly label: string
  readonly shortcut: string
  readonly pill?: boolean
  readonly onClick: () => void
  readonly children: ReactNode
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={`${label} (${shortcut})`}
      onClick={onClick}
      className={cn(
        "inline-flex h-7 min-w-7 cursor-pointer items-center justify-center gap-1.5 text-xs font-medium shadow-md outline-none focus-visible:ring-2 focus-visible:ring-ring",
        pill
          ? "rounded-full bg-blue-600 pr-2.5 pl-2 text-white hover:bg-blue-700"
          : "rounded-md border border-gray-700 bg-gray-800/90 text-gray-200 hover:bg-gray-700",
      )}
    >
      {children}
    </button>
  )
}
