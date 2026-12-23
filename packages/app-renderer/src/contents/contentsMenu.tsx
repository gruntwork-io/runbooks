import { List } from "lucide-react"
import {
  type ReactElement,
  type RefObject,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from "react"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@runbooks/ui/dropdown-menu"
import { usePassesFocusOn } from "../headerFocus.ts"
import { ignoreHeldKey } from "../heldKey.ts"
import { lendFocus } from "../lendFocus.ts"
import { OVER_THE_PAGE } from "../nextStep.tsx"
import { shortcutOf, useShortcut } from "../palette/shortcut.ts"
import { type WindowCommands, WindowCommandsContext } from "../palette/windowCommands.ts"
import { Tipped } from "../progress.tsx"
import { ContentsRows, type RowProps } from "./contentsRows.tsx"
import { buttonAt, closeContents, type ContentsPlace, openContents, showContents } from "./open.ts"
import type { ContentsRow } from "./rows.ts"

export const contentsTip = (open: boolean): string =>
  `${open ? "Hide" : "Show"} contents (${shortcutOf("B")})`

/** The contents list under a button, which is its trigger. */
export function ContentsMenu({
  place,
  children,
}: {
  readonly place: ContentsPlace
  readonly children: ReactElement
}) {
  const commands = useContext(WindowCommandsContext)
  if (commands === undefined) return children
  return (
    <Menu commands={commands} place={place}>
      {children}
    </Menu>
  )
}

function Menu({
  commands,
  place,
  children,
}: {
  readonly commands: WindowCommands
  readonly place: ContentsPlace
  readonly children: ReactElement
}) {
  const store = commands.contentsMenu
  const open = useSyncExternalStore(store.subscribe, store.get).place === place
  useEffect(
    () => () => {
      if (store.get().place === place) closeContents(store)
    },
    [store, place],
  )
  const trigger = (
    <DropdownMenuTrigger asChild data-contents={place}>
      {children}
    </DropdownMenuTrigger>
  )
  return (
    <DropdownMenu
      modal={false}
      open={open}
      onOpenChange={(next) => {
        if (next) openContents(store, commands.published.get().contents, place)
        // Another button's press can have opened it there before this one hears of the press.
        else if (store.get().place === place) closeContents(store)
      }}
    >
      {place === "menu" ? (
        trigger
      ) : (
        // Beside its button while the list is open under it.
        <Tipped tip={contentsTip(open)} side={open ? "right" : "bottom"}>
          {trigger}
        </Tipped>
      )}
      <Listing commands={commands} place={place} />
    </DropdownMenu>
  )
}

const rowIn = (menu: HTMLElement, key: string | undefined): HTMLElement | undefined =>
  [...menu.querySelectorAll<HTMLElement>("[data-key]")].find((row) => row.dataset["key"] === key)

/** Centres the row once the menu has its height, which is set after it is placed. */
function centre(menu: HTMLElement, row: HTMLElement, frames = 10): void {
  requestAnimationFrame(() => {
    if (menu.scrollHeight > menu.clientHeight)
      menu.scrollTop = row.offsetTop - (menu.clientHeight - row.offsetHeight) / 2
    else if (frames > 0) centre(menu, row, frames - 1)
  })
}

interface Focused {
  readonly key: string
  readonly keys: ReadonlyArray<string>
}

/** A row that goes while it has the focus gives it to the nearest one above, or the first. */
function useKeptFocus(
  menu: RefObject<HTMLDivElement | null>,
  rows: ReadonlyArray<ContentsRow> | undefined,
): RefObject<Focused | undefined> {
  const focusedRef = useRef<Focused>(undefined)
  useLayoutEffect(() => {
    const box = menu.current
    const last = focusedRef.current
    if (box === null || last === undefined || rows === undefined) return
    const keys = rows.map(({ key }) => key)
    focusedRef.current = { key: last.key, keys }
    const active = box.ownerDocument.activeElement
    if (keys.includes(last.key) || (active !== box.ownerDocument.body && active !== box)) return
    const gone = last.keys.slice(0, last.keys.indexOf(last.key))
    const above = gone.reverse().find((key) => keys.includes(key))
    rowIn(box, above ?? keys[0])?.focus()
  }, [menu, rows])
  return focusedRef
}

function MenuRow({ onChoose, ...props }: RowProps) {
  const store = useContext(WindowCommandsContext)?.contentsMenu
  return (
    <DropdownMenuItem
      {...props}
      // A row that moves from under a still pointer would give the focus to the menu.
      onPointerLeave={(event) => event.preventDefault()}
      // The choice runs once the menu has closed, so the menu can't take the focus back.
      onSelect={() => store?.set({ ...store.get(), place: undefined, chosen: onChoose })}
    />
  )
}

function Listing({
  commands,
  place,
}: {
  readonly commands: WindowCommands
  readonly place: ContentsPlace
}) {
  const { published, contentsMenu } = commands
  const read = () => published.get().contents
  const contents = useSyncExternalStore(published.subscribe, read)
  const { here } = useSyncExternalStore(contentsMenu.subscribe, contentsMenu.get)
  const menu = useRef<HTMLDivElement>(null)
  const outside = useRef(false)
  const focusedRef = useKeptFocus(menu, contents?.rows)
  if (contents === undefined) return null
  const { rows } = contents
  return (
    <DropdownMenuContent
      ref={menu}
      className="contents-menu"
      aria-label="Contents"
      // Radix would name the menu by its button.
      aria-labelledby={undefined}
      align={place === "bar" ? "start" : "end"}
      collisionPadding={8}
      onEntryFocus={(event: Event) => {
        event.preventDefault()
        outside.current = false
        const box = menu.current
        if (box === null) return
        const row = rowIn(box, here) ?? box.querySelector<HTMLElement>("[data-key]")
        if (row === null) return
        row.focus({ preventScroll: true })
        centre(box, row)
      }}
      onFocusCapture={({ target }) => {
        const { key } = target.dataset
        if (key !== undefined) focusedRef.current = { key, keys: rows.map((row) => row.key) }
      }}
      onInteractOutside={(event) => {
        if (!event.defaultPrevented) outside.current = true
      }}
      onCloseAutoFocus={(event) => {
        event.preventDefault()
        focusedRef.current = undefined
        const state = contentsMenu.get()
        if (state.chosen !== undefined) {
          contentsMenu.set({ ...state, chosen: undefined })
          return state.chosen()
        }
        if (outside.current || state.place !== undefined) return
        if (state.from?.isConnected === true && lendFocus(state.from, state.ringed)) return
        const button =
          place === "menu"
            ? globalThis.document.querySelector<HTMLElement>(".header-menu")
            : buttonAt(place)
        if (button !== null) lendFocus(button, state.ringed)
      }}
    >
      <ContentsRows rows={rows} here={here} row={MenuRow} />
    </DropdownMenuContent>
  )
}

/** The header's Contents, where the count would be on a runbook with no steps and no chapter bar. */
export function HeaderContentsButton() {
  const commands = useContext(WindowCommandsContext)
  const wanted = () => {
    const contents = commands?.published.get().contents
    return contents !== undefined && !contents.rows.some((row) => row.kind === "chapter")
  }
  const shown = useSyncExternalStore(commands?.published.subscribe ?? NEVER, wanted)
  return shown ? <WordsButton /> : null
}

function WordsButton() {
  const button = usePassesFocusOn(".header-contents")
  return (
    <ContentsMenu place="header">
      <button
        ref={button}
        type="button"
        className="progress-count header-contents"
        aria-label="Contents"
      >
        <List aria-hidden />
        <span className="header-contents-word">Contents</span>
      </button>
    </ContentsMenu>
  )
}

export function HeaderContents({ children }: { readonly children: ReactElement }) {
  return <ContentsMenu place="header">{children}</ContentsMenu>
}

const NEVER = () => () => {}

/**
 * ⌘B, and where the list opens when neither button is drawn: over the Menu, which the Menu's own
 * press still reaches.
 */
export function ContentsShortcut() {
  const commands = useContext(WindowCommandsContext)
  useShortcut("B", () => {
    if (commands === undefined) return
    const { contentsMenu, published } = commands
    // A "b" still down after ⌘ came up would type into the list.
    ignoreHeldKey()
    if (contentsMenu.get().place !== undefined) closeContents(contentsMenu, true)
    else if (globalThis.document.querySelector(OVER_THE_PAGE) === null)
      showContents(contentsMenu, published.get().contents)
  })
  const listed = () => commands?.published.get().contents !== undefined
  const shown = useSyncExternalStore(commands?.published.subscribe ?? NEVER, listed)
  return shown ? (
    <ContentsMenu place="menu">
      <span className="contents-anchor" aria-hidden="true" />
    </ContentsMenu>
  ) : null
}
