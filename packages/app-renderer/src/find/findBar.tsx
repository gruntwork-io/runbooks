import { ChevronDown, ChevronUp, Search, X } from "lucide-react"
import {
  type MouseEvent,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import { flushSync } from "react-dom"
import { Button } from "@runbooks/ui/button"
import { ignoreHeldKey } from "../heldKey.ts"
import { lendFocus } from "../lendFocus.ts"
import { onMac } from "../palette/shortcut.ts"
import { makeStore } from "../store.ts"
import { bindFindShortcuts, type FindCommand, keepFindOnPage, onFindCommand } from "./commands.ts"
import { focusMatch, ifStillShown } from "./focusMatch.ts"
import {
  clearHighlights,
  FIND_IGNORE,
  findTextRanges,
  firstMatchInView,
  indexAtOrAfter,
  paintHighlights,
  scrollRangeIntoView,
} from "./matches.ts"

const RECOUNT_DELAY_MS = 150

const NOT_SEARCHED = "Some parts aren't searched, such as closed logs and form fields."

const WAITS_ATTRIBUTE = "data-find-bar-waits"

export const FIND_BAR_WAITS = { [WAITS_ATTRIBUTE]: "" } as const

function coveredByModal(bar: Element): boolean {
  if (bar.closest('[aria-hidden="true"], [inert]') === null) return false
  const dialog = document.activeElement?.closest('[role="dialog"], [role="alertdialog"]')
  return dialog != null && !dialog.hasAttribute(WAITS_ATTRIBUTE)
}

interface Found {
  readonly ranges: readonly Range[]
  readonly current: number
}

const NOTHING: Found = { ranges: [], current: -1 }

export function FindBar({
  words,
  onRow,
}: {
  /** What was last looked for, where it outlives the bar. */
  readonly words?: ReturnType<typeof makeStore<string>>
  /** Runs once the row is drawn or gone, before anything is painted or measured. */
  readonly onRow?: () => void
}) {
  const [open, setOpen] = useState(false)
  const [ownWords] = useState(() => makeStore(""))
  const { subscribe, get, set: setQuery } = words ?? ownWords
  const query = useSyncExternalStore(subscribe, get, get)
  const [shown, setShown] = useState({ count: 0, current: -1 })
  const bar = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const found = useRef<Found>(NOTHING)
  const returnFocus = useRef<HTMLElement | null>(null)

  const show = (next: Found) => {
    found.current = next
    paintHighlights(next.ranges, next.current)
    setShown({ count: next.ranges.length, current: next.current })
  }

  const search = (text: string, scroll: boolean) => {
    const anchor = found.current.ranges[found.current.current]
    const ranges = findTextRanges(document.body, text)
    const current = anchor === undefined ? firstMatchInView(ranges) : indexAtOrAfter(ranges, anchor)
    show({ ranges, current })
    const match = ranges[current]
    if (scroll && match !== undefined) scrollRangeIntoView(match)
  }

  const step = (delta: 1 | -1) => {
    const { ranges, current: from } = found.current
    if (ranges.length === 0) return
    const current =
      from < 0
        ? delta > 0
          ? 0
          : ranges.length - 1
        : (from + delta + ranges.length) % ranges.length
    show({ ranges, current })
    scrollRangeIntoView(ranges[current]!)
  }

  const dismiss = () => {
    setOpen(false)
    clearHighlights()
    found.current = NOTHING
    setShown({ count: 0, current: -1 })
    returnFocus.current = null
  }

  const close = () => {
    const hadFocus = bar.current?.contains(document.activeElement) === true
    const match = ifStillShown(found.current.ranges[found.current.current])
    const back = returnFocus.current
    // The row goes first: the page follows its height, which would undo a focus that scrolls.
    flushSync(dismiss)
    if (!hadFocus) return
    ignoreHeldKey()
    const placed =
      (match !== undefined && focusMatch(match)) || (back?.isConnected === true && lendFocus(back))
    if (placed) keepFindOnPage()
  }

  const openBar = (text: string | undefined) => {
    if (!open) {
      const active = document.activeElement
      returnFocus.current =
        active instanceof HTMLElement && active !== document.body ? active : null
    }
    flushSync(() => {
      setOpen(true)
      if (text !== undefined) setQuery(text)
    })
    const field = input.current
    if (field === null) return
    field.focus()
    field.select()
    if (document.activeElement !== field) {
      dismiss()
      return
    }
    const searched = text ?? (open ? undefined : query)
    if (searched !== undefined && searched.trim() !== "") search(searched, true)
  }

  const rowDrawn = useEffectEvent(() => onRow?.())
  useLayoutEffect(() => rowDrawn(), [open])

  const onCommand = useEffectEvent((command: FindCommand) => {
    if (command.action === "open") openBar(command.text)
    else if (!open) openBar(undefined)
    else step(command.action === "next" ? 1 : -1)
  })
  useEffect(() => onFindCommand((command) => onCommand(command)), [])
  useEffect(() => bindFindShortcuts(/Mac/i.test(navigator.userAgent)), [])

  const onModal = useEffectEvent(() => {
    if (bar.current !== null && coveredByModal(bar.current)) dismiss()
  })
  useEffect(() => {
    if (!open) return
    const observer = new MutationObserver(() => onModal())
    observer.observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-hidden", "inert"],
    })
    const focused = () => onModal()
    document.addEventListener("focusin", focused)
    return () => {
      observer.disconnect()
      document.removeEventListener("focusin", focused)
    }
  }, [open])

  const onPageChange = useEffectEvent(() => {
    if (query.trim() !== "") search(query, false)
  })
  useEffect(() => {
    if (!open) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const observer = new MutationObserver((mutations) => {
      if (timer !== undefined) return
      const own = bar.current
      if (own !== null && mutations.every((m) => own.contains(m.target))) return
      timer = setTimeout(() => {
        timer = undefined
        onPageChange()
      }, RECOUNT_DELAY_MS)
    })
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["class", "style", "hidden", "open", "inert"],
    })
    return () => {
      observer.disconnect()
      clearTimeout(timer)
    }
  }, [open])

  useEffect(() => clearHighlights, [])

  if (!open) return null

  const none = query.trim() !== "" && shown.count === 0
  const count = query.trim() === "" ? "" : `${shown.current + 1} of ${shown.count}`
  const [previous, next] = onMac() ? ["⇧↵", "↵"] : ["Shift+Enter", "Enter"]
  const keepFocus = (event: MouseEvent) => event.preventDefault()

  return (
    <div
      ref={bar}
      role="search"
      className="find-bar"
      {...FIND_IGNORE}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return
        event.preventDefault()
        close()
      }}
    >
      <Search aria-hidden="true" className="find-icon" />
      <input
        ref={input}
        type="text"
        aria-label="Find in runbook"
        placeholder="Find in runbook"
        value={query}
        spellCheck={false}
        autoComplete="off"
        className="find-input"
        onChange={(event) => {
          setQuery(event.target.value)
          search(event.target.value, true)
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return
          event.preventDefault()
          step(event.shiftKey ? -1 : 1)
        }}
      />
      <span
        role="status"
        className="find-status"
        data-none={none ? "" : undefined}
        title={none ? NOT_SEARCHED : undefined}
      >
        {none ? (
          <>
            Not found in this runbook<span className="find-none-more">. {NOT_SEARCHED}</span>
          </>
        ) : (
          count
        )}
      </span>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="find-step size-8"
        aria-label="Previous match"
        title={`Previous match (${previous})`}
        disabled={shown.count === 0}
        onMouseDown={keepFocus}
        onClick={() => step(-1)}
      >
        <ChevronUp aria-hidden="true" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="find-step size-8"
        aria-label="Next match"
        title={`Next match (${next})`}
        disabled={shown.count === 0}
        onMouseDown={keepFocus}
        onClick={() => step(1)}
      >
        <ChevronDown aria-hidden="true" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="find-step size-8"
        aria-label="Close find bar"
        title="Close (Esc)"
        onMouseDown={keepFocus}
        onClick={close}
      >
        <X aria-hidden="true" />
      </Button>
    </div>
  )
}
