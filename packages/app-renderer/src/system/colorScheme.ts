/**
 * The window draws in the colors the `theme` setting names, as today's
 * window does: the `dark` class on <html>, which selects the UI kit's dark
 * tokens and the markdown's dark colors (packages/ui/src/theme.css), for
 * dark; none for light; and for system, the class while the OS's color
 * scheme (`prefers-color-scheme`) is dark, following its changes. The page
 * follows the setting as `WatchSettings` gives it, and keeps none.
 *
 * Main also makes the setting Electron's `nativeTheme.themeSource`
 * (packages/app-main/src/system/theme.ts), for the window's frame, menus
 * and guests. The page does not draw from that: on Linux, Electron does
 * not change the page's `prefers-color-scheme` for it.
 */
import { Effect, Stream } from "effect"
import type { EngineClient, Settings } from "@runbooks/core/protocol"
import { catchUnlessInterrupted } from "../defect.ts"

/** The query the system theme draws dark while it matches. */
export const DARK_QUERY = "(prefers-color-scheme: dark)"

/** What the system theme reads of a `MediaQueryList`. */
export type ColorSchemeQuery = Pick<
  MediaQueryList,
  "matches" | "addEventListener" | "removeEventListener"
>

/**
 * Draws `root` in `theme`'s colors: dark, light, or, for system, dark
 * while `dark` matches, now and after each change. The function it returns
 * stops following `dark`.
 */
export function applyTheme(
  root: Element,
  theme: Settings["theme"],
  dark: ColorSchemeQuery,
): () => void {
  if (theme !== "system") {
    root.classList.toggle("dark", theme === "dark")
    return () => {}
  }
  const apply = () => root.classList.toggle("dark", dark.matches)
  apply()
  dark.addEventListener("change", apply)
  return () => dark.removeEventListener("change", apply)
}

/**
 * Draws `root` in the theme the settings name, and again after each
 * change, for as long as it runs. Until they name one, a round trip to
 * main, it draws the system theme, the setting's default, from its first
 * step, which `Effect.runFork` runs at once: so the page's first paint,
 * which can come before the settings do, is in the OS's colors. `drawn` is
 * called once: after the first theme the settings name is drawn, or when
 * the watch fails or ends first. When the watch fails or ends, the theme
 * drawn last stays.
 */
export const followTheme = (
  engine: EngineClient,
  root: Element,
  dark: ColorSchemeQuery,
  drawn: () => void = () => {},
): Effect.Effect<void> =>
  Effect.suspend(() => {
    let stop = applyTheme(root, "system", dark)
    let named = false
    const said = () => {
      if (named) return
      named = true
      drawn()
    }
    const draw = (theme: Settings["theme"]) =>
      Effect.sync(() => {
        stop()
        stop = applyTheme(root, theme, dark)
        said()
      })
    return Stream.runForEach(engine.WatchSettings(), ({ settings }) => draw(settings.theme)).pipe(
      catchUnlessInterrupted(() => Effect.void),
      Effect.andThen(Effect.sync(said)),
      Effect.onInterrupt(() => Effect.sync(() => stop())),
    )
  })
