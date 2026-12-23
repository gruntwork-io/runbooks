import { defaultFilter } from "cmdk"
import { CheckIcon, type LucideIcon } from "lucide-react"
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import {
  CommandDialog,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from "@runbooks/ui/command"
import { FIND_BAR_WAITS } from "../find/findBar.tsx"
import { FIND_IGNORE } from "../find/matches.ts"
import { ignoreHeldKey, sendKey } from "../heldKey.ts"
import { type Choices, COMMAND_GROUPS, type PaletteCommand, type Search } from "./commands.ts"
import { makeStore } from "../store.ts"
import type { WindowCommands } from "./windowCommands.ts"

export function CommandPalette({ commands }: { readonly commands: WindowCommands }) {
  const open = useSyncExternalStore(commands.palette.subscribe, commands.palette.get)
  const [openings, setOpenings] = useState({ open, count: 0 })
  if (openings.open !== open) setOpenings({ open, count: openings.count + (open ? 1 : 0) })
  const pressRevealed = useRef(false)
  const [chosen] = useState(() => makeStore<(() => void) | undefined>(undefined))
  return (
    <CommandDialog
      key={openings.count}
      open={open}
      onClose={() => commands.setPalette(false)}
      onClosed={() => {
        const then = chosen.get()
        chosen.set(undefined)
        then?.()
      }}
      backdrop="palette-backdrop"
      showCloseButton={false}
      shouldFilter={false}
      onKeyDownCapture={(event) => revealBeforeRunning(event, pressRevealed)}
      onMouseDown={(event) => {
        if (!(event.target instanceof HTMLInputElement)) event.preventDefault()
      }}
      {...FIND_IGNORE}
      {...FIND_BAR_WAITS}
    >
      <PaletteBody commands={commands} chosen={chosen} />
    </CommandDialog>
  )
}

// cmdk runs the highlighted row on Enter even when the list is scrolled away from it.
function revealBeforeRunning(event: KeyboardEvent<HTMLElement>, pressRevealed: RefObject<boolean>) {
  if (event.key !== "Enter" || event.nativeEvent.isComposing) return
  if (!event.repeat) pressRevealed.current = false
  else if (pressRevealed.current) {
    event.preventDefault()
    event.stopPropagation()
    return
  }
  const list = event.currentTarget.querySelector("[cmdk-list]")
  const row = list?.querySelector(HIGHLIGHTED)
  if (!list || !row) return
  const shown = list.getBoundingClientRect()
  const { top, bottom } = row.getBoundingClientRect()
  if (top >= shown.top && bottom <= shown.bottom) return
  const from = list.scrollTop
  row.scrollIntoView({ block: "nearest" })
  // A row taller than the list is never wholly shown, so it runs once there is nowhere to scroll.
  if (list.scrollTop === from) return
  pressRevealed.current = true
  event.preventDefault()
  event.stopPropagation()
}

const HIGHLIGHTED = '[cmdk-item][aria-selected="true"]'

// Letters scattered through a row score lower, as can whole words typed without its punctuation.
const MIN_SCORE = 0.05

interface Row {
  readonly key: string
  readonly icon: LucideIcon
  readonly content: ReactNode
  /** The row's name, where its drawn parts don't read as one. */
  readonly name?: string
  readonly trailing?: ReactNode
  readonly disabled?: boolean
  readonly depth?: number
  readonly select: () => void
}

interface Group {
  readonly heading: string | undefined
  readonly rows: ReadonlyArray<Row>
  readonly best: number
}

function rank<T>(
  entries: ReadonlyArray<T>,
  search: string,
  key: (entry: T) => { readonly value: string; readonly keywords?: ReadonlyArray<string> },
): { readonly entries: ReadonlyArray<T>; readonly best: number } {
  if (search === "") return { entries, best: 1 }
  const words = search.toLowerCase().split(/\s+/)
  const scored = entries
    .map((entry) => {
      const { value, keywords = [] } = key(entry)
      const texts = [value, ...keywords].map((text) => text.toLowerCase())
      const hasWords = words.every((word) => texts.some((text) => text.includes(word)))
      return { entry, score: defaultFilter(value, search, [...keywords]), hasWords }
    })
    .filter(({ score, hasWords }) => score >= MIN_SCORE || (hasWords && score > 0))
    .sort((a, b) => b.score - a.score)
  return { entries: scored.map(({ entry }) => entry), best: scored[0]?.score ?? 0 }
}

const Current = () => (
  <>
    <CheckIcon className="ml-auto" />
    <span className="sr-only">current</span>
  </>
)

const prefixOf = (list: Choices): string => list.label.replace(/…$/, "")

function PaletteBody({
  commands,
  chosen,
}: {
  readonly commands: WindowCommands
  readonly chosen: ReturnType<typeof makeStore<(() => void) | undefined>>
}) {
  const settings = useSyncExternalStore(commands.settings.subscribe, commands.settings.get)
  const published = useSyncExternalStore(commands.published.subscribe, commands.published.get)
  const zoomPercent = useSyncExternalStore(commands.zoomPercent.subscribe, commands.zoomPercent.get)
  const [listing, setListing] = useState<string | undefined>(undefined)
  const [query, setQuery] = useState("")
  const all = commands.commands({ ...commands.now(), settings, zoomPercent, ...published })
  const search = query.trim()
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const list = listRef.current
    const field = inputRef.current
    if (list === null || field === null) return
    const attribute = "aria-activedescendant"
    const name = () => {
      const row = list.querySelector(HIGHLIGHTED)
      if (row === null) field.removeAttribute(attribute)
      // Writing the id it holds would be observed again, without end.
      else if (field.getAttribute(attribute) !== row.id) field.setAttribute(attribute, row.id)
    }
    const drawn = new MutationObserver(name)
    drawn.observe(list, { subtree: true, childList: true, attributeFilter: ["aria-selected"] })
    drawn.observe(field, { attributeFilter: [attribute] })
    name()
    return () => drawn.disconnect()
  }, [])

  // cmdk can leave no row highlighted. From the input, window listeners don't read it as scrolling.
  useEffect(() => {
    if (listRef.current?.querySelector(HIGHLIGHTED)) return
    if (inputRef.current !== null) sendKey(inputRef.current, "Home")
  })

  // A frame later, after cmdk's own scrolling.
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const element = listRef.current
      if (element === null) return
      element.scrollTop = 0
      element.querySelector(HIGHLIGHTED)?.scrollIntoView({ block: "nearest" })
    })
    return () => cancelAnimationFrame(frame)
  }, [query, listing])

  const closeThen = (action: () => void) => {
    ignoreHeldKey()
    // Run sooner, the palette would take the focus back from what the command gave it.
    chosen.set(action)
    commands.setPalette(false)
  }

  const lists = all.filter((command): command is Choices => command._tag === "Choices")
  const list = lists.find((each) => each.id === listing)

  const choiceRows = (of: Choices, typed: boolean) => {
    const ranked = rank(of.choices, search, (choice) => ({
      value: typed ? `${choice.label} (${of.noun})` : choice.label,
    }))
    const rows = ranked.entries.map((choice): Row =>
      typed
        ? {
            key: `${of.id}:${choice.key}`,
            icon: of.icon,
            content: (
              <>
                <span className="text-muted-foreground">{prefixOf(of)} › </span>
                <span>{choice.label}</span>
              </>
            ),
            select: () => closeThen(choice.run),
          }
        : {
            key: `${of.id}:${choice.key}`,
            icon: of.icon,
            content: <span>{choice.label}</span>,
            trailing: choice.current === true ? <Current /> : undefined,
            depth: choice.depth,
            select: () => closeThen(choice.run),
          },
    )
    return { rows, best: ranked.best }
  }

  const rowOf = (command: Exclude<PaletteCommand, Search>): Row =>
    command._tag === "Action"
      ? {
          key: command.id,
          icon: command.icon,
          content: <span>{command.label}</span>,
          trailing:
            command.current === true ? (
              <Current />
            ) : command.shortcut !== undefined ? (
              <CommandShortcut>{command.shortcut}</CommandShortcut>
            ) : command.hint !== undefined ? (
              <span className="ml-auto text-xs text-muted-foreground">{command.hint}</span>
            ) : undefined,
          disabled: command.disabled === true,
          select: () => closeThen(command.fromPalette ?? command.run),
        }
      : {
          key: command.id,
          icon: command.icon,
          content: <span>{command.label}</span>,
          trailing: <span className="ml-auto text-xs text-muted-foreground">{command.count}</span>,
          select: () => {
            setQuery("")
            setListing(command.id)
          },
        }

  const groups: Group[] = COMMAND_GROUPS.map((group) => {
    const ranked = rank(
      all.filter(
        (command): command is Exclude<PaletteCommand, Search> =>
          command._tag !== "Search" &&
          command.group === group &&
          !(command._tag === "Action" && command.unlisted === true),
      ),
      search,
      (command) => ({ value: command.label, keywords: command.keywords ?? [] }),
    )
    return { heading: group, rows: ranked.entries.map(rowOf), best: ranked.best }
  })
  if (search !== "") {
    for (const each of lists) groups.push({ heading: each.heading, ...choiceRows(each, true) })
    groups.sort((a, b) => b.best - a.best)
  }
  const shownGroups = groups.filter(({ rows }) => rows.length > 0)
  const searchRows =
    search === ""
      ? []
      : all
          .filter((command): command is Search => command._tag === "Search")
          .map((command): Row => ({
            key: command.id,
            icon: command.icon,
            name: `${command.before} "${search}" ${command.after}`,
            content: (
              <span className="flex min-w-0 whitespace-pre">
                <span className="text-muted-foreground">{command.before} </span>"
                <span className="truncate">{search}</span>"
                <span className="text-muted-foreground"> {command.after}</span>
              </span>
            ),
            select: () => closeThen(() => command.run(search)),
          }))

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (list !== undefined && event.key === "Backspace" && query === "") {
      event.preventDefault()
      setListing(undefined)
    }
  }

  const listRows = list === undefined ? [] : choiceRows(list, false).rows
  return (
    <>
      <CommandInput
        ref={inputRef}
        placeholder={list?.label ?? "Type a command or search…"}
        value={query}
        onValueChange={setQuery}
        onKeyDown={onKeyDown}
      />
      <CommandList ref={listRef}>
        {list === undefined ? (
          <>
            {shownGroups.length === 0 && searchRows.length === 0 ? (
              <Empty>No matching commands.</Empty>
            ) : null}
            {shownGroups.map((group) => (
              <CommandGroup key={group.heading} heading={group.heading}>
                {group.rows.map(drawRow)}
              </CommandGroup>
            ))}
            {searchRows.length > 0 ? <CommandGroup>{searchRows.map(drawRow)}</CommandGroup> : null}
          </>
        ) : (
          <>
            {listRows.length === 0 ? <Empty>{list.empty}</Empty> : null}
            <CommandGroup heading={list.heading}>{listRows.map(drawRow)}</CommandGroup>
          </>
        )}
      </CommandList>
      <div className="palette-keys">
        <Key keys="↑↓">Navigate</Key>
        <Key keys="↵">{list === undefined ? "Run" : list.verb}</Key>
        {list === undefined ? null : <Key keys="⌫">Back</Key>}
        <Key keys="Esc">Close</Key>
      </div>
    </>
  )
}

function drawRow(row: Row) {
  const Icon = row.icon
  return (
    <CommandItem
      key={row.key}
      value={row.key}
      aria-label={row.name}
      disabled={row.disabled ?? false}
      onSelect={row.select}
      style={row.depth === undefined ? undefined : { paddingLeft: `${0.5 + row.depth}rem` }}
    >
      <Icon />
      {row.content}
      {row.trailing}
    </CommandItem>
  )
}

function Empty({ children }: { readonly children: ReactNode }) {
  return <div className="py-6 text-center text-sm">{children}</div>
}

function Key({ keys, children }: { readonly keys: string; readonly children: ReactNode }) {
  return (
    <span className="palette-key">
      <kbd>{keys}</kbd>
      {children}
    </span>
  )
}
