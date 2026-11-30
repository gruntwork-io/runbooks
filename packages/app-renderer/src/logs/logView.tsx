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
 * - Search logs: today's strip (`searchBar.tsx`), "3 of 38", Match case
 *   (Alt+C), Use regular expression (Alt+R) and Show only matching lines
 *   (Alt+L), Enter and Shift+Enter or the buttons to step, wrapping around,
 *   Escape to close, which hands focus back to the log. A query that
 *   doesn't parse as a regular expression keeps the last results. A closed
 *   search keeps its query and options, and opens again on it, selected. The matches are painted over the
 *   log's text (`highlights.ts`), the current one as such, and marked
 *   along the log's right edge; a new search starts on the first match on
 *   screen, else the closest above, and the current match's line scrolls
 *   into view.
 * - Edit > Find…, Find Next and Find Previous reach the search while focus
 *   is in the log: find in page hands each to `logFindCommand` first.
 * - Maximize logs: the same log and search in a dialog over the page
 *   (`maximized.tsx`), until Minimize logs, Escape or a click outside it.
 *   Escape closes an open search first.
 *
 * The log's lines stay text in the page, a text node each, so find in page
 * searches them as it searches the runbook; the view's own words (its
 * buttons, the search strip, its notes) carry `data-find-ignore`, as
 * today's. The log is named "Log output", as today's; the buttons with
 * "log" in their names are named by their text, not `aria-label`, so the
 * log is the only element in a block labelled with the word.
 */
