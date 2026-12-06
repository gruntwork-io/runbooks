/**
 * The window's commands: one list, which the command palette shows and
 * runs, and the application menu runs by id (`WindowCommands.run`). Each
 * package's commands are one entry in `COMMAND_SOURCES`, a function from
 * what the window has now (`CommandWindow`) to its commands, so a package
 * adds its own with one line here and a module of its own.
 *
 * A command is one of three:
 *
 * - an action (`Action`), which the palette closes to run; one the menus
 *   run and the palette doesn't list is `unlisted`, and one the Header
 *   menu lists too names its section there (`headerMenu`);
 * - a list (`Choices`), which the palette opens in its place, as Jump to
 *   section… lists the sections; with something typed, each choice that
 *   matches shows in the palette's own list too, as "Jump to section ›
 *   Verify";
 * - a search (`Search`), the palette's last row while something is typed,
 *   which runs on the text: Find in page's, "findText".
 */
import {
  BookMarked,
  BookOpen,
  Bug,
  Hash,
  ListChecks,
  type LucideIcon,
  Monitor,
  Moon,
  Search as SearchIcon,
  Settings2,
  SquareTerminal,
  Sun,
} from "lucide-react"
import {
  DOCS_URL,
  type EngineClient,
  ISSUES_URL,
  markedOneLine,
  type Settings,
  type SettingsChange,
} from "@runbooks/core/protocol"
import type { Pages } from "../blockLink.tsx"
import { filesCommands, type GeneratedFilesShown } from "../files/commands.ts"
import { find, findInPage } from "../find/commands.ts"
import { logsCommands, type SessionLogs } from "../logs/commands.ts"
import type { PageMoves } from "../pages.tsx"
import type { SessionRequests } from "../sessions/requests.ts"
import { sessionCommands } from "../sessions/windowCommands.ts"
import { systemCommands } from "../system/commands.ts"
import { type SessionTrust, trustCommands } from "../trustCommands.ts"
import type { Section } from "./sections.ts"
import { shortcutOf } from "./shortcut.ts"

/** The palette's groups, in the order it shows them with nothing typed. */
export const COMMAND_GROUPS = [
  "Runbook",
  "Navigate",
  "Logs",
  "Appearance",
  "Certificates",
  "Command line",
  "Help",
] as const
export type CommandGroup = (typeof COMMAND_GROUPS)[number]

/**
 * The Header menu's sections, in its order, which is today's
 * (web/src/components/layout/Header.tsx): the logs, then the session's
 * items, then the dialogs for what reaches the app and what it trusts.
 * Today's palette orders its groups otherwise, Runbook before Logs.
 */
export const HEADER_MENU_SECTIONS = ["Logs", "Session", "Connections"] as const
export type HeaderMenuSection = (typeof HEADER_MENU_SECTIONS)[number]

interface Listed {
  /** Unique among the window's commands, and stable: what a menu item runs. */
  readonly id: string
  readonly group: CommandGroup
  readonly label: string
  readonly icon: LucideIcon
  /** Words a search matches besides the label. */
  readonly keywords?: ReadonlyArray<string>
}

export interface Action extends Listed {
  readonly _tag: "Action"
  /** Its shortcut, as the platform shows it (`shortcutOf`). */
  readonly shortcut?: string
  /** The choice in force, of a set of them, as the theme is: the palette marks it. */
  readonly current?: boolean
  /** What Enter does with it, as "Copy", which the palette's row ends with when it has no shortcut. */
  readonly hint?: string
  readonly disabled?: boolean
  /** The menus run it, and the palette doesn't list it. */
  readonly unlisted?: boolean
  /** The Header menu's section that lists it too, which runs it once the menu has closed. */
  readonly headerMenu?: HeaderMenuSection
  readonly run: () => void
}

export interface Choice {
  /** Unique among its list's choices. */
  readonly key: string
  readonly label: string
  /** How far in the palette sets it: 0 for none. */
  readonly depth: number
  readonly current?: boolean
  readonly run: () => void
}

export interface Choices extends Listed {
  readonly _tag: "Choices"
  /** What a choice is, as "section": a typed search's row says it. */
  readonly noun: string
  /** The heading of the choices, as "Sections". */
  readonly heading: string
  /** How many there are, as "3 sections": the palette's row shows it. */
  readonly count: string
  /** What the palette says when none matches, as "No matching sections.". */
  readonly empty: string
  /** The word for Enter in the list, as "Jump". */
  readonly verb: string
  readonly choices: ReadonlyArray<Choice>
}

export interface Search {
  readonly _tag: "Search"
  readonly id: string
  readonly icon: LucideIcon
  /** The row's words before and after the text, in quotes: `Find "text" in page`. */
  readonly before: string
  readonly after: string
  readonly run: (text: string) => void
}

export type PaletteCommand = Action | Choices | Search

