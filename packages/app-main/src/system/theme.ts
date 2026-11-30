/**
 * The app's native colors follow the `theme` setting: main makes it
 * Electron's `nativeTheme.themeSource` as the engine's settings give it,
 * and again after each change, so the OS draws the window's frame, its
 * menus and the guests' pages in it. The window's page draws its own
 * colors from the setting (packages/app-renderer/src/system/colorScheme.ts):
 * on Linux, Electron does not change the page's `prefers-color-scheme` for
 * themeSource.
 *
 * Only `import type` from electron, so bun tests it with a stand-in.
 */
import type { NativeTheme } from "electron"
import { Effect, type Scope, Stream } from "effect"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { EngineServed } from "@runbooks/core/protocol"

/** The window's background before its page paints, as today's app has it, by whether the OS's colors are dark. */
export const WINDOW_BACKGROUND = { light: "#FAF9F5", dark: "#1F1F1F" } as const

/** The window's background for `nativeTheme` as it is now. */
export const windowBackground = (nativeTheme: Pick<NativeTheme, "shouldUseDarkColors">): string =>
  WINDOW_BACKGROUND[nativeTheme.shouldUseDarkColors ? "dark" : "light"]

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
