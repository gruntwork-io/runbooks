/**
 * The window's commands for the page: whether the command palette, the
 * Header menu and the Open from URL dialog are open, the settings as the
 * engine streams them, what the shown runbook publishes (`Published`),
 * and `run`, which runs a command by its id, as the application menu does
 * (View > Command Palette… runs "commandPalette").
 * The page makes one (`main.tsx`) and the window draws from it (`app.tsx`).
 */
import { Effect } from "effect"
import { createContext, useContext, useEffect } from "react"
import type { EngineClient, Settings } from "@runbooks/core/protocol"
import { catchUnlessInterrupted, defectText } from "../defect.ts"
import { makeSessionRequests, type SessionRequests } from "../sessions/requests.ts"
import { followSettings, makeSettingsStore, type SettingsStore } from "../settings.ts"
import { makeStore, type Store } from "../store.ts"
import {
  COMMAND_SOURCES,
  type CommandSource,
  type CommandWindow,
  commandsOf,
  type PaletteCommand,
  type Published,
} from "./commands.ts"

export interface WindowCommands {
  /** Whether the command palette is open. */
  readonly palette: Store<boolean>
  readonly setPalette: (open: boolean) => void
  /** Whether the Header menu is open. */
  readonly menu: Store<boolean>
  readonly setMenu: (open: boolean) => void
  /** Whether the Open from URL dialog is open (system/openFromUrl.tsx). */
  readonly openFromUrl: Store<boolean>
  readonly setOpenFromUrl: (open: boolean) => void
  readonly settings: SettingsStore
  /** What the shown runbook's parts publish now: nothing while none is open. */
  readonly published: Store<Published>
  /** Publishes `value` as the shown runbook's `key`, absent as none. */
  readonly publish: <K extends keyof Published>(key: K, value: Published[K]) => void
  /** What the window's menus ask of its sessions, which reach no other window's. */
  readonly sessions: SessionRequests
  /** What the window has now, for its commands. */
  readonly now: () => CommandWindow
  /** The window's commands, given what it has now. */
  readonly commands: (now: CommandWindow) => ReadonlyArray<PaletteCommand>
  /**
   * Runs the action whose id is `id`, if the window has it now, and says
   * whether it did. A list or a search runs only in the palette.
   */
  readonly run: (id: string) => boolean
  /** Follows the settings until the function it returns is called. */
  readonly follow: () => () => void
}

/**
 * The commands of a window whose engine is `engine`, with the palette and
 * the Header menu closed, from `sources`.
 */
export function makeWindowCommands(
  engine: EngineClient,
  sources: ReadonlyArray<CommandSource> = COMMAND_SOURCES,
): WindowCommands {
  const palette = makeStore(false)
  const menu = makeStore(false)
  const openFromUrl = makeStore(false)
  const settings = makeSettingsStore(undefined)
  const published = makeStore<Published>({
    navigation: undefined,
    logs: undefined,
    files: undefined,
    trust: undefined,
  })
  const sessions = makeSessionRequests()
  const now = (): CommandWindow => ({
    engine,
    settings: settings.get(),
    changeSettings: (changes) => {
      // Refused (Forbidden, SettingsNotSaved, a settings file it can't
      // replace), unanswered or failed, the settings stay as they are, as
      // a hidden note's do (hidden.ts), and the console says why.
      Effect.runFork(
        engine
          .ChangeSettings({ changes })
          .pipe(
            catchUnlessInterrupted((cause) =>
              Effect.logWarning(`The settings change failed: ${defectText(cause)}`),
            ),
          ),
      )
    },
    ...published.get(),
    setPalette: palette.set,
    togglePalette: () => palette.set(!palette.get()),
    openMenu: () => menu.set(true),
    setOpenFromUrl: openFromUrl.set,
    // Main opens it in the browser, and the window stays (main.ts's window open handler).
    openInBrowser: (url) => void globalThis.window.open(url),
    sessions,
  })
  const commands = (window: CommandWindow) => commandsOf(window, sources)
  return {
    palette,
    setPalette: palette.set,
    menu,
    setMenu: menu.set,
    openFromUrl,
    setOpenFromUrl: openFromUrl.set,
    settings,
    published,
    publish: (key, value) => published.set({ ...published.get(), [key]: value }),
    sessions,
    now,
    commands,
    run: (id) => {
      const found = commands(now()).find((command) => command.id === id)
      if (found?._tag !== "Action" || found.disabled === true) return false
      found.run()
      return true
    },
    follow: () => {
      const fiber = Effect.runFork(followSettings(engine, (next: Settings) => settings.set(next)))
      return () => fiber.interruptUnsafe()
    },
  }
}

/** The window's commands. Without them, as in a test of the runbook alone, the runbook publishes nothing. */
export const WindowCommandsContext = createContext<WindowCommands | undefined>(undefined)

/**
 * Publishes `value` as the shown runbook's `key` to the window's commands,
 * if there are any, while mounted, and takes it back as it unmounts.
 */
export function usePublished<K extends keyof Published>(key: K, value: Published[K]): void {
  const commands = useContext(WindowCommandsContext)
  useEffect(() => {
    commands?.publish(key, value)
  }, [commands, key, value])
  useEffect(() => () => commands?.publish(key, undefined), [commands, key])
}
