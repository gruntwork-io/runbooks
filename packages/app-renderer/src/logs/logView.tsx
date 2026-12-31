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
import { type BlockView, type LogPage, stripAnsi } from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@runbooks/ui/dropdown-menu"
import type { BlockStatus } from "@runbooks/core/protocol"
import { CopyButton } from "./copyButton.tsx"
import { download, type LogFormat, logFile, logFileName } from "./download.ts"
import { useStepNames } from "../following.ts"
import { heardButton } from "../stepName.ts"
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

interface LogFind {
  readonly open: boolean
  readonly query: string
  readonly matchCase: boolean
  readonly regex: boolean
  readonly onlyMatching: boolean
  readonly pattern: RegExp | null
  readonly invalid: boolean
  readonly anchor: LogPosition | null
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

export interface LogViewHandle {
  readonly showLinesWith: (text: string) => void
}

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

export function LogView({
  block,
  page,
  status,
  runbook,
  ref,
  stayClosed = false,
}: {
  readonly ref?: Ref<LogViewHandle> | undefined
  readonly stayClosed?: boolean
  readonly block: BlockView["block"]
  readonly page: LogPage | undefined
  readonly status: BlockStatus | undefined
  readonly runbook: string
}) {
  const named = useStepNames()(block)
  const running = status?._tag === "Running"
  const [open, setOpen] = useState(running && !stayClosed)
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
    <NoRunLog named={named} open={open} onOpen={setOpen} />
  ) : (
    <RunLog
      block={block}
      named={named}
      page={page}
      status={status}
      running={running}
      open={open}
      onOpen={setOpen}
      prompt={(lines, total) => llmPrompt({ block, runbook, status, lines, total })}
      handle={ref}
    />
  )
}

function NoRunLog({
  named,
  open,
  onOpen,
}: {
  readonly named: string
  readonly open: boolean
  readonly onOpen: (open: boolean) => void
}) {
  const id = useId()
  return (
    <div className="block-logs" data-testid="block-logs">
      <div className="block-logs-bar" {...FIND_IGNORE}>
        <LogToggle
          name={named}
          open={open}
          controls={open ? id : undefined}
          onClick={() => onOpen(!open)}
        />
      </div>
      {open ? <NoLogsYet id={id} /> : null}
    </div>
  )
}

function NoLogsYet({ id }: { readonly id?: string }) {
  return (
    <p id={id} className="block-log-part" {...FIND_IGNORE}>
      No logs yet.
    </p>
  )
}

function LogToggle({
  name,
  open,
  controls,
  onClick,
}: {
  readonly name: string
  readonly open: boolean
  readonly controls: string | undefined
  readonly onClick: () => void
}) {
  return (
    <button
      type="button"
      aria-label={heardButton("Log", name)}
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
      <span className="text-sm text-foreground">Log</span>
    </button>
  )
}

function RunLog({
  block,
  named,
  page,
  status,
  running,
  open,
  onOpen,
  prompt,
  handle,
}: {
  readonly block: BlockView["block"]
  readonly named: string
  readonly page: LogPage
  readonly status: BlockStatus | undefined
  readonly running: boolean
  readonly open: boolean
  readonly onOpen: (open: boolean) => void
  readonly prompt: (lines: ReadonlyArray<string>, total: number) => string
  readonly handle: Ref<LogViewHandle> | undefined
}) {
  const runLogs = useContext(RunLogContext)
  const [find, setFind] = useState<LogFind>(NO_SEARCH)
  const [maximized, setMaximized] = useState(false)
  const [wrap, setWrap] = useState(false)
  const [undone, setUndone] = useState<string | undefined>(undefined)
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
  const inlineFollowing = useRef(true)
  const maximizedFollowing = useRef(true)

  const inlineId = useId()
  const whole = useRunLog(block, true)
  const shown = wholeLog(whole, page) ?? page

  const found: Found = find.open
    ? findLogMatches(shown.lines, shown.offset, find.pattern)
    : NOTHING_FOUND
  const { matches } = found
  const current =
    matches.length === 0
      ? -1
      : find.anchor === null
        ? matches.length - 1
        : matchAtOrAfter(matches, find.anchor)
  const filtering = find.open && find.pattern !== null && find.onlyMatching

  const activeBody = () => (maximized ? maximizedBody : inlineBody).current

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

  const openSearch = () => {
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
        own: find.own ?? { query, matchCase, regex, onlyMatching, pattern, invalid },
      })
      setFocusRequest((n) => n + 1)
    },
  }))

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
    const match = matches[index]!
    setFind({ ...find, anchor: { line: match.line, start: match.start } })
    setRevealRequest((n) => n + 1)
  }

  const toggle = (option: SearchOption) => {
    if (option === "onlyMatching") {
      setFind({ ...find, onlyMatching: !find.onlyMatching, own: null })
      setRevealRequest((n) => n + 1)
    } else runSearch({ ...find, [option]: !find[option], own: null })
  }

  const changeMaximized = (next: boolean) => {
    if (next) maximizedFollowing.current = true
    setMaximized(next)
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

  useLayoutEffect(() => {
    if (revealRequest === handledReveal.current) return
    handledReveal.current = revealRequest
    const el = (maximized ? maximizedBody : inlineBody).current
    if (el === null) return
    const line = matches[current]?.line
    if (line !== undefined)
      el.querySelector(`[data-log-line="${line}"]`)?.scrollIntoView({ block: "nearest" })
    // Set now, not on the scroll event: a line arriving first would scroll the log back to its end.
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
      paints={(variant === "maximized") === maximized}
    />
  )

  return (
    <div
      ref={rootRef}
      className="block-logs"
      data-testid="block-logs"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented || !find.open) return
        if (event.nativeEvent.isComposing) return
        event.preventDefault()
        closeSearch(true)
      }}
    >
      <div className="block-logs-bar" {...FIND_IGNORE}>
        <LogToggle
          name={named}
          open={open}
          controls={open ? inlineId : undefined}
          onClick={() => {
            if (open) closeSearch(false)
            onOpen(!open)
          }}
        />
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
      {open && page.total === 0 && !running ? <NoLogsYet /> : null}
      {open ? lines("inline") : null}
      {maximized ? (
        <Maximized
          dialogRef={dialogRef}
          block={named}
          status={status}
          onOpen={() => {
            if (find.open) {
              setFocusRequest((n) => n + 1)
              setRevealRequest((n) => n + 1)
            } else maximizedBody.current?.focus({ preventScroll: true })
          }}
          onClose={() => changeMaximized(false)}
          onFocusBack={() => {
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
