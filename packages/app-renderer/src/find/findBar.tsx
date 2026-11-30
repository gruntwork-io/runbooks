/**
 * The find bar: find in page, as today's app has it
 * (web/src/components/layout/FindBar.tsx).
 *
 * - Find… (Cmd/Ctrl+F, or `find` and `findInPage` in commands.ts) opens it,
 *   or puts focus back in its input, with its text selected. It keeps its
 *   query for the next Find…, as a browser's does.
 * - Every key typed searches the page as it is drawn (matches.ts), and the
 *   bar says where the current match is ("2 of 3") or that there is none.
 *   A new search starts at the first match in view; one typed onto a
 *   current match carries on from it.
 * - Enter and Shift+Enter, its buttons, and Find Next and Find Previous
 *   (Cmd/Ctrl+G, Shift+Cmd/Ctrl+G) step through the matches, round from
 *   the last to the first, and bring each into view. Focus stays in the
 *   input.
 * - As the page changes (a log grows, a block opens) it counts again, on
 *   the current match, without scrolling.
 * - Escape or its close button closes it, takes the highlights away, and
 *   gives focus back to what had it.
 * - A modal dialog over the page, such as maximized logs, closes it, as
 *   the bar would sit unusable behind it; one marked FIND_BAR_WAITS, such
 *   as the command palette, does not.
 *
 * It floats at the top right of the runbook's pane, over the page, so a
 * match under it counts as out of view.
 */
import { ChevronDown, ChevronUp, X } from "lucide-react"
import { type MouseEvent, useEffect, useEffectEvent, useRef, useState } from "react"
import { flushSync } from "react-dom"
import { Button } from "@runbooks/ui/button"
import { bindFindShortcuts, type FindCommand, onFindCommand } from "./commands.ts"
import {
  clearHighlights,
  FIND_IGNORE,
  findTextRanges,
  firstMatchInView,
  indexAtOrAfter,
  paintHighlights,
  scrollRangeIntoView,
} from "./matches.ts"

/** How long a change to the page waits before the matches are counted again. */
const RECOUNT_DELAY_MS = 150

const WAITS_ATTRIBUTE = "data-find-bar-waits"

/**
 * Props that mark a modal dialog the find bar waits out rather than closes
 * for: one gone again in a moment, such as the command palette, which can
 * itself open the bar, and shouldn't take its matches on the way.
 */
export const FIND_BAR_WAITS = { [WAITS_ATTRIBUTE]: "" } as const

/**
 * Whether a modal dialog has taken over the page: focus is in a dialog,
 * and the rest of the page, `bar` with it, is hidden from assistive
 * technology or inert. A popover is a dialog that hides nothing, and a menu
 * hides the page but is not a dialog, so neither counts, nor does a dialog
 * marked FIND_BAR_WAITS.
 */
function coveredByModal(bar: Element): boolean {
  if (bar.closest('[aria-hidden="true"], [inert]') === null) return false
  const dialog = document.activeElement?.closest('[role="dialog"], [role="alertdialog"]')
  return dialog != null && !dialog.hasAttribute(WAITS_ATTRIBUTE)
}

/** The matches the bar paints, and the current one's index: -1 for none. */
interface Found {
  readonly ranges: readonly Range[]
  readonly current: number
}

const NOTHING: Found = { ranges: [], current: -1 }

export function FindBar() {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [shown, setShown] = useState({ count: 0, current: -1 })
  const bar = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  // Ranges are the page's live objects, so they stay out of state.
  const found = useRef<Found>(NOTHING)
  // What had focus before the bar opened, to give it back when it closes.
  const returnFocus = useRef<HTMLElement | null>(null)

  const show = (next: Found) => {
    found.current = next
    paintHighlights(next.ranges, next.current)
    setShown({ count: next.ranges.length, current: next.current })
  }

  /**
   * Searches the page for `text`, on the current match or the next after
   * it, else from the first match in view. `scroll` brings that match into
   * view, which a recount doesn't, so a growing log doesn't move the page.
   */
  const search = (text: string, scroll: boolean) => {
    const anchor = found.current.ranges[found.current.current]
    const ranges = findTextRanges(document.body, text)
    const obstruction = bar.current?.getBoundingClientRect()
    const current =
      anchor === undefined ? firstMatchInView(ranges, obstruction) : indexAtOrAfter(ranges, anchor)
    show({ ranges, current })
    const match = ranges[current]
    if (scroll && match !== undefined) scrollRangeIntoView(match, obstruction)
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
    // `current` is an index into the ranges, which are not empty.
    scrollRangeIntoView(ranges[current]!, bar.current?.getBoundingClientRect())
  }

  const close = () => {
    setOpen(false)
    clearHighlights()
    found.current = NOTHING
    setShown({ count: 0, current: -1 })
    const back = returnFocus.current
    returnFocus.current = null
    // Only while focus is in the bar: the person may have clicked into the page since.
    if (back?.isConnected && bar.current?.contains(document.activeElement)) {
      back.focus({ preventScroll: true })
    }
  }

  /** Opens the bar, or focuses it again, and searches `text`, or the kept query when it opens. */
  const openBar = (text: string | undefined) => {
    if (!open) {
      const active = document.activeElement
      returnFocus.current =
        active instanceof HTMLElement && active !== document.body ? active : null
    }
    // Drawn now, so it can take focus and stand in the way of matches.
    flushSync(() => {
      setOpen(true)
      if (text !== undefined) setQuery(text)
    })
    const field = input.current
    if (field === null) return
    field.focus()
    field.select()
    // A modal dialog keeps focus inside itself, and the bar would sit
    // unusable behind it. (Maximized logs take Find… for their own search.)
    if (document.activeElement !== field) {
      close()
      return
    }
    const searched = text ?? (open ? undefined : query)
    if (searched !== undefined && searched.trim() !== "") search(searched, true)
  }

  const onCommand = useEffectEvent((command: FindCommand) => {
    if (command.action === "open") openBar(command.text)
    else if (!open) openBar(undefined)
    else step(command.action === "next" ? 1 : -1)
  })
  useEffect(() => onFindCommand((command) => onCommand(command)), [])
  useEffect(() => bindFindShortcuts(/Mac/i.test(navigator.userAgent)), [])

  // Close when a modal dialog opens over the open bar. A modal can hide the
  // page before or after it takes focus, so both are watched.
  const onModal = useEffectEvent(() => {
    if (bar.current !== null && coveredByModal(bar.current)) close()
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

  // Count again as the page changes while the bar is open.
  const onPageChange = useEffectEvent(() => {
    if (query.trim() !== "") search(query, false)
  })
  useEffect(() => {
    if (!open) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const observer = new MutationObserver((mutations) => {
      if (timer !== undefined) return
      // The bar's own count changing is not a change to the page.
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

  const status =
    query.trim() === ""
      ? ""
      : shown.count === 0
        ? "No results"
        : `${shown.current + 1} of ${shown.count}`
  // A click on a button leaves focus in the input, so typing carries on.
  const keepFocus = (event: MouseEvent) => event.preventDefault()

  return (
    <div
      ref={bar}
      role="search"
      className="find-bar"
      {...FIND_IGNORE}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return
        event.preventDefault()
        close()
      }}
    >
      <input
        ref={input}
        type="text"
        aria-label="Find in page"
        placeholder="Find in page"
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
      <span role="status" className="find-status">
        {status}
      </span>
      <div className="find-divider" />
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="find-step"
        aria-label="Previous match"
        title="Previous match (Shift+Enter)"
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
        className="find-step"
        aria-label="Next match"
        title="Next match (Enter)"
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
        className="find-step"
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