/** The runbook's places, as the palette moves to them: published by the runbook (`navigation.ts`). */
export interface Navigation {
  /**
   * The sections on screen now: outside every page and on the page shown,
   * and drawn, as an author's closed `<details>` leaves a heading not.
   * Asked each time the palette lists them, as the page lays them out.
   */
  readonly sections: () => ReadonlyArray<Section>
  /** Scrolls the runbook to the heading of `section`. */
  readonly jump: (section: Section) => void
  /** The runbook's pages, when it has two or more. */
  readonly pages: PageMoves | undefined
  /**
   * Shows the hidden page that holds the element `id` names, as a link to
   * it does (`Pages.show`), for the title bar's step count, which no page
   * holds: false, with nothing done, for an element on no hidden page.
   */
  readonly showHidden: Pages["show"]
}

/**
 * What the shown runbook's parts publish to the window's commands, each
 * while it is drawn and absent otherwise (`usePublished`): the runbook's
 * places (`navigation`), the session's logs (`logs`), its generated files
 * (`files`), and its trust (`trust`).
 */
export interface Published {
  readonly navigation: Navigation | undefined
  readonly logs: SessionLogs | undefined
  readonly files: GeneratedFilesShown | undefined
  readonly trust: SessionTrust | undefined
}

/** What the window has now, for its commands. */
export interface CommandWindow extends Published {
  readonly engine: EngineClient
  /** As the engine streams them (`WatchSettings`). Absent until it has. */
  readonly settings: Settings | undefined
  /** Asks the engine to change the settings `changes` names (`ChangeSettings`). */
  readonly changeSettings: (changes: SettingsChange) => void
  readonly setPalette: (open: boolean) => void
  /** Opens the palette when it is closed, and closes it when it is open. */
  readonly togglePalette: () => void
  /** Opens the Header menu. */
  readonly openMenu: () => void
  /** Opens or closes the Open from URL dialog. */
  readonly setOpenFromUrl: (open: boolean) => void
  /** Opens `url`, an http or https URL, in the browser. */
  readonly openInBrowser: (url: string) => void
  /** What the window's menus ask of its sessions (sessions/requests.ts). */
  readonly sessions: SessionRequests
}

/** A package's commands, as the window has them now. */
export type CommandSource = (window: CommandWindow) => ReadonlyArray<PaletteCommand>

/** The themes, as the palette and the Header menu offer them. Keywords are each theme's: a shared "dark mode" would make "dark" match all three. */
export const THEMES: ReadonlyArray<{
  readonly value: Settings["theme"]
  readonly name: string
  readonly icon: LucideIcon
  readonly keywords: ReadonlyArray<string>
}> = [
  { value: "light", name: "Light", icon: Sun, keywords: ["appearance", "light mode"] },
  { value: "dark", name: "Dark", icon: Moon, keywords: ["appearance", "dark mode"] },
  { value: "system", name: "System", icon: Monitor, keywords: ["appearance", "auto"] },
]

export const INSTRUCTION_MODE_NAME = "Instruction mode"

const capitalized = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1)

/** The palette's own: opening it, and the Header menu, which the Preferences… menu item opens. */
const windowCommands: CommandSource = (window) => [
  {
    _tag: "Action",
    id: "commandPalette",
    group: "Navigate",
    label: "Command Palette…",
    icon: SquareTerminal,
    shortcut: shortcutOf("K"),
    unlisted: true,
    run: window.togglePalette,
  },
  {
    _tag: "Action",
    id: "preferences",
    group: "Appearance",
    label: "Preferences…",
    icon: Settings2,
    unlisted: true,
    run: window.openMenu,
  },
]

/**
 * Each section's label: its text, each character a reader doesn't see
 * written as its code point (no mark can be drawn in a palette's row, and
 * a search matches what the row says), with " (2)", " (3)"… when an
 * earlier one reads the same.
 */
function sectionLabels(sections: ReadonlyArray<Section>): ReadonlyArray<string> {
  const seen = new Map<string, number>()
  return sections.map(({ text }) => {
    const said = markedOneLine(text)
    const count = (seen.get(said) ?? 0) + 1
    seen.set(said, count)
    return count > 1 ? `${said} (${count})` : said
  })
}

/**
 * Go to a page, when the runbook has two or more, and Jump to section,
 * when it has any. Each choice brings the runbook back into view first,
 * where the narrow layout shows its files in its place
 * (`GeneratedFilesShown.revealRunbook`), as today's palette does
 * (`onRevealRunbook`, CommandPalette.tsx).
 */
