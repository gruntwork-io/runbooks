import {
  ArrowRight,
  BookMarked,
  BookOpen,
  Bug,
  Clock,
  FileCode,
  Hash,
  List,
  ListChecks,
  type LucideIcon,
  Monitor,
  Moon,
  Scan,
  Search as SearchIcon,
  Settings2,
  SquareTerminal,
  Sun,
  User,
  Zap,
  ZoomIn,
  ZoomOut,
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
import type { PanelState } from "../contents/open.ts"
import { capitalized, type Contents, type ContentsRow } from "../contents/rows.ts"
import { filesCommands, type GeneratedFilesShown } from "../files/commands.ts"
import { find, findInPage } from "../find/commands.ts"
import { logsCommands, type SessionLogs } from "../logs/commands.ts"
import type { PageMoves } from "../pages.tsx"
import { type Destination, landOnRow } from "../step.ts"
import type { SessionRequests } from "../sessions/requests.ts"
import { sessionCommands } from "../sessions/windowCommands.ts"
import { sendAppCommand, systemCommands } from "../system/commands.ts"
import { type SessionTrust, trustCommands } from "../trustCommands.ts"
import type { Place } from "./runbookRows.ts"
import { shortcutOf } from "./shortcut.ts"

export const COMMAND_GROUPS = [
  "Runbook",
  "Navigate",
  "Logs",
  "Preferences",
  "Command line",
  "Help",
] as const
export type CommandGroup = (typeof COMMAND_GROUPS)[number]

export type HeaderMenuSection = "Runbook" | "Session" | "Preferences" | "Logs"

interface Listed {
  readonly id: string
  readonly group: CommandGroup
  readonly label: string
  readonly icon: LucideIcon
  readonly keywords?: ReadonlyArray<string>
}

export interface Action extends Listed {
  readonly _tag: "Action"
  readonly shortcut?: string
  readonly current?: boolean
  readonly hint?: string
  readonly disabled?: boolean
  readonly unlisted?: boolean
  readonly headerMenu?: HeaderMenuSection
  readonly run: () => void
  /** For a row of the palette, where `run` reads where the focus is and a row shouldn't. */
  readonly fromPalette?: () => void
}

export interface Choice {
  readonly key: string
  readonly label: string
  readonly current?: boolean
  /** A place in the runbook, drawn and searched as one. Choosing it goes there. */
  readonly place?: Place
  readonly run: () => void
}

export interface Choices extends Listed {
  readonly _tag: "Choices"
  readonly heading: string
  readonly count: string
  readonly empty: string
  readonly verb: string
  readonly choices: ReadonlyArray<Choice>
}

export interface Search {
  readonly _tag: "Search"
  readonly id: string
  readonly icon: LucideIcon
  readonly before: string
  readonly after: string
  readonly run: (text: string) => void
}

export type PaletteCommand = Action | Choices | Search

export interface Navigation {
  readonly pages: PageMoves | undefined
  readonly showHidden: Pages["show"]
  /** Where a block is, to land on it. */
  readonly blockAt?: (index: number) => Destination
}

export interface Published {
  readonly navigation: Navigation | undefined
  readonly logs: SessionLogs | undefined
  readonly files: GeneratedFilesShown | undefined
  readonly trust: SessionTrust | undefined
  readonly nextStep: { readonly run: (byShortcut: boolean) => void } | undefined
  readonly sessionFolder: string | undefined
  readonly contents: Contents | undefined
  readonly contentsPanel: PanelState | undefined
  /** A function, so that no row is made while the palette is closed. */
  readonly allRows: (() => ReadonlyArray<ContentsRow>) | undefined
}

export interface CommandWindow extends Published {
  readonly engine: EngineClient
  readonly settings: Settings | undefined
  readonly zoomPercent: number
  readonly changeSettings: (changes: SettingsChange) => void
  readonly setPalette: (open: boolean) => void
  readonly togglePalette: () => void
  readonly openMenu: () => void
  readonly toggleContents: () => void
  readonly setOpenFromUrl: (open: boolean) => void
  readonly openInBrowser: (url: string) => void
  readonly sessions: SessionRequests
  /** The runbook's sections and steps. Only the palette gives them. */
  readonly places?: ReadonlyArray<Place> | undefined
}

export type CommandSource = (window: CommandWindow) => ReadonlyArray<PaletteCommand>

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

export const AUTO_ACCEPT_NAME = "Auto-accept"

export const EDITED_FILES_NAME = "For a file you changed"

export const EDITED_FILES: ReadonlyArray<{
  readonly value: Settings["editedFiles"]
  readonly name: string
  readonly icon: LucideIcon
  readonly keywords: ReadonlyArray<string>
  readonly isDefault?: true
}> = [
  {
    value: "template",
    name: "Always use the template's",
    icon: FileCode,
    keywords: ["template", "overwrite", "edited"],
    isDefault: true,
  },
  { value: "mine", name: "Always use mine", icon: User, keywords: ["keep", "edited"] },
  { value: "ask", name: "Ask me", icon: Clock, keywords: ["hold", "choose", "edited"] },
]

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
    group: "Preferences",
    label: "Preferences…",
    icon: Settings2,
    unlisted: true,
    run: window.openMenu,
  },
]

