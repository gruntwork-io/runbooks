/**
 * The window draws in the colors the OS's color scheme gives it: the
 * `dark` class on <html>, which selects the UI kit's dark tokens and the
 * markdown's dark colors (packages/ui/src/theme.css), while
 * `prefers-color-scheme` matches dark. Main makes the `theme` setting
 * Electron's `nativeTheme.themeSource` (packages/app-main/src/system/theme.ts),
 * which that query follows: light, dark, or the OS's own. So the page reads
 * no setting for its colors, and keeps none.
 */

/** The query whose match draws the window dark. */
export const DARK_QUERY = "(prefers-color-scheme: dark)"

/** What `followColorScheme` reads of a `MediaQueryList`. */
export type ColorSchemeQuery = Pick<
  MediaQueryList,
  "matches" | "addEventListener" | "removeEventListener"
>

/**
 * Puts the `dark` class on `root` while `dark` matches, now and after each
 * change, until the function it returns is called.
 */
export function followColorScheme(root: Element, dark: ColorSchemeQuery): () => void {
  const apply = () => root.classList.toggle("dark", dark.matches)
  apply()
  dark.addEventListener("change", apply)
  return () => dark.removeEventListener("change", apply)
}
