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

const END_SLACK = 32

export const atEnd = (el: HTMLElement) =>
  el.scrollHeight - el.scrollTop - el.clientHeight < END_SLACK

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
  readonly id?: string | undefined
  readonly variant: "inline" | "maximized"
  readonly bodyRef: RefObject<HTMLPreElement | null>
  readonly followingRef: RefObject<boolean>
  readonly page: LogPage
  readonly running: boolean
  readonly wrap: boolean
  readonly matches: ReadonlyArray<LogMatch>
  readonly current: number
  readonly filtering: boolean
  readonly paints: boolean
}) {
  const [showTop, setShowTop] = useState(false)
  const [showBottom, setShowBottom] = useState(false)
  const [pausedAt, setPausedAt] = useState<{ readonly run: string; readonly total: number } | null>(
    null,
  )
  if (pausedAt !== null && pausedAt.run !== page.run)
    setPausedAt({ run: page.run, total: page.total })

  useLayoutEffect(() => {
    const el = bodyRef.current
    if (el !== null && followingRef.current) el.scrollTop = el.scrollHeight
  }, [bodyRef, followingRef, page, filtering, wrap])

  const [owner] = useState(() => ({}))
  useLayoutEffect(() => {
    const el = bodyRef.current
    if (el === null || !paints || matches.length === 0) {
      clearLogMatches(owner)
      return
    }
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

  const updateControls = (el: HTMLElement) => {
    const end = atEnd(el)
    setShowTop(el.scrollTop > el.clientHeight)
    setShowBottom(!end)
    if (end) setPausedAt(null)
    else if (pausedAt === null) setPausedAt({ run: page.run, total: page.total })
  }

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
    const smooth =
      Math.abs(top - el.scrollTop) <= el.clientHeight * 4 &&
      !running &&
      !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    followingRef.current = to === "bottom"
    if (smooth && typeof el.scrollTo === "function") el.scrollTo({ top, behavior: "smooth" })
    else el.scrollTop = top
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
          // Inset, because the block around an inline log clips what is drawn outside it.
          className={cn(
            "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring/50",
            variant === "inline"
              ? ["block-log", !wrap && "block-log-nowrap"]
              : [
                  "m-0 min-h-0 flex-1 overflow-auto bg-gray-900 p-3 font-mono text-xs text-gray-100",
                  wrap ? "whitespace-pre-wrap" : "whitespace-pre",
                ],
          )}
          id={id}
          role="region"
          aria-label="Log output"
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