function countOf(places: ReadonlyArray<Place>): string {
  const steps = places.filter(({ row }) => row.kind === "step").length
  const sections = places.length - steps
  if (steps > 0 && sections > 0) return `${places.length} sections and steps`
  const noun = steps > 0 ? "step" : "section"
  return places.length === 1 ? `1 ${noun}` : `${places.length} ${noun}s`
}

const navigationCommands: CommandSource = ({ navigation, files, places = [] }) => {
  if (navigation === undefined) return []
  const { pages } = navigation
  const commands: PaletteCommand[] = []
  if (pages !== undefined)
    commands.push({
      _tag: "Choices",
      id: "goToPage",
      group: "Navigate",
      label: `Go to ${capitalized(pages.noun)}…`,
      icon: BookMarked,
      keywords: ["page", "contents", "table of contents", `go to ${pages.noun}`],
      heading: `${capitalized(pages.noun)}s`,
      count: `${pages.names.length} ${pages.noun}s`,
      empty: `No matching ${pages.noun}s.`,
      verb: "Go",
      choices: pages.names.map((name, page) => ({
        key: String(page),
        label: `${page + 1}. ${markedOneLine(name)}`,
        current: page === pages.current,
        run: () => {
          files?.revealRunbook()
          pages.goTo(page)
        },
      })),
    })
  const listed = places.filter(({ row }) => row.kind !== "chapter")
  if (listed.length > 0)
    commands.push({
      _tag: "Choices",
      id: "jumpToSection",
      group: "Navigate",
      label: "Jump to Section or Step…",
      icon: Hash,
      keywords: ["heading", "go to", "outline", "jump to section"],
      heading: "Sections and steps",
      count: countOf(listed),
      empty: "No matching sections or steps.",
      verb: "Jump",
      choices: listed.map((place) => ({
        key: place.row.key,
        label: place.label,
        place,
        run: () => landOnRow({ files, navigation }, place.row),
      })),
    })
  return commands
}

const nextStepCommands: CommandSource = ({ nextStep }) =>
  nextStep === undefined
    ? []
    : [
        {
          _tag: "Action",
          id: "nextStep",
          group: "Navigate",
          label: "Go to Next Step",
          icon: ArrowRight,
          shortcut: shortcutOf("J"),
          run: () => nextStep.run(false),
        },
      ]

const contentsCommands: CommandSource = ({ contents, contentsPanel, toggleContents }) =>
  contents === undefined
    ? []
    : [
        {
          _tag: "Action",
          id: "showContents",
          group: "Navigate",
          label: contentsPanel?.stands === "beside" ? "Hide Contents" : "Show Contents",
          icon: List,
          keywords: ["table of contents", "outline"],
          shortcut: shortcutOf("B"),
          run: toggleContents,
        },
      ]

const findCommands: CommandSource = ({ navigation }) => {
  const runbookOpen = navigation !== undefined
  const moves = (["next", "previous"] as const).map((action): Action => ({
    _tag: "Action",
    id: `find${capitalized(action)}`,
    group: "Navigate",
    label: `Find ${capitalized(action)}`,
    icon: SearchIcon,
    unlisted: true,
    disabled: !runbookOpen,
    run: () => find(action),
  }))
  const open: Action = {
    _tag: "Action",
    id: "find",
    group: "Navigate",
    label: "Find in Runbook…",
    icon: SearchIcon,
    keywords: ["search", "find in page"],
    shortcut: shortcutOf("F"),
    headerMenu: "Runbook",
    disabled: !runbookOpen,
    unlisted: !runbookOpen,
    run: () => find("open"),
    fromPalette: () => findInPage(),
  }
  const typed: Search = {
    _tag: "Search",
    id: "findText",
    icon: SearchIcon,
    before: "Find",
    after: "in runbook",
    run: (text) => findInPage(text),
  }
  return runbookOpen ? [open, ...moves, typed] : [open, ...moves]
}

