import { Effect } from "effect"
import { createContext, useContext, useEffect } from "react"
import { overOthersUp } from "@runbooks/ui/openers"
import type { EngineClient, Settings } from "@runbooks/core/protocol"
import { type ContentsMenuState, type ContentsMenuStore, showContents } from "../contents/open.ts"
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
  readonly palette: Store<boolean>
  readonly setPalette: (open: boolean) => void
  readonly menu: Store<boolean>
  readonly setMenu: (open: boolean) => void
  readonly contentsMenu: ContentsMenuStore
  readonly themeAsked: ReturnType<typeof makeStore<boolean>>
  readonly openFromUrl: Store<boolean>
  readonly setOpenFromUrl: (open: boolean) => void
  readonly settings: SettingsStore
  readonly zoomPercent: Store<number>
  readonly published: Store<Published>
  readonly publish: <K extends keyof Published>(key: K, value: Published[K]) => void
  readonly sessions: SessionRequests
  readonly now: () => CommandWindow
  readonly commands: (now: CommandWindow) => ReadonlyArray<PaletteCommand>
  readonly run: (id: string) => boolean
  readonly follow: () => () => void
}

declare global {
  interface Window {
    readonly pageZoom?: { readonly level: () => number }
  }
}

const readZoomPercent = (): number =>
  Math.round(1.2 ** (globalThis.window?.pageZoom?.level() ?? 0) * 100)

export function makeWindowCommands(
  engine: EngineClient,
  sources: ReadonlyArray<CommandSource> = COMMAND_SOURCES,
): WindowCommands {
  const palette = makeStore(false)
  const menu = makeStore(false)
  const themeAsked = makeStore(false)
  const setMenu = (open: boolean) => {
    if (!open) themeAsked.set(false)
    menu.set(open)
  }
  const contentsMenu = makeStore<ContentsMenuState>({ place: undefined })
  const openFromUrl = makeStore(false)
  const settings = makeSettingsStore(undefined)
  const zoomPercent = makeStore(readZoomPercent())
  const published = makeStore<Published>({
    navigation: undefined,
    logs: undefined,
    files: undefined,
    trust: undefined,
    nextStep: undefined,
    sessionFolder: undefined,
    contents: undefined,
    allRows: undefined,
  })
  const sessions = makeSessionRequests()
  const now = (): CommandWindow => ({
    engine,
    settings: settings.get(),
    zoomPercent: zoomPercent.get(),
    changeSettings: (changes) => {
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
    showContents: () => showContents(contentsMenu, published.get().contents),
    openMenu: () => {
      themeAsked.set(true)
      menu.set(true)
    },
    setOpenFromUrl: openFromUrl.set,
    openInBrowser: (url) => void globalThis.window.open(url),
    sessions,
  })
  const commands = (window: CommandWindow) => commandsOf(window, sources)
  return {
    palette,
    setPalette: palette.set,
    menu,
    setMenu,
    contentsMenu,
    themeAsked,
    openFromUrl,
    setOpenFromUrl: openFromUrl.set,
    settings,
    zoomPercent,
    published,
    publish: (key, value) => published.set({ ...published.get(), [key]: value }),
    sessions,
    now,
    commands,
    run: (id) => {
      if (overOthersUp()) return false
      const found = commands(now()).find((command) => command.id === id)
      if (found?._tag !== "Action" || found.disabled === true) return false
      found.run()
      return true
    },
    follow: () => {
      const fiber = Effect.runFork(followSettings(engine, (next: Settings) => settings.set(next)))
      const readZoom = () => zoomPercent.set(readZoomPercent())
      readZoom()
      globalThis.window.addEventListener("resize", readZoom)
      return () => {
        globalThis.window.removeEventListener("resize", readZoom)
        fiber.interruptUnsafe()
      }
    },
  }
}

export const WindowCommandsContext = createContext<WindowCommands | undefined>(undefined)

export function usePublished<K extends keyof Published>(key: K, value: Published[K]): void {
  const commands = useContext(WindowCommandsContext)
  useEffect(() => {
    commands?.publish(key, value)
  }, [commands, key, value])
  useEffect(() => () => commands?.publish(key, undefined), [commands, key])
}
