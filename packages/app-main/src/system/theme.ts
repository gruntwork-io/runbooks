import type { BrowserWindowConstructorOptions, NativeTheme, TitleBarOverlayOptions } from "electron"
import { Effect, type Scope, Stream } from "effect"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { EngineServed } from "@runbooks/core/protocol"

export const WINDOW_COLORS = {
  light: { color: "#FAF9F5", symbolColor: "#636363" },
  dark: { color: "#121212", symbolColor: "#A1A1A1" },
} as const

export const TITLE_BAR_HEIGHT = 64

const colorsOf = (nativeTheme: Pick<NativeTheme, "shouldUseDarkColors">) =>
  WINDOW_COLORS[nativeTheme.shouldUseDarkColors ? "dark" : "light"]

export const windowFrame = (
  platform: NodeJS.Platform,
  nativeTheme: Pick<NativeTheme, "shouldUseDarkColors">,
): Pick<
  BrowserWindowConstructorOptions,
  "titleBarStyle" | "titleBarOverlay" | "backgroundColor"
> => {
  const colors = colorsOf(nativeTheme)
  return platform === "darwin"
    ? { titleBarStyle: "hiddenInset", backgroundColor: colors.color }
    : {
        titleBarStyle: "hidden",
        titleBarOverlay: { ...colors, height: TITLE_BAR_HEIGHT },
        backgroundColor: colors.color,
      }
}

interface ColoredWindow {
  setBackgroundColor(color: string): void
  setTitleBarOverlay(options: TitleBarOverlayOptions): void
  once(event: "closed", listener: () => void): unknown
}

interface ThemeChanges {
  readonly shouldUseDarkColors: boolean
  on(event: "updated", listener: () => void): unknown
  off(event: "updated", listener: () => void): unknown
}

/** Setting themeSource emits updated too, so a change of the setting recolors the window. */
export function followWindowColors(
  window: ColoredWindow,
  nativeTheme: ThemeChanges,
  platform: NodeJS.Platform,
): (zoomFactor: number) => void {
  let height = TITLE_BAR_HEIGHT
  const redraw = () => {
    if (platform !== "darwin") window.setTitleBarOverlay({ ...colorsOf(nativeTheme), height })
  }
  const recolor = () => {
    window.setBackgroundColor(colorsOf(nativeTheme).color)
    redraw()
  }
  nativeTheme.on("updated", recolor)
  window.once("closed", () => nativeTheme.off("updated", recolor))
  return (zoomFactor) => {
    const next = Math.round(TITLE_BAR_HEIGHT * Math.min(zoomFactor, 1))
    if (next === height) return
    height = next
    redraw()
  }
}

export const serveTheme = (
  nativeTheme: Pick<NativeTheme, "themeSource">,
): Effect.Effect<void, never, Scope.Scope | EngineServed> =>
  Effect.gen(function* () {
    const client = yield* makeInProcessClient("person")
    yield* Stream.runForEach(client.WatchSettings(), ({ settings }) =>
      Effect.sync(() => {
        nativeTheme.themeSource = settings.theme
      }),
    ).pipe(Effect.ignore, Effect.forkScoped)
  })
