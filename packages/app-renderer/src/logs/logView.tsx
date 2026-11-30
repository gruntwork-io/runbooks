/**
 * A task's run log, as the frame draws it under the task's actions, built
 * as today's log view (web/src/components/mdx/_shared/components/ViewLogs.tsx,
 * LogSearchBar.tsx):
 *
 * - Every line the session keeps of the latest run, read and followed as
 *   the run writes (`runLog.ts`), over the page the window follows
 *   (`live.ts`) until it is read. It says which lines it shows when they
 *   are not all of the run's, as when the session dropped the oldest, and
 *   why when it can't read them (`logBody.tsx`).
 * - Search logs: today's strip (`searchBar.tsx`), "3 of 38", Enter and
 *   Shift+Enter or the buttons to step, wrapping around, Escape to close,
 *   which hands focus back to the log. A closed search keeps its query,
 *   and opens again on it, selected. The matches are painted over the
 *   log's text (`highlights.ts`), the current one as such, and marked
 *   along the log's right edge; a new search starts on the first match on
 *   screen, else the closest above, and the current match's line scrolls
 *   into view.
 *
 * The log's lines stay text in the page, a text node each, so find in page
 * searches them as it searches the runbook; the view's own words (its
 * buttons, the search strip, its notes) carry `data-find-ignore`, as
 * today's. The log is named "Log output", as today's; the buttons with
 * "log" in their names are named by their text, not `aria-label`, so the
 * log is the only element in a block labelled with the word.
 */
import { Search } from "lucide-react"
import { useLayoutEffect, useRef, useState } from "react"
import type { BlockView, LogPage } from "@runbooks/core/protocol"
import { atEnd, FIND_IGNORE, LogBody } from "./logBody.tsx"
import {
  findLogMatches,
  type Found,
  type LineSpan,
  type LogPosition,
  matchAtOrAfter,
  NOTHING_FOUND,
  queryPattern,
  startMatch,
} from "./logSearch.ts"
import { useRunLog, wholeLog } from "./runLog.ts"
import { IconButton, SearchBar } from "./searchBar.tsx"

/** A log's search. */
interface LogFind {
  readonly open: boolean
  readonly query: string
  /** The query's pattern. */
  readonly pattern: RegExp | null
  /** Where the current match is. Null starts the next search where the reader is. */
  readonly anchor: LogPosition | null
}

const NO_SEARCH: LogFind = { open: false, query: "", pattern: null, anchor: null }

/** The first and last lines on screen in the log body `el`, or null when none are. */
function visibleLines(el: HTMLElement | null): LineSpan | null {
  if (el === null) return null
  const area = el.getBoundingClientRect()
  let first = -1
  let last = -1
  for (const line of el.querySelectorAll<HTMLElement>("[data-log-line]")) {
    const rect = line.getBoundingClientRect()
    if (rect.bottom <= area.top) continue
    if (rect.top >= area.bottom) break
    last = Number(line.dataset["logLine"])
    if (first < 0) first = last
  }
  return first < 0 ? null : { first, last }
}

/**
 * A task's run log: `page` is the latest run's page the window follows,
 * and `running` whether that run goes on.
 */
