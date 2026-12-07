/**
 * A task's run log, as the frame draws it under the task's actions, built
 * as today's log view (web/src/components/mdx/_shared/components/ViewLogs.tsx,
 * LogSearchBar.tsx):
 *
 * - A View Logs bar, with the log's tools, that opens and closes the log.
 *   It opens when a run starts, as today's Command and Check open theirs;
 *   a log the window finds already written stays closed until opened.
 *   Closing it closes the search; opening the search opens it.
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
 *   search keeps its query and options, and opens again on it, selected.
 *   The matches are painted over the log's text (`highlights.ts`), the
 *   current one as such, and marked along the log's right edge; a new
 *   search starts on the first match on screen, else the closest above,
 *   and the current match's line scrolls into view.
 * - Edit > Find…, Find Next and Find Previous, and Cmd/Ctrl+F, Cmd/Ctrl+G
 *   and Shift+Cmd/Ctrl+G, reach the search while focus is in the log: find
 *   in page offers each to the log first (`takeFindCommands`).
 * - Maximize logs: the same log and search in a dialog over the page
 *   (`maximized.tsx`), until Minimize logs, Escape, a click outside it or
 *   focus leaving it. Escape closes an open search first. Focus then comes
 *   back to the inline search, or else to Maximize logs.
 * - Copy prompt for LLM: a prompt naming the block and the runbook file,
 *   with the log's last lines, asking what the block's status asks
 *   (`llmPrompt.ts`).
 * - Wrap long lines, or not, as today's default, and Copy logs: the log as
 *   plain text, without its escape sequences (`copyButton.tsx`).
 * - Download Logs: the whole log as raw (`.log`) or structured (`.json`)
 *   lines, which Electron asks the person where to save (`download.ts`).
 * - Show only a unit's lines, as View Plan's Show in logs asks through the
 *   view's handle (`LogViewHandle.showLinesWith`), as today's: the log
 *   opens on a search for the text as typed, matching case, with only the
 *   matching lines shown. Closing that search gives back the reader's own.
 *
 * The log's lines stay text in the page (`terminalText.tsx`), so find in page
 * searches them as it searches the runbook; the view's own words (its
 * buttons, the search strip, its notes) carry `data-find-ignore`, as
 * today's. The log is named "Log output", as today's; the buttons with
 * "log" in their names are named by their text, not `aria-label`, so the
 * log is the only element in a block labelled with the word.
 */
import { Effect } from "effect"
import {
  ChevronDown,
  ChevronRight,
  Download,
  Maximize2,
  Search,
  Sparkles,
  SquareTerminal,
  WrapText,
} from "lucide-react"
import {
  type ReactNode,
  type Ref,
  useContext,
  useEffect,
  useEffectEvent,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import type { BlockView, LogPage } from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@runbooks/ui/dropdown-menu"
import type { BlockStatus } from "@runbooks/core/protocol"
import { stripAnsi } from "./ansi.ts"
import { CopyButton } from "./copyButton.tsx"
import { download, type LogFormat, logFile, logFileName } from "./download.ts"
import { llmPrompt } from "./llmPrompt.ts"
import { type FindAction, takeFindCommands } from "../find/commands.ts"
import { FIND_IGNORE } from "../find/matches.ts"
import { atEnd, LogBody } from "./logBody.tsx"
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
import { RunLogContext, useRunLog, wholeLog } from "./runLog.ts"
import { IconButton, SearchBar, type SearchOption } from "./searchBar.tsx"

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
  /**
   * The reader's own query and options, and the pattern they last parsed
   * to, while Show in logs has put its search in their place. Closing that
   * search untouched brings them back. Editing its query or setting an
   * option makes it the reader's, as it stands.
   */
  readonly own: Pick<
    LogFind,
    "query" | "matchCase" | "regex" | "onlyMatching" | "pattern" | "invalid"
  > | null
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
  own: null,
}

