import { List } from "lucide-react"
import {
  cloneElement,
  type ComponentProps,
  type KeyboardEvent,
  type ReactElement,
  useContext,
  useEffect,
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
import { rowIn, useKeptFocus } from "./keptFocus.ts"
import {
  buttonAt,
  closeContents,
  type ContentsPlace,
  toggleContents,
  useContentsPanel,
} from "./open.ts"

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
  const panel = useContentsPanel(commands.published)
  const shown = panel?.shown === true
  useEffect(
    () => () => {
      if (store.get().place === place) closeContents(store)
    },
    [store, place],
  )
  const trigger = (
    <DropdownMenuTrigger asChild data-contents={place}>
      {panel?.fits === true && place !== "menu"
        ? cloneElement(children as ReactElement<ComponentProps<"button">>, {
            "aria-haspopup": undefined,
            "aria-expanded": shown,
            // The down arrow opens, and never closes.
            onKeyDown: (event: KeyboardEvent) => {
              if (shown && event.key === "ArrowDown") event.preventDefault()
            },
          })
        : children}
    </DropdownMenuTrigger>
  )
  return (
    <DropdownMenu
      modal={false}
      open={open}
      onOpenChange={(next) => {
        if (next) toggleContents(commands, place)
        // Another button's press can have opened it there before this one hears of the press.
        else if (store.get().place === place) closeContents(store)
      }}
    >
      {place === "menu" ? (
        trigger
      ) : (
        // Beside its button while the list is open under it.
        <Tipped tip={contentsTip(open || shown)} side={open ? "right" : "bottom"}>
          {trigger}
        </Tipped>
      )}
      <Listing commands={commands} place={place} />
    </DropdownMenu>
  )
}

/** Centres the row once the menu has its height, which is set after it is placed. */
function centre(menu: HTMLElement, row: HTMLElement, frames = 10): void {
  requestAnimationFrame(() => {
    if (menu.scrollHeight > menu.clientHeight)
      menu.scrollTop = row.offsetTop - (menu.clientHeight - row.offsetHeight) / 2
    else if (frames > 0) centre(menu, row, frames - 1)
  })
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
        // The panel came back and took the menu's place, and the focus with it.
        if (published.get().contentsPanel?.shown === true) return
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
    const { contentsMenu } = commands
    // A "b" still down after ⌘ came up would type into the list.
    ignoreHeldKey()
    if (
      contentsMenu.get().place !== undefined ||
      globalThis.document.querySelector(OVER_THE_PAGE) === null
    )
      toggleContents(commands)
  })
  const listed = () => commands?.published.get().contents !== undefined
  const shown = useSyncExternalStore(commands?.published.subscribe ?? NEVER, listed)
  return shown ? (
    <ContentsMenu place="menu">
      <span className="contents-anchor" aria-hidden="true" />
    </ContentsMenu>
  ) : null
}