export function LogView({
  block,
  page,
  running,
}: {
  readonly block: BlockView["block"]
  readonly page: LogPage
  readonly running: boolean
}) {
  const [find, setFind] = useState<LogFind>(NO_SEARCH)
  // Bumping these focuses the search input, and scrolls the current match
  // into view, once the view has drawn the change that asked for it.
  const [focusRequest, setFocusRequest] = useState(0)
  const [revealRequest, setRevealRequest] = useState(0)
  const handledFocus = useRef(0)
  const handledReveal = useRef(0)
  const body = useRef<HTMLPreElement>(null)
  const input = useRef<HTMLInputElement>(null)
  // Whether new lines scroll the body to its end: until the person scrolls up.
  const following = useRef(true)

  const whole = useRunLog(block, true)
  const shown = wholeLog(whole, page) ?? page

  const found: Found = find.open
    ? findLogMatches(shown.lines, shown.offset, find.pattern)
    : NOTHING_FOUND
  const { matches } = found
  // Without an anchor, the newest match, at the end where a log view opens.
  const current =
    matches.length === 0
      ? -1
      : find.anchor === null
        ? matches.length - 1
        : matchAtOrAfter(matches, find.anchor)

  /**
   * Runs `next`'s query. The current match carries on from where it was;
   * without one, the search starts on the first match on screen, else the
   * closest one above.
   */
  const runSearch = (next: LogFind) => {
    const pattern = queryPattern(next.query, { matchCase: false, regex: false })
    const now = findLogMatches(shown.lines, shown.offset, pattern).matches
    const index =
      next.anchor === null
        ? startMatch(now, visibleLines(body.current))
        : matchAtOrAfter(now, next.anchor)
    const match = now[index]
    setFind({
      ...next,
      pattern,
      anchor: match === undefined ? null : { line: match.line, start: match.start },
    })
    setRevealRequest((n) => n + 1)
  }

  /** Opens the search, or focuses its input again. */
  const openSearch = () => {
    // Searches again for the kept query, starting where the reader is.
    if (!find.open) runSearch({ ...find, open: true, anchor: null })
    setFocusRequest((n) => n + 1)
  }

  /** Closes the search, keeping its query for next time. */
  const closeSearch = (returnFocus: boolean) => {
    if (!find.open) return
    setFind({ ...find, open: false, anchor: null })
    if (returnFocus) body.current?.focus({ preventScroll: true })
  }

  const step = (delta: 1 | -1) => {
    if (matches.length === 0) return
    const index =
      current < 0
        ? delta > 0
          ? 0
          : matches.length - 1
        : (current + delta + matches.length) % matches.length
    // `matches` is not empty, and `index` is reduced modulo its length.
    const match = matches[index]!
    setFind({ ...find, anchor: { line: match.line, start: match.start } })
    setRevealRequest((n) => n + 1)
  }

  useLayoutEffect(() => {
    if (focusRequest === handledFocus.current) return
    handledFocus.current = focusRequest
    input.current?.focus()
    input.current?.select()
  }, [focusRequest])

  // After the body's own layout effects, which keep a following log at its end.
  useLayoutEffect(() => {
    if (revealRequest === handledReveal.current) return
    handledReveal.current = revealRequest
    const el = body.current
    if (el === null) return
    const line = matches[current]?.line
    if (line !== undefined)
      el.querySelector(`[data-log-line="${line}"]`)?.scrollIntoView({ block: "nearest" })
    // Now, not on the scroll event: a line arriving first would scroll back to the end.
    following.current = atEnd(el)
  }, [revealRequest, matches, current])

  return (
    <div
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented || !find.open) return
        event.preventDefault()
        closeSearch(true)
      }}
    >
      {page.total === 0 ? null : (
        <div className="flex items-center justify-end gap-1" {...FIND_IGNORE}>
          <IconButton
            label="Search logs"
            Icon={Search}
            pressed={find.open}
            onClick={() => (find.open ? closeSearch(false) : openSearch())}
          />
        </div>
      )}
      {find.open ? (
        <SearchBar
          query={find.query}
          found={found}
          current={current}
          inputRef={input}
          onQuery={(query) => runSearch({ ...find, query })}
          onStep={step}
          onClose={() => closeSearch(true)}
        />
      ) : null}
      {whole?._tag === "Failed" ? (
        <p className="block-log-part" {...FIND_IGNORE}>
          {whole.line}
        </p>
      ) : null}
      <LogBody
        bodyRef={body}
        followingRef={following}
        page={shown}
        running={running}
        matches={matches}
        current={current}
      />
    </div>
  )
}