const navigationCommands: CommandSource = ({ navigation, files }) => {
  if (navigation === undefined) return []
  const { pages, jump } = navigation
  const reveal = () => files?.revealRunbook()
  const sections = navigation.sections()
  const commands: PaletteCommand[] = []
  if (pages !== undefined)
    commands.push({
      _tag: "Choices",
      id: "goToPage",
      group: "Navigate",
      label: `Go to ${pages.noun}…`,
      icon: BookMarked,
      keywords: ["page", "contents", "table of contents"],
      noun: pages.noun,
      heading: `${capitalized(pages.noun)}s`,
      count: `${pages.names.length} ${pages.noun}s`,
      empty: `No matching ${pages.noun}s.`,
      verb: "Go",
      choices: pages.names.map((name, page) => ({
        key: String(page),
        label: `${page + 1}. ${markedOneLine(name)}`,
        depth: 0,
        current: page === pages.current,
        run: () => {
          reveal()
          pages.goTo(page)
        },
      })),
    })
  if (sections.length > 0) {
    const labels = sectionLabels(sections)
    const top = Math.min(...sections.map(({ level }) => level))
    commands.push({
      _tag: "Choices",
      id: "jumpToSection",
      group: "Navigate",
      label: "Jump to section…",
      icon: Hash,
      keywords: ["heading", "go to", "outline"],
      noun: "section",
      heading: "Sections",
      count: sections.length === 1 ? "1 section" : `${sections.length} sections`,
      empty: "No matching sections.",
      verb: "Jump",
      choices: sections.map((section, place) => ({
        key: section.id,
        label: labels[place] ?? section.text,
        depth: section.level - top,
        run: () => {
          reveal()
          jump(section)
        },
      })),
    })
  }
  return commands
}

/**
 * Find in page: Find in page…, which opens the find bar as Cmd/Ctrl+F
 * does (`find`), and the last row, which finds what is typed
 * (`findInPage`), listed while a runbook is open, as today's; a runbook is
 * open while it publishes its places. Edit > Find…, Find Next and Find
 * Previous run "find", "findNext" and "findPrevious" whatever is open, as
 * the shortcuts do; the palette doesn't list the last two.
 */
const findCommands: CommandSource = ({ navigation }) => {
  const runbookOpen = navigation !== undefined
  const moves = (["next", "previous"] as const).map((action): Action => ({
    _tag: "Action",
    id: `find${capitalized(action)}`,
    group: "Navigate",
    label: `Find ${capitalized(action)}`,
    icon: SearchIcon,
    unlisted: true,
    run: () => find(action),
  }))
  const open: Action = {
    _tag: "Action",
    id: "find",
    group: "Navigate",
    label: "Find in page…",
    icon: SearchIcon,
    keywords: ["search"],
    shortcut: shortcutOf("F"),
    unlisted: !runbookOpen,
    run: () => find("open"),
  }
  const typed: Search = {
    _tag: "Search",
    id: "findText",
    icon: SearchIcon,
    before: "Find",
    after: "in page",
    run: (text) => findInPage(text),
  }
  return runbookOpen ? [open, ...moves, typed] : [open, ...moves]
}

/** The theme, and instruction mode, which are settings. */
const appearanceCommands: CommandSource = ({ settings, changeSettings }) => [
  ...THEMES.map(({ value, name, icon, keywords }): Action => ({
    _tag: "Action",
    id: `theme${name}`,
    group: "Appearance",
    label: `Theme: ${name}`,
    icon,
    keywords,
    current: settings?.theme === value,
    run: () => changeSettings({ theme: value }),
  })),
  {
    _tag: "Action",
    id: "instructionMode",
    group: "Appearance",
    label: `${settings?.instructionMode === true ? "Turn off" : "Turn on"} ${INSTRUCTION_MODE_NAME}`,
    icon: ListChecks,
    keywords: ["mode", "interactive", "copy"],
    // Until the settings are read, which way it turns is unknown.
    disabled: settings === undefined,
    run: () => changeSettings({ instructionMode: settings?.instructionMode !== true }),
  },
]

const helpCommands: CommandSource = ({ openInBrowser }) => [
  {
    _tag: "Action",
    id: "documentation",
    group: "Help",
    label: "Open documentation",
    icon: BookOpen,
    keywords: ["help", "learn", "guide"],
    run: () => openInBrowser(DOCS_URL),
  },
  {
    _tag: "Action",
    id: "reportIssue",
    group: "Help",
    label: "Report an issue",
    icon: Bug,
    keywords: ["bug", "feedback", "github"],
    run: () => openInBrowser(ISSUES_URL),
  },
]

/**
 * The window's commands, by package, in the order the palette lists each
 * group's. A package adds its commands here, with one entry.
 */
export const COMMAND_SOURCES: ReadonlyArray<CommandSource> = [
  windowCommands,
  systemCommands,
  navigationCommands,
  findCommands,
  filesCommands,
  logsCommands,
  appearanceCommands,
  helpCommands,
  sessionCommands,
  trustCommands,
]

/** Every command the window has now, from `sources`. */
export const commandsOf = (
  window: CommandWindow,
  sources: ReadonlyArray<CommandSource> = COMMAND_SOURCES,
): ReadonlyArray<PaletteCommand> => sources.flatMap((source) => source(window))
