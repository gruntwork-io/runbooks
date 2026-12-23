import { PanelLeftClose } from "lucide-react"
import {
  createContext,
  type KeyboardEvent,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import { FIND_IGNORE } from "../find/matches.ts"
import { useOpening } from "../following.ts"
import type { WindowCommands } from "../palette/windowCommands.ts"
import { contentsTip } from "./contentsMenu.tsx"
import { ContentsRows, type RowProps } from "./contentsRows.tsx"
import { rowIn, useKeptFocus } from "./keptFocus.ts"

const StopContext = createContext<string | undefined>(undefined)

function PanelRow({ onChoose, textValue, children, ...props }: RowProps) {
  const stop = useContext(StopContext)
  return (
    <li>
      <button
        {...props}
        type="button"
        tabIndex={props["data-key"] === stop ? 0 : -1}
        data-text={textValue}
        onClick={onChoose}
      >
        {children}
      </button>
    </li>
  )
}

const TYPING_MILLIS = 1_000

/** The row a person types toward. One letter, typed again, goes to the next row it starts. */
function typedRow(
  rows: ReadonlyArray<HTMLElement>,
  at: number,
  typed: string,
): HTMLElement | undefined {
  const [first = ""] = typed
  const needle = Array.from(typed).every((letter) => letter === first) ? first : typed
  const from = needle.length === 1 ? at + 1 : at
  return [...rows.slice(from), ...rows.slice(0, from)].find((row) =>
    row.dataset["text"]?.toLowerCase().startsWith(needle),
  )
}

/** Scrolls the list, and nothing around it, just enough to show the row. */
function showIn(list: HTMLElement, row: HTMLElement): void {
  const bottom = row.offsetTop + row.offsetHeight
  if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop
  else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight
}

export function ContentsPanel({
  commands,
  over,
  onHide,
  onGoneWithFocus,
}: {
  readonly commands: WindowCommands
  readonly over: boolean
  readonly onHide: () => void
  readonly onGoneWithFocus: () => void
}) {
  const { published, setContentsFoot } = commands
  const read = () => published.get().contents
  const contents = useSyncExternalStore(published.subscribe, read)
  const rows = contents?.rows
  const onMoved = contents?.onMoved
  const { known, late } = useOpening()
  const drawn = known || late
  const panel = useRef<HTMLElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const pointed = useRef(false)
  const typed = useRef({ text: "", at: 0 })
  const [here, setHere] = useState<string>()
  const [focused, setFocused] = useState<string>()
  const focusedRef = useKeptFocus(list, rows)

  const [reader] = useState(() => {
    let frame: number | undefined
    return {
      soon: () => {
        frame ??= requestAnimationFrame(() => {
          frame = undefined
          setHere(published.get().contents?.here())
        })
      },
      stop: () => {
        if (frame !== undefined) cancelAnimationFrame(frame)
        frame = undefined
      },
    }
  })
  useEffect(() => reader.stop, [reader])
  useEffect(() => onMoved?.(reader.soon), [onMoved, reader])
  useEffect(() => reader.soon(), [contents, reader])

  useLayoutEffect(() => {
    const box = list.current
    if (box === null || pointed.current || box.contains(box.ownerDocument.activeElement)) return
    const row = rowIn(box, here)
    if (row !== undefined) showIn(box, row)
  }, [here, drawn])

  const goneWithFocus = useRef(onGoneWithFocus)
  useLayoutEffect(() => {
    goneWithFocus.current = onGoneWithFocus
  })
  // Read as the panel goes: the browser drops the focus a moment later.
  useLayoutEffect(() => {
    const box = panel.current
    return () => {
      if (box?.contains(box.ownerDocument.activeElement) === true) goneWithFocus.current()
    }
  }, [])

  useEffect(() => {
    const pressed = ({ target }: PointerEvent) => {
      if (target instanceof Node && list.current?.contains(target) !== true)
        focusedRef.current = undefined
    }
    document.addEventListener("pointerdown", pressed, true)
    return () => document.removeEventListener("pointerdown", pressed, true)
  }, [focusedRef])

  const keys = rows?.map(({ key }) => key) ?? []
  const stop = [focused, here].find((key) => key !== undefined && keys.includes(key)) ?? keys[0]

  const moveBy = (event: KeyboardEvent<HTMLUListElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return
    const all = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-key]")]
    const at = all.findIndex((row) => row === event.target)
    if (at === -1) return
    const { key, timeStamp } = event
    const typing = timeStamp - typed.current.at < TYPING_MILLIS ? typed.current.text : ""
    const to = () => {
      if (key === "ArrowDown") return all[at + 1]
      if (key === "ArrowUp") return all[at - 1]
      if (key === "Home") return all[0]
      if (key === "End") return all.at(-1)
      typed.current = { text: typing + key.toLowerCase(), at: timeStamp }
      return typedRow(all, at, typed.current.text)
    }
    const moves = ["ArrowDown", "ArrowUp", "Home", "End"].includes(key)
    // A space with nothing typed presses the row.
    if (!moves && (key.length !== 1 || (key === " " && typing === ""))) return
    event.preventDefault()
    to()?.focus()
  }

  return (
    <nav
      ref={panel}
      className="contents-panel"
      data-over={over ? "" : undefined}
      aria-label="Contents"
      {...FIND_IGNORE}
    >
      <div className="contents-panel-header">
        <h2>Contents</h2>
        <button type="button" title={contentsTip(true)} aria-label="Hide contents" onClick={onHide}>
          <PanelLeftClose aria-hidden />
        </button>
      </div>
      <ul
        ref={list}
        className="contents-list"
        data-opening={drawn ? undefined : ""}
        onKeyDown={moveBy}
        onPointerEnter={() => {
          pointed.current = true
        }}
        onPointerLeave={() => {
          pointed.current = false
        }}
        onFocus={({ target }) => {
          const { key } = target.dataset
          if (key === undefined) return
          focusedRef.current = { key, keys }
          setFocused(key)
        }}
        onBlur={({ currentTarget, target, relatedTarget }) => {
          if (relatedTarget !== null && currentTarget.contains(relatedTarget)) return
          // Switching to another window blurs the row, and the page keeps its focus there.
          if (target.ownerDocument.activeElement === target) return
          if (relatedTarget !== null) focusedRef.current = undefined
          setFocused(undefined)
        }}
      >
        {drawn && rows !== undefined ? (
          <StopContext value={stop}>
            <ContentsRows rows={rows} here={here} row={PanelRow} />
          </StopContext>
        ) : null}
      </ul>
      <div ref={setContentsFoot} className="contents-foot" />
    </nav>
  )
}
