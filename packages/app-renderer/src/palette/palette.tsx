/**
 * The command palette, as today's app draws it (CommandPalette.tsx): a
 * dialog with a search box over the window's commands (`commands.ts`), in
 * their groups. Typing ranks them with cmdk's own fuzzy scoring, the best
 * group first, and shows each choice of a list that matches, as "Jump to
 * section › Verify". A search command (`Search`) is the last row while
 * something is typed, whatever the rest score.
 *
 * Enter runs the selected command: an action as the palette closes, a
 * list in the palette's place, whose Backspace on an empty search goes
 * back. Escape, or a click on the backdrop, closes it, and the focus goes
 * back to what had it. It starts afresh each time it opens.
 *
 * The dialog is not modal: a modal one locks the page's scroll with a
 * `<style>` element, which the CSP refuses, as the form's popover says
 * (formView.tsx). A backdrop dims the page as today's overlay does, and
 * takes the click that closes it.
 */
import { defaultFilter } from "cmdk"
import { CheckIcon, type LucideIcon } from "lucide-react"
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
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
import { type Choices, COMMAND_GROUPS, type PaletteCommand, type Search } from "./commands.ts"
import type { WindowCommands } from "./windowCommands.ts"

export function CommandPalette({ commands }: { readonly commands: WindowCommands }) {
  const open = useSyncExternalStore(commands.palette.subscribe, commands.palette.get)
  // Each opening is a dialog of its own. The dialog stays in the page as it
  // fades out, so one opened again before then would keep the list and the
  // search it closed on; the closing one goes at once instead.
  const [openings, setOpenings] = useState({ open, count: 0 })
  if (openings.open !== open) setOpenings({ open, count: openings.count + (open ? 1 : 0) })
  return (
    <>
      {open ? <div aria-hidden className="palette-backdrop" /> : null}
      <CommandDialog
        key={openings.count}
        modal={false}
        open={open}
        onOpenChange={commands.setPalette}
        showCloseButton={false}
        shouldFilter={false}
        // A modal dialog to assistive technology, as the backdrop makes it
        // one to the eye: Radix says so only of a modal one. Find in page
        // neither searches its rows nor closes its bar for it, as today's.
        contentProps={{ "aria-modal": true, ...FIND_IGNORE, ...FIND_BAR_WAITS }}
      >
        <PaletteBody commands={commands} />
      </CommandDialog>
    </>
  )
}

/** A row of the palette's list. */
interface Row {
  /** Unique in the list: cmdk's value for it. */
  readonly key: string
  readonly icon: LucideIcon
  readonly content: ReactNode
  readonly trailing?: ReactNode
  readonly disabled?: boolean
  readonly depth?: number
  readonly select: () => void
}

interface Group {
  readonly heading: string | undefined
  readonly rows: ReadonlyArray<Row>
  /** The score of its best match: 1 with nothing typed. */
  readonly best: number
}

/**
 * `entries` matching `search`, best first, with cmdk's own scoring, and
 * the best score. With nothing typed, every entry, in order. The palette
 * ranks rather than cmdk, so the search row stays last.
 */
function rank<T>(
  entries: ReadonlyArray<T>,
  search: string,
  key: (entry: T) => { readonly value: string; readonly keywords?: ReadonlyArray<string> },
): { readonly entries: ReadonlyArray<T>; readonly best: number } {
  if (search === "") return { entries, best: 1 }
  const scored = entries
    .map((entry) => {
      const { value, keywords = [] } = key(entry)
      return { entry, score: defaultFilter(value, search, [...keywords]) }
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
  return { entries: scored.map(({ entry }) => entry), best: scored[0]?.score ?? 0 }
}

const Current = () => (
  <>
    <CheckIcon className="ml-auto" />
    <span className="sr-only">current</span>
  </>
)

/** The words a typed search's row for a choice of `list` starts with, as "Jump to section". */
const prefixOf = (list: Choices): string => list.label.replace(/…$/, "")

/**
 * Gives the focus back to what had it as the palette opened, once the
 * palette has gone, unless something else has taken it, as a command that
 * focuses: the dialog, not modal, gives none back itself, where today's
 * did. React runs the cleanup once the content has left the page, which
 * leaves the focus on the body, so the check sees where the focus ends.
 * Without scrolling to it, as Radix's own return does: a jump's scroll
 * stands.
 */
function useFocusBack(): void {
  const [opener] = useState(() => globalThis.document.activeElement)
  useEffect(
    () => () => {
      const { activeElement, body } = globalThis.document
      if (opener instanceof HTMLElement && (activeElement === null || activeElement === body))
        opener.focus({ preventScroll: true })
    },
    [opener],
  )
}

/** Inside the dialog, which unmounts it as it closes: the list and the search start afresh each time it opens. */
function PaletteBody({ commands }: { readonly commands: WindowCommands }) {
  useFocusBack()
  const settings = useSyncExternalStore(commands.settings.subscribe, commands.settings.get)
  const published = useSyncExternalStore(commands.published.subscribe, commands.published.get)
  const [listing, setListing] = useState<string | undefined>(undefined)
  const [query, setQuery] = useState("")
  const all = commands.commands({ ...commands.now(), settings, ...published })
  const search = query.trim()

  /**
   * Closes, then runs `action`. What the action focuses keeps the focus:
   * the focus goes back only to a page that has lost it (`useFocusBack`).
   */
  const closeThen = (action: () => void) => {
    commands.setPalette(false)
    action()
  }

  const lists = all.filter((command): command is Choices => command._tag === "Choices")
  // A list that is gone, as when its runbook closed, goes back to the commands.
  const list = lists.find((each) => each.id === listing)

  /**
   * The choices of `of` that match: in its own list, set in by depth and
   * the current one marked, or, `typed` in the commands, each after the
   * list's name. " (section)" in a typed one's value keeps a choice named
   * as a command apart from it, and makes "section" match every one.
   */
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
          select: () => closeThen(command.run),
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
    // Ties keep their order, as cmdk's do.
    groups.sort((a, b) => b.best - a.best)
  }
  const shownGroups = groups.filter(({ rows }) => rows.length > 0)
  // Whatever was typed can be searched for, so the list never dead-ends.
  const searchRows =
    search === ""
      ? []
      : all
          .filter((command): command is Search => command._tag === "Search")
          .map((command): Row => ({
            key: command.id,
            icon: command.icon,
            content: (
              <span>
                <span className="text-muted-foreground">{command.before} </span>
                <span>"{search}"</span>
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
        placeholder={list?.label ?? "Type a command or search…"}
        value={query}
        onValueChange={setQuery}
        onKeyDown={onKeyDown}
      />
      <CommandList>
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
      disabled={row.disabled ?? false}
      onSelect={row.select}
      // As today's palette sets a section in by its level. A style prop is
      // set through the CSSOM, which the CSP allows.
      style={row.depth === undefined ? undefined : { paddingLeft: `${0.5 + row.depth}rem` }}
    >
      <Icon />
      {row.content}
      {row.trailing}
    </CommandItem>
  )
}

/** The list's empty state: cmdk's own follows its filter, which the palette doesn't use. */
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
