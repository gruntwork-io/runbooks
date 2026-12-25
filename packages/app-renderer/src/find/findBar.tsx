import { ChevronDown, ChevronUp, Search, X } from "lucide-react"
import {
  type MouseEvent,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import { flushSync } from "react-dom"
import { Button } from "@runbooks/ui/button"
import { KEEPS_FOCUS, openerLeft, openersOf } from "@runbooks/ui/openers"
import { type Said, StatusRegion } from "../announced.tsx"
import { liesOverThePage } from "../contents/open.ts"
import { useUserScrolls } from "../files/userScrolls.ts"
import { OpeningContext } from "../following.ts"
import { ignoreHeldKey } from "../heldKey.ts"
import { onJumped } from "../jumps.ts"
import { onMac } from "../palette/shortcut.ts"
import { ScriptText } from "../scriptText.tsx"
import { makeStore } from "../store.ts"
import { bindFindShortcuts, type FindCommand, keepFindOnPage, onFindCommand } from "./commands.ts"
import { type Finding, makeFinder } from "./finder.ts"
import { focusOnClosing } from "./focusMatch.ts"
import { clearHighlights, FIND_IGNORE, type Match } from "./matches.ts"
import { placeOfMatch, searchPage } from "./onPage.ts"
import { runbookPage } from "./whereYouAre.ts"

const RECOUNT_DELAY_MS = 150

const NOT_SEARCHED = "Some parts aren't searched, such as closed logs and form fields."

const WAITS_ATTRIBUTE = "data-find-bar-waits"

export const FIND_BAR_WAITS = { [WAITS_ATTRIBUTE]: "" } as const

function coveredByModal(bar: Element): boolean {
  if (bar.closest('[aria-hidden="true"], [inert]') === null) return false
  const dialog = document.activeElement?.closest('[role="dialog"], [role="alertdialog"]')
  return dialog != null && !dialog.hasAttribute(WAITS_ATTRIBUTE)
}

interface Counted {
  readonly count: number
  readonly current: number
  /** The chapter's title, or Files. */
  readonly where: string | undefined
}

const NOTHING: Counted = { count: 0, current: -1, where: undefined }

function counted({ matches, current }: Finding<Match>): Counted {
  const match = matches[current]
  return { count: matches.length, current, where: match && placeOfMatch(match) }
}

function wordsOf(found: Finding<Match>): string {
  const { count, current, where } = counted(found)
  if (count === 0) return `Not found in this runbook. ${NOT_SEARCHED}`
  const said = `${current + 1} of ${count}`
  return where === undefined ? said : `${said}, ${where}`
}

function after(milliseconds: number, then: () => void): () => void {
  const timer = setTimeout(then, milliseconds)
  return () => clearTimeout(timer)
}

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
  const opening = useContext(OpeningContext)
  const [ownWords] = useState(() => makeStore(""))
  const { subscribe, get, set: setQuery } = words ?? ownWords
  const query = useSyncExternalStore(subscribe, get, get)
  const [shown, setShown] = useState(NOTHING)
  const [said, setSaid] = useState<Said | undefined>(undefined)
  const [scroller, setScroller] = useState<HTMLElement | null>(null)
  const bar = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const returnFocus = useRef<ReadonlyArray<Element>>([])
  // An Enter that went down before the field had the focus steps through nothing.
  const enterDown = useRef(false)
  const [{ page, finder }] = useState(() => {
    const searched = searchPage()
    const made = makeFinder<Match>({
      page: searched,
      draw: (found, typed) => {
        searched.paint(found, typed)
        setShown(counted(found))
      },
      say: (found) => setSaid(found && { words: wordsOf(found) }),
      after,
    })
    return { page: searched, finder: made }
  })

  const forget = () => {
    finder.stop()
    clearHighlights()
    setShown(NOTHING)
    setSaid(undefined)
    returnFocus.current = []
  }

  const dismiss = () => {
    setOpen(false)
    forget()
  }

  const close = () => {
    const hadFocus = bar.current?.contains(document.activeElement) === true
    const back = openerLeft(returnFocus.current)
    // The row goes first: the page follows its height, which would undo a scroll or a focus.
    flushSync(() => setOpen(false))
    const { match, arrived } = finder.close()
    forget()
    if (hadFocus) {
      ignoreHeldKey()
      if (focusOnClosing(match, arrived, back)) keepFindOnPage()
    }
    page.closedOn(match)
  }

  /** `goes` is for what asks for a match, not only for the bar. */
  const openBar = (text: string | undefined, goes: boolean) => {
    if (!open) {
      const active = document.activeElement
      returnFocus.current = active === null || active === document.body ? [] : openersOf(active)
      page.opening()
    }
    flushSync(() => {
      // A field that isn't drawn can't take the focus.
      opening.ask()
      setOpen(true)
      setScroller(runbookPage())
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
    if (!open) page.look()
    const searched = text ?? (open ? undefined : query)
    if (searched !== undefined && searched.trim() !== "") finder.open(searched, goes)
  }

  const rowDrawn = useEffectEvent(() => onRow?.())
  useLayoutEffect(() => rowDrawn(), [open])

  const onCommand = useEffectEvent((command: FindCommand) => {
    if (command.action === "open") openBar(command.text, command.text !== undefined)
    else if (!open) openBar(undefined, true)
    else {
      if (shown.count > 0 && liesOverThePage()) input.current?.focus()
      finder.step(command.action === "next" ? 1 : -1)
    }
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

  const onPageChange = useEffectEvent(() => finder.changed())
  const onMove = useEffectEvent(() => {
    const moved = page.wentElsewhere()
    if (moved !== undefined) finder.moved(moved.toAnotherChapter)
  })
  useEffect(() => {
    if (!open) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const observer = new MutationObserver((mutations) => {
      const own = bar.current
      if (own !== null && mutations.every((m) => own.contains(m.target))) return
      onMove()
      timer ??= setTimeout(() => {
        timer = undefined
        onPageChange()
      }, RECOUNT_DELAY_MS)
    })
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["class", "style", "hidden", "open", "inert", "data-narrow", "data-files"],
    })
    return () => {
      observer.disconnect()
      clearTimeout(timer)
    }
  }, [open])

  useUserScrolls(open ? scroller : null, () => finder.moved(false))
  useEffect(() => (open ? onJumped(() => finder.moved(false)) : undefined), [open, finder])

  useEffect(
    () => () => {
      finder.stop()
      clearHighlights()
    },
    [finder],
  )

  if (!open) return null

  const none = query.trim() !== "" && shown.count === 0
  const [previous, next] = onMac() ? ["⇧↵", "↵"] : ["Shift+Enter", "Enter"]
  const keepFocus = (event: MouseEvent) => event.preventDefault()

  return (
    <div
      ref={bar}
      role="search"
      className="find-bar"
      {...FIND_IGNORE}
      {...KEEPS_FOCUS}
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
          finder.type(event.target.value)
        }}
        onFocus={() => {
          enterDown.current = false
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return
          event.preventDefault()
          if (!event.repeat) enterDown.current = true
          if (enterDown.current) finder.step(event.shiftKey ? -1 : 1)
        }}
      />
      <span
        className="find-status"
        data-testid="find-status"
        data-none={none ? "" : undefined}
        title={none ? NOT_SEARCHED : undefined}
      >
        {none ? (
          <>
            Not found in this runbook
            <span className="find-none-more" data-testid="find-none-more">
              . {NOT_SEARCHED}
            </span>
          </>
        ) : query.trim() === "" ? null : (
          <>
            <span className="find-count">{`${shown.current + 1} of ${shown.count}`}</span>
            {shown.where === undefined ? null : (
              <span className="find-where" title={shown.where}>
                <span className="find-dot"> · </span>
                <ScriptText text={shown.where} oneLine />
              </span>
            )}
          </>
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
        onClick={() => finder.step(-1)}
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
        onClick={() => finder.step(1)}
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
      <StatusRegion said={said} />
    </div>
  )
}
