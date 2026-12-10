/** On Linux, Electron's nativeTheme.themeSource doesn't change the page's prefers-color-scheme. */
import { Effect, Stream } from "effect"
import type { EngineClient, Settings } from "@runbooks/core/protocol"
import { catchUnlessInterrupted } from "../defect.ts"

export const DARK_QUERY = "(prefers-color-scheme: dark)"

export type ColorSchemeQuery = Pick<
  MediaQueryList,
  "matches" | "addEventListener" | "removeEventListener"
>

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