/** What a block asks of its log: View Plan's Show in logs. */
export interface LogViewHandle {
  /**
   * Shows only the lines with `text` in them: opens the log and searches
   * for it as typed, case and all, with only the matching lines shown.
   */
  readonly showLinesWith: (text: string) => void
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
  idAsWritten,
  page,
  status,
  runbook,
  ref,
  stayClosed = false,
}: {
  /** What the frame asks of the log: absent, nothing. */
  readonly ref?: Ref<LogViewHandle> | undefined
  /** A run doesn't open it: the block's own view shows what the run found (`TaskFold` "log"). */
  readonly stayClosed?: boolean
  readonly block: BlockView["block"]
  /** The block's id as the author wrote it, which the maximized log's title names: absent, `block`. */
  readonly idAsWritten?: string | undefined
  /** The latest run's page the window follows; none before a run. */
  readonly page: LogPage | undefined
  readonly status: BlockStatus | undefined
  /** The runbook file, which the prompt for an LLM names. */
  readonly runbook: string
}) {
  const running = status?._tag === "Running"
  const [open, setOpen] = useState(running && !stayClosed)
  // A run that starts while the window shows the block opens its log: a
  // new run's page, or the block going Running, whichever comes first.
  const [seen, setSeen] = useState({ run: page?.run, running })
  if (seen.run !== page?.run || seen.running !== running) {
    setSeen({ run: page?.run, running })
    if (
      !stayClosed &&
      ((page !== undefined && page.run !== seen.run) || (running && !seen.running))
    )
      setOpen(true)
  }
  return page === undefined ? (
    <NoRunLog open={open} onOpen={setOpen} />
  ) : (
    <RunLog
      block={block}
      named={idAsWritten ?? block}
      page={page}
      running={running}
      open={open}
      onOpen={setOpen}
      prompt={(lines, total) => llmPrompt({ block, runbook, status, lines, total })}
      handle={ref}
    />
  )
}

/**
 * The View Logs bar of a block that hasn't run, as today's shows it before
 * a run: open, it says there are no logs yet.
 */
function NoRunLog({
  open,
  onOpen,
}: {
  readonly open: boolean
  readonly onOpen: (open: boolean) => void
}) {
  const id = useId()
  return (
    <div className="block-logs">
      <div className="block-logs-bar" {...FIND_IGNORE}>
        <ViewLogsToggle
          open={open}
          controls={open ? id : undefined}
          onClick={() => onOpen(!open)}
        />
      </div>
      {open ? (
        <p id={id} className="block-log-part" {...FIND_IGNORE}>
          No logs yet.
        </p>
      ) : null}
    </div>
  )
}

/** The bar's button that opens and closes the log, as today's: a chevron, a terminal, View Logs. */
function ViewLogsToggle({
  open,
  controls,
  onClick,
}: {
  readonly open: boolean
  /** The log's id, while it is open. */
  readonly controls: string | undefined
  readonly onClick: () => void
}) {
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-controls={controls}
      onClick={onClick}
      className="flex min-h-6 flex-1 cursor-pointer items-center gap-2 text-left"
    >
      {open ? (
        <ChevronDown className="size-4 text-muted-foreground" aria-hidden="true" />
      ) : (
        <ChevronRight className="size-4 text-muted-foreground" aria-hidden="true" />
      )}
      <SquareTerminal className="size-4 text-muted-foreground" aria-hidden="true" />
      <span className="text-sm text-foreground">View Logs</span>
    </button>
  )
}

