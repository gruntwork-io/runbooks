/**
 * A log body, as today's log view's LogScroll draws one
 * (web/src/components/mdx/_shared/components/ViewLogs.tsx): a run's lines
 * on a dark box, each as a terminal shows it (`terminalText.tsx`), as text
 * find in page reads, after the time the engine took it, in the person's
 * locale ("10:00:14 PM"). The stylesheet draws the time (`data-time`), so
 * find in page, the log's search and a copy leave it out, as today's did.
 * While it `paints`, its search's matches are painted over the text
 * (`highlights.ts`), the current one as such, and marked along its right
 * edge; with only matching lines shown, those, and how many of the lines
 * show. It scrolls itself and keeps to its end as lines arrive while it is
 * there. Jump to top and Jump to bottom show when they would move it, as
 * Home and End do; while a run goes, the second counts the lines that
 * arrived since the person scrolled up.
 */
import { DateTime } from "effect"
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
import { clearLogMatches, paintLogMatches, textRange } from "./highlights.ts"
import { shownText } from "./ansi.ts"
import { FIND_IGNORE } from "../find/matches.ts"
import { type LogMatch, matchingLines, matchMarks } from "./logSearch.ts"
import { TerminalText } from "./terminalText.tsx"

/** A view within this many pixels of its end counts as at its end, and follows new lines. */
const END_SLACK = 32

export const atEnd = (el: HTMLElement) =>
  el.scrollHeight - el.scrollTop - el.clientHeight < END_SLACK

/** A run's log in a body: inline under the block, or filling the maximized log. */
export function LogBody({
  id,
  variant,
  bodyRef,
  followingRef,
  page,
  running,
  wrap,
  matches,
  current,
  filtering,
  paints,
}: {
  /** The log's id, which the View Logs button names as what it opens and closes. */
  readonly id?: string | undefined
  readonly variant: "inline" | "maximized"
  readonly bodyRef: RefObject<HTMLPreElement | null>
  /** Whether new lines scroll the body to its end: until the person scrolls up. */
  readonly followingRef: RefObject<boolean>
  readonly page: LogPage
  /** Whether the run goes on, which counts new lines and keeps jumps instant. */
  readonly running: boolean
  /** Whether long lines wrap; else they scroll, as today's default. */
  readonly wrap: boolean
  /** The search's matches, in order, and the index of the current one. */
  readonly matches: ReadonlyArray<LogMatch>
  readonly current: number
  /** Whether it shows only the lines with a match. */
  readonly filtering: boolean
  /** Whether this body paints and marks the matches: the one on screen. */
  readonly paints: boolean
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
  }, [bodyRef, followingRef, page, filtering, wrap])

  // Who painted this body's matches (`highlights.ts`).
  const [owner] = useState(() => ({}))
  useLayoutEffect(() => {
    const el = bodyRef.current
    if (el === null || !paints || matches.length === 0) {
      clearLogMatches(owner)
      return
    }
    // Each line's drawn text, where it is the text the search matched
    // (`shownText`): a line ansi-to-react drew otherwise paints nothing.
    const drawn = new Map<number, Element | null>()
    const lineOf = (number: number) => {
      if (!drawn.has(number)) {
        const text = el.querySelector(`[data-log-line="${number}"]`)?.firstElementChild ?? null
        const line = page.lines[number - page.offset]
        drawn.set(
          number,
          text !== null && line !== undefined && text.textContent === shownText(line.text)
            ? text
            : null,
        )
      }
      return drawn.get(number) ?? null
    }
    const ranges = matches.map((match) => {
      const text = lineOf(match.line)
      return text === null ? null : textRange(text, match.start, match.end)
    })
    paintLogMatches(
      owner,
      ranges.filter((range) => range !== null),
      ranges[current] ?? null,
    )
  }, [bodyRef, owner, page, matches, current, filtering, paints])
  useEffect(() => () => clearLogMatches(owner), [owner])

  /** Shows the jump buttons that would move the view, and counts new lines from when it left the end. */
  const updateControls = (el: HTMLElement) => {
    const end = atEnd(el)
    setShowTop(el.scrollTop > el.clientHeight)
    setShowBottom(!end)
    if (end) setPausedAt(null)
    else if (pausedAt === null) setPausedAt({ run: page.run, total: page.total })
  }

  // A change in size without a scroll, such as only matching lines leaving
  // nothing below, or a resized window: a following view keeps to its end,
  // and the jump buttons keep up.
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

  const kept = filtering ? matchingLines(matches) : undefined
  const lines = page.lines.flatMap((line, at) => {
    const number = page.offset + at
    return kept === undefined || kept.has(number) ? [{ number, line }] : []
  })
  const whole = page.offset === 0 && page.lines.length === page.total
  const newLines = running && pausedAt !== null ? page.total - pausedAt.total : 0
  const edge =
    paints && kept === undefined && matches.length > 0
      ? matchMarks(
          matches.map((match) => ({ ...match, line: match.line - page.offset })),
          page.lines.length,
        )
      : []
  const currentMatch = matches[current]
  const currentEdge =
    currentMatch !== undefined && edge.length > 0
      ? (currentMatch.line - page.offset + 0.5) / page.lines.length
      : undefined

  return (
    <>
      {whole ? null : (
        <p className="block-log-part" {...FIND_IGNORE}>
          {`Lines ${page.offset + 1} to ${page.offset + page.lines.length} of ${page.total}.`}
        </p>
      )}
      {kept === undefined ? null : (
        <p className="block-log-part" {...FIND_IGNORE}>
          {`Showing ${lines.length} of ${page.lines.length} ${page.lines.length === 1 ? "line" : "lines"}`}
        </p>
      )}
      {kept === undefined || lines.length > 0 ? null : (
        <p className="block-log-part" {...FIND_IGNORE}>
          No matching lines.
        </p>
      )}
      <div className={cn("relative", variant === "maximized" && "flex min-h-0 flex-1 flex-col")}>
        <pre
          ref={bodyRef}
          className={
            variant === "inline"
              ? cn("block-log", !wrap && "block-log-nowrap")
              : cn(
                  "m-0 min-h-0 flex-1 overflow-auto bg-gray-900 p-3 font-mono text-xs text-gray-100",
                  wrap ? "whitespace-pre-wrap" : "whitespace-pre",
                )
          }
          id={id}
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
          {lines.map(({ number, line }) => (
            <span
              key={number}
              className={`log-${line.stream}`}
              data-log-line={number}
              data-time={new Date(DateTime.toEpochMillis(line.at)).toLocaleTimeString()}
            >
              <TerminalText text={line.text} />
              {"\n"}
            </span>
          ))}
          {/* As today's: under the last line while the run goes on. */}
          {running ? (
            <span className="log-running" {...FIND_IGNORE}>
              Running...
            </span>
          ) : null}
        </pre>
        {edge.length === 0 ? null : (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute top-0.5 right-0.5 bottom-0.5 w-2"
          >
            {edge.map((mark) => (
              <span
                key={mark}
                className="absolute right-0 -mt-px h-0.5 w-1.5 rounded-[1px] bg-yellow-300/90"
                style={{ top: `${mark * 100}%` }}
              />
            ))}
            {currentEdge === undefined ? null : (
              <span
                className="absolute right-0 -mt-0.5 h-1 w-1.5 rounded-[1px] bg-orange-400"
                style={{ top: `${currentEdge * 100}%` }}
              />
            )}
          </div>
        )}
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
