/**
 * The app's colors follow the `theme` setting: main makes it Electron's
 * `nativeTheme.themeSource` as the engine's settings give it, and again
 * after each change. That is the one place the setting is read for the
 * window: the OS draws the window's frame and menus in it, and the page's
 * `prefers-color-scheme` matches it, which the page draws from
 * (packages/app-renderer/src/system/colorScheme.ts).
 *
 * Only `import type` from electron, so bun tests it with a stand-in.
 */
import type { NativeTheme } from "electron"
import { Effect, type Scope, Stream } from "effect"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { EngineServed } from "@runbooks/core/protocol"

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
