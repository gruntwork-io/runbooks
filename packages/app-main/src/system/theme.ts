/**
 * The app's native colors follow the `theme` setting: main makes it
 * Electron's `nativeTheme.themeSource` as the engine's settings give it,
 * and again after each change, so the OS draws the window's frame, its
 * menus and the guests' pages in it. The window's page draws its own
 * colors from the setting (packages/app-renderer/src/system/colorScheme.ts):
 * on Linux, Electron does not change the page's `prefers-color-scheme` for
 * themeSource.
 *
 * The window has no frame, as today's has none: the page's header is its
 * title bar (packages/app-renderer/src/titleBar.tsx). On macOS the traffic
 * lights sit inset in it. On Windows and Linux, Electron draws minimize,
 * maximize and close over the header's right end, in the window's colors,
 * which follow the theme as the page's do.
 *
 * Only `import type` from electron, so bun tests it with a stand-in.
 */
import type { BrowserWindowConstructorOptions, NativeTheme, TitleBarOverlayOptions } from "electron"
import { Effect, type Scope, Stream } from "effect"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { EngineServed } from "@runbooks/core/protocol"

/**
 * The window's colors, as today's app has them, by whether the theme is
 * dark: `color` is its background before its page paints, the page's own
 * (`--bg-default`), and on Windows and Linux the title bar controls'
 * background, with their symbols in `symbolColor`, the page's
 * `--muted-foreground`.
 */
export const WINDOW_COLORS = {
  light: { color: "#FAF9F5", symbolColor: "#6B7280" },
  dark: { color: "#1F1F1F", symbolColor: "#9CA3AF" },
} as const

/** The height of the title bar controls on Windows and Linux: the page's header's (`.app-header`). */
export const TITLE_BAR_HEIGHT = 64

const colorsOf = (nativeTheme: Pick<NativeTheme, "shouldUseDarkColors">) =>
  WINDOW_COLORS[nativeTheme.shouldUseDarkColors ? "dark" : "light"]

/** The window's frame on `platform`, in `nativeTheme`'s colors as they are now. */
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

/** What `followWindowColors` asks of a BrowserWindow. */
interface ColoredWindow {
  setBackgroundColor(color: string): void
  setTitleBarOverlay(options: TitleBarOverlayOptions): void
  once(event: "closed", listener: () => void): unknown
}

/** What `followWindowColors` reads of Electron's nativeTheme. */
interface ThemeChanges {
  readonly shouldUseDarkColors: boolean
  on(event: "updated", listener: () => void): unknown
  off(event: "updated", listener: () => void): unknown
}

/**
 * Recolors `window` at each change of the theme, the OS's or the
 * setting's, until it closes: its background, and on Windows and Linux
 * its title bar controls. Setting `themeSource` emits `updated` too.
 */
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

/** Sets `nativeTheme.themeSource` from the settings, now and after each change, until the scope closes. */
export const serveTheme = (
  nativeTheme: Pick<NativeTheme, "themeSource">,
): Effect.Effect<void, never, Scope.Scope | EngineServed> =>
  Effect.gen(function* () {
    const client = yield* makeInProcessClient("person")
    yield* Stream.runForEach(client.WatchSettings(), ({ settings }) =>
      Effect.sync(() => {
        nativeTheme.themeSource = settings.theme
      }),
    ).pipe(
      // The engine stopping ends the stream, and with it the app: nothing is left to follow.
      Effect.ignore,
      Effect.forkScoped,
    )
  })