/** A run's log, open or closed under its View Logs bar. */
function RunLog({
  block,
  named,
  page,
  running,
  open,
  onOpen,
  prompt,
  handle,
}: {
  readonly block: BlockView["block"]
  /** The block's id as the author wrote it, which the maximized log's title names. */
  readonly named: string
  readonly page: LogPage
  readonly running: boolean
  readonly open: boolean
  readonly onOpen: (open: boolean) => void
  /** The prompt for an LLM for the log's lines, as plain text, of the `total` the run wrote. */
  readonly prompt: (lines: ReadonlyArray<string>, total: number) => string
  readonly handle: Ref<LogViewHandle> | undefined
}) {
  const runLogs = useContext(RunLogContext)
  const [find, setFind] = useState<LogFind>(NO_SEARCH)
  const [maximized, setMaximized] = useState(false)
  // Default to no wrap, as today's: a long line scrolls rather than wraps.
  const [wrap, setWrap] = useState(false)
  /** Why the last download or copy did nothing. */
  const [undone, setUndone] = useState<string | undefined>(undefined)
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

  // The inline log's id, which the View Logs button controls.
  const inlineId = useId()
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
    // Opens a closed log, and searches again for the kept query, starting
    // where the reader is.
    onOpen(true)
    if (!find.open) runSearch({ ...find, open: true, anchor: null })
    setFocusRequest((n) => n + 1)
  }

  useImperativeHandle(handle, () => ({
    showLinesWith: (text: string) => {
      onOpen(true)
      const { query, matchCase, regex, onlyMatching, pattern, invalid } = find
      runSearch({
        ...find,
        open: true,
        query: text,
        matchCase: true,
        regex: false,
        onlyMatching: true,
        anchor: null,
        // The reader's search, kept from the first Show in logs over it.
        own: find.own ?? { query, matchCase, regex, onlyMatching, pattern, invalid },
      })
      setFocusRequest((n) => n + 1)
    },
  }))

  /**
   * Closes the search, keeping its query and options for next time: the
   * reader's own, where Show in logs had put its search in their place and
   * they haven't touched it.
   */
  const closeSearch = (returnFocus: boolean) => {
    if (!find.open) return
    setFind({ ...find, ...find.own, open: false, anchor: null, own: null })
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
    // An option the reader sets makes the search theirs.
    if (option === "onlyMatching") {
      setFind({ ...find, onlyMatching: !find.onlyMatching, own: null })
      setRevealRequest((n) => n + 1)
    } else runSearch({ ...find, [option]: !find[option], own: null })
  }

  const changeMaximized = (next: boolean) => {
    // A maximized log opens at its end.
    if (next) maximizedFollowing.current = true
    setMaximized(next)
    // The search carries over: the view coming up shows it and its match,
    // the maximized one once it is on the page (its onOpen). The inline one
    // takes focus once the dialog has gone (onFocusBack).
    if (find.open && !next) setRevealRequest((n) => n + 1)
  }

  const save = (format: LogFormat) => {
    Effect.runFork(
      Effect.flatMap(runLogs.whole(block), (got) =>
        Effect.sync(() => {
          switch (got._tag) {
            case "Read":
              setUndone(undefined)
              download(
                logFile(got.page.lines, block, format),
                logFileName(block, format, new Date()),
                format,
              )
              return
            case "NoRun":
              setUndone("The block has no run now, so there is no log to download.")
              return
            case "Failed":
              setUndone(got.line)
              return
            default: {
              const unhandled: never = got
              throw new Error(`The log view has no words for ${JSON.stringify(unhandled)}.`)
            }
          }
        }),
      ),
    )
  }

  // Edit > Find…, Find Next and Find Previous, and their shortcuts, come
  // here before the find bar while focus is in this log, inline or
  // maximized (find/commands.ts): Find… opens its search, or focuses it
  // again; Find Next and Find Previous step through its matches, opening it
  // when it is closed.
  const take = useEffectEvent((action: FindAction) => {
    if (action === "open" || !find.open) openSearch()
    else step(action === "next" ? 1 : -1)
  })
  useEffect(
    () =>
      takeFindCommands((action, focused) => {
        const held =
          rootRef.current?.contains(focused) === true ||
          dialogRef.current?.contains(focused) === true
        if (held) take(action)
        return held
      }),
    [],
  )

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
      onQuery={(query) => runSearch({ ...find, query, own: null })}
      onToggle={toggle}
      onStep={step}
      onClose={() => closeSearch(true)}
    />
  ) : null

  // The log as plain text, as Copy logs and the prompt take it.
  const plain = () => shown.lines.map((line) => stripAnsi(line.text))
  const tools = (
    <>
      <CopyButton
        label="Copy prompt for LLM"
        Icon={Sparkles}
        text={() => prompt(plain(), shown.total)}
        onFailed={setUndone}
      />
      <IconButton
        label="Search logs"
        Icon={Search}
        pressed={find.open}
        onClick={() => (find.open ? closeSearch(false) : openSearch())}
      />
      <IconButton
        label={wrap ? "Disable line wrap" : "Enable line wrap"}
        Icon={WrapText}
        pressed={wrap}
        onClick={() => setWrap(!wrap)}
      />
      <CopyButton label="Copy logs" text={() => plain().join("\n")} onFailed={setUndone} />
      <DownloadMenu onSave={save} />
    </>
  )

  // A download that failed as the read did says nothing new.
  const notes: ReactNode = [
    ...new Set([whole?._tag === "Failed" ? whole.line : undefined, undone]),
  ].map((line) =>
    line === undefined ? null : (
      <p key={line} className="block-log-part" {...FIND_IGNORE}>
        {line}
      </p>
    ),
  )

  const lines = (variant: "inline" | "maximized") => (
    <LogBody
      id={variant === "inline" ? inlineId : undefined}
      variant={variant}
      bodyRef={variant === "inline" ? inlineBody : maximizedBody}
      followingRef={variant === "inline" ? inlineFollowing : maximizedFollowing}
      page={shown}
      running={running}
      wrap={wrap}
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
      className="block-logs"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented || !find.open) return
        event.preventDefault()
        closeSearch(true)
      }}
    >
      <div className="block-logs-bar" {...FIND_IGNORE}>
        <ViewLogsToggle
          open={open}
          controls={open ? inlineId : undefined}
          onClick={() => {
            if (open) closeSearch(false)
            onOpen(!open)
          }}
        />
        {/* The tools need lines; Maximize logs shows from a run's start, as today's. */}
        {page.total === 0 && !running ? null : (
          <div className="flex items-center gap-1">
            {page.total === 0 ? null : tools}
            <IconButton
              ref={maximizeButton}
              label="Maximize logs"
              Icon={Maximize2}
              onClick={() => changeMaximized(true)}
            />
          </div>
        )}
      </div>
      {open && !maximized ? search : null}
      {notes}
      {open && page.total === 0 && !running ? (
        <p className="block-log-part" {...FIND_IGNORE}>
          No logs yet.
        </p>
      ) : null}
      {open ? lines("inline") : null}
      {/* In the window's dialog, in Radix's portal, over the page. */}
      {maximized ? (
        <Maximized
          dialogRef={dialogRef}
          block={named}
          onOpen={() => {
            if (find.open) {
              setFocusRequest((n) => n + 1)
              setRevealRequest((n) => n + 1)
            } else maximizedBody.current?.focus({ preventScroll: true })
          }}
          onClose={() => changeMaximized(false)}
          onFocusBack={() => {
            // The inline search takes it, else the button that maximized.
            if (find.open) setFocusRequest((n) => n + 1)
            else maximizeButton.current?.focus()
          }}
          onEscape={() => {
            if (!find.open) return false
            closeSearch(true)
            return true
          }}
          tools={tools}
          search={search}
          notes={notes}
        >
          {lines("maximized")}
        </Maximized>
      ) : null}
    </div>
  )
}

/**
 * Download Logs, in the inline view's bar and the maximized one's. A click
 * on it while its menu fades out opens the menu again, as the kit's menus
 * do (`DropdownMenuContent`).
 */
function DownloadMenu({ onSave }: { readonly onSave: (format: LogFormat) => void }) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
        >
          <Download className="size-3.5" aria-hidden="true" />
          Download Logs
          <ChevronDown className="size-3" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={() => onSave("raw")}>Raw Logs (.log)</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => onSave("json")}>Structured Logs (.json)</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