import { Maximize2, Search } from "lucide-react"
import { type ReactNode, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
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
import { Maximized } from "./maximized.tsx"
import { useRunLog, wholeLog } from "./runLog.ts"
import { IconButton, SearchBar, type SearchOption } from "./searchBar.tsx"

/** What Edit > Find…, Find Next and Find Previous ask of a log's search. */
export type LogFindAction = "open" | "next" | "previous"

/** Each log view on the page, as `logFindCommand` reaches it. */
const views = new Set<{
  /** Whether `node` is inside the view: its inline log or its dialog. */
  readonly holds: (node: Node) => boolean
  readonly take: (action: LogFindAction) => void
}>()

/**
 * Takes Edit > Find…, Find Next or Find Previous for the log view `focused`
 * is in, as find in page hands them on (`takeFindCommands`): Find… opens
 * its search, or focuses it again; Find Next and Find Previous step through
 * its matches, opening it when it is closed. False when `focused` is in no
 * log view, so find in page acts on them.
 */
export function logFindCommand(action: LogFindAction, focused: Node | null): boolean {
  if (focused === null) return false
  for (const view of views) {
    if (!view.holds(focused)) continue
    view.take(action)
    return true
  }
  return false
}

/** A log's search, shared by its inline and maximized views. */
interface LogFind {
  readonly open: boolean
  readonly query: string
  readonly matchCase: boolean
  readonly regex: boolean
  readonly onlyMatching: boolean
  /** The last query that parsed, with its options: one that doesn't leaves it in place. */
  readonly pattern: RegExp | null
  /** The query is a regular expression that doesn't parse. */
  readonly invalid: boolean
  /** Where the current match is. Null starts the next search where the reader is. */
  readonly anchor: LogPosition | null
}

const NO_SEARCH: LogFind = {
  open: false,
  query: "",
  matchCase: false,
  regex: false,
  onlyMatching: false,
  pattern: null,
  invalid: false,
  anchor: null,
}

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
  const [maximized, setMaximized] = useState(false)
  // Bumping these focuses the search input, and scrolls the current match
  // into view, once the views have drawn the change that asked for it.
  const [focusRequest, setFocusRequest] = useState(0)
  const [revealRequest, setRevealRequest] = useState(0)
  const handledFocus = useRef(0)
  const handledReveal = useRef(0)
  const rootRef = useRef<HTMLDivElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const inlineBody = useRef<HTMLPreElement>(null)
  const maximizedBody = useRef<HTMLPreElement>(null)
  const inlineInput = useRef<HTMLInputElement>(null)
  const maximizedInput = useRef<HTMLInputElement>(null)
  const maximizeButton = useRef<HTMLButtonElement>(null)
  // Whether new lines scroll each body to its end: until the person scrolls up.
  const inlineFollowing = useRef(true)
  const maximizedFollowing = useRef(true)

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
  const filtering = find.open && find.pattern !== null && find.onlyMatching

  /** The log body on screen: the maximized one while it is open. */
  const activeBody = () => (maximized ? maximizedBody : inlineBody).current

  /**
   * Runs `next`'s query. The current match carries on from where it was;
   * without one, the search starts on the first match on screen, else the
   * closest one above.
   */
  const runSearch = (next: LogFind) => {
    let pattern: RegExp | null
    try {
      pattern = queryPattern(next.query, next)
    } catch {
      setFind({ ...next, invalid: true })
      return
    }
    const now = findLogMatches(shown.lines, shown.offset, pattern).matches
    const index =
      next.anchor === null
        ? startMatch(now, visibleLines(activeBody()))
        : matchAtOrAfter(now, next.anchor)
    const match = now[index]
    setFind({
      ...next,
      pattern,
      invalid: false,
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

  /** Closes the search, keeping its query and options for next time. */
  const closeSearch = (returnFocus: boolean) => {
    if (!find.open) return
    setFind({ ...find, open: false, anchor: null })
    if (returnFocus) activeBody()?.focus({ preventScroll: true })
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

  const toggle = (option: SearchOption) => {
    if (option === "onlyMatching") {
      setFind({ ...find, onlyMatching: !find.onlyMatching })
      setRevealRequest((n) => n + 1)
    } else runSearch({ ...find, [option]: !find[option] })
  }

  const changeMaximized = (next: boolean) => {
    // A maximized log opens at its end.
    if (next) maximizedFollowing.current = true
    setMaximized(next)
    if (find.open) {
      // The search carries over: the view coming up shows it and its match.
      setFocusRequest((n) => n + 1)
      setRevealRequest((n) => n + 1)
    }
  }

  // Edit > Find…, Find Next and Find Previous come here, by way of find in
  // page, while focus is in this log: inline, or maximized.
  const take = useEffectEvent((action: LogFindAction) => {
    if (action === "open" || !find.open) openSearch()
    else step(action === "next" ? 1 : -1)
  })
  useEffect(() => {
    const view = {
      holds: (node: Node) =>
        rootRef.current?.contains(node) === true || dialogRef.current?.contains(node) === true,
      take: (action: LogFindAction) => take(action),
    }
    views.add(view)
    return () => {
      views.delete(view)
    }
  }, [])

  useLayoutEffect(() => {
    if (focusRequest === handledFocus.current) return
    handledFocus.current = focusRequest
    const input = (maximized ? maximizedInput : inlineInput).current
    input?.focus()
    input?.select()
  }, [focusRequest, maximized])

  // After the bodies' own layout effects, which keep a following log at its end.
  useLayoutEffect(() => {
    if (revealRequest === handledReveal.current) return
    handledReveal.current = revealRequest
    const el = (maximized ? maximizedBody : inlineBody).current
    if (el === null) return
    const line = matches[current]?.line
    if (line !== undefined)
      el.querySelector(`[data-log-line="${line}"]`)?.scrollIntoView({ block: "nearest" })
    // Now, not on the scroll event: a line arriving first would scroll back to the end.
    const following = maximized ? maximizedFollowing : inlineFollowing
    following.current = atEnd(el)
  }, [revealRequest, maximized, matches, current])

  const search = find.open ? (
    <SearchBar
      query={find.query}
      invalid={find.invalid}
      options={find}
      found={found}
      current={current}
      inputRef={maximized ? maximizedInput : inlineInput}
      onQuery={(query) => runSearch({ ...find, query })}
      onToggle={toggle}
      onStep={step}
      onClose={() => closeSearch(true)}
    />
  ) : null

  const searchButton = (
    <IconButton
      label="Search logs"
      Icon={Search}
      pressed={find.open}
      onClick={() => (find.open ? closeSearch(false) : openSearch())}
    />
  )

  const notes: ReactNode =
    whole?._tag === "Failed" ? (
      <p className="block-log-part" {...FIND_IGNORE}>
        {whole.line}
      </p>
    ) : null

  const lines = (variant: "inline" | "maximized") => (
    <LogBody
      variant={variant}
      bodyRef={variant === "inline" ? inlineBody : maximizedBody}
      followingRef={variant === "inline" ? inlineFollowing : maximizedFollowing}
      page={shown}
      running={running}
      matches={matches}
      current={current}
      filtering={filtering}
      // The body on screen paints the matches: the inline one waits under the dialog.
      paints={(variant === "maximized") === maximized}
    />
  )

  return (
    <div
      ref={rootRef}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented || !find.open) return
        event.preventDefault()
        closeSearch(true)
      }}
    >
      {page.total === 0 ? null : (
        <div className="flex items-center justify-end gap-1" {...FIND_IGNORE}>
          {searchButton}
          <IconButton
            ref={maximizeButton}
            label="Maximize logs"
            Icon={Maximize2}
            onClick={() => changeMaximized(true)}
          />
        </div>
      )}
      {maximized ? null : search}
      {notes}
      {lines("inline")}
      {maximized
        ? createPortal(
            <Maximized
              dialogRef={dialogRef}
              block={block}
              onOpen={() => {
                if (find.open) maximizedInput.current?.focus()
                else maximizedBody.current?.focus({ preventScroll: true })
              }}
              onClose={() => {
                changeMaximized(false)
                // The overlay has no trigger to hand focus back to: the
                // inline search takes it, else the button that maximized.
                if (!find.open) maximizeButton.current?.focus()
              }}
              onEscape={() => {
                if (!find.open) return false
                closeSearch(true)
                return true
              }}
              tools={searchButton}
              search={search}
              notes={notes}
            >
              {lines("maximized")}
            </Maximized>,
            document.body,
          )
        : null}
    </div>
  )
}