const ZOOMS = [
  {
    command: "zoomIn",
    label: "Zoom In",
    icon: ZoomIn,
    keywords: ["zoom", "text size", "bigger", "larger"],
    key: "+",
  },
  {
    command: "zoomOut",
    label: "Zoom Out",
    icon: ZoomOut,
    keywords: ["zoom", "text size", "smaller"],
    key: "-",
  },
  {
    command: "actualSize",
    label: "Actual Size",
    icon: Scan,
    keywords: ["zoom", "text size", "100%", "reset", "normal"],
    key: "0",
  },
] as const

const zoomCommands: CommandSource = ({ engine, zoomPercent }) =>
  ZOOMS.map(({ command, label, icon, keywords, key }): Action => ({
    _tag: "Action",
    id: command,
    group: "Preferences",
    label:
      command === "actualSize" && zoomPercent !== 100 ? `${label} (now ${zoomPercent}%)` : label,
    icon,
    keywords,
    shortcut: shortcutOf(key),
    run: () => sendAppCommand(engine, command),
  }))

const appearanceCommands: CommandSource = ({ settings, changeSettings }) => [
  ...THEMES.map(({ value, name, icon, keywords }): Action => ({
    _tag: "Action",
    id: `theme${name}`,
    group: "Preferences",
    label: `Theme: ${name}`,
    icon,
    keywords,
    current: settings?.theme === value,
    run: () => changeSettings({ theme: value }),
  })),
  {
    _tag: "Action",
    id: "instructionMode",
    group: "Preferences",
    label: `${settings?.instructionMode === true ? "Turn off" : "Turn on"} ${INSTRUCTION_MODE_NAME}`,
    icon: ListChecks,
    keywords: ["mode", "interactive", "copy"],
    disabled: settings === undefined,
    run: () => changeSettings({ instructionMode: settings?.instructionMode !== true }),
  },
  {
    _tag: "Action",
    id: "autoAccept",
    group: "Preferences",
    label: `${settings?.autoAccept === true ? "Turn off" : "Turn on"} ${AUTO_ACCEPT_NAME}`,
    icon: Zap,
    keywords: ["template", "files", "write", "accept"],
    disabled: settings === undefined,
    run: () => changeSettings({ autoAccept: settings?.autoAccept !== true }),
  },
  ...EDITED_FILES.map(({ value, name, icon, keywords }): Action => ({
    _tag: "Action",
    id: `editedFiles${capitalized(value)}`,
    group: "Preferences",
    label: `${EDITED_FILES_NAME}: ${name}`,
    icon,
    keywords,
    current: settings?.editedFiles === value,
    disabled: settings === undefined,
    run: () => changeSettings({ editedFiles: value }),
  })),
]

const helpCommands: CommandSource = ({ openInBrowser }) => [
  {
    _tag: "Action",
    id: "documentation",
    group: "Help",
    label: "Documentation",
    icon: BookOpen,
    keywords: ["help", "learn", "guide", "open documentation", "learn more"],
    run: () => openInBrowser(DOCS_URL),
  },
  {
    _tag: "Action",
    id: "reportIssue",
    group: "Help",
    label: "Report an Issue",
    icon: Bug,
    keywords: ["bug", "feedback", "github", "report issue"],
    run: () => openInBrowser(ISSUES_URL),
  },
]

export const COMMAND_SOURCES: ReadonlyArray<CommandSource> = [
  windowCommands,
  systemCommands,
  nextStepCommands,
  navigationCommands,
  contentsCommands,
  findCommands,
  filesCommands,
  logsCommands,
  appearanceCommands,
  zoomCommands,
  helpCommands,
  sessionCommands,
  trustCommands,
]

export const commandsOf = (
  window: CommandWindow,
  sources: ReadonlyArray<CommandSource> = COMMAND_SOURCES,
): ReadonlyArray<PaletteCommand> => sources.flatMap((source) => source(window))
