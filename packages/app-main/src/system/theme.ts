/** Only `import type` from electron, so bun tests it with a stand-in. */
import type { BrowserWindowConstructorOptions, NativeTheme, TitleBarOverlayOptions } from "electron"
import { Effect, type Scope, Stream } from "effect"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { EngineServed } from "@runbooks/core/protocol"

/** WINDOW_COLORS must match the page's --bg-default and --muted-foreground, light and dark. */
export const WINDOW_COLORS = {
  light: { color: "#FAF9F5", symbolColor: "#6B7280" },
  dark: { color: "#1F1F1F", symbolColor: "#9CA3AF" },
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
): void {
  const recolor = () => {
    const colors = colorsOf(nativeTheme)
    window.setBackgroundColor(colors.color)
    if (platform !== "darwin") window.setTitleBarOverlay({ ...colors, height: TITLE_BAR_HEIGHT })
  }
  nativeTheme.on("updated", recolor)
  window.once("closed", () => nativeTheme.off("updated", recolor))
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
