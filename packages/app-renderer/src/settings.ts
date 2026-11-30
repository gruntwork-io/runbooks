/**
 * The settings as the window follows them: as `GetSettings` gave them when
 * it opened the runbook (`app.tsx`), then each change `WatchSettings`
 * streams, so a change shows without a reload.
 */
import { Effect, Stream } from "effect"
import type { EngineClient, Settings } from "@runbooks/core/protocol"
import { catchUnlessInterrupted } from "./defect.ts"
import { makeStore, type Store } from "./store.ts"

/** The settings now, for React to read (`useSyncExternalStore`). Undefined: none were read. */
export type SettingsStore = Store<Settings | undefined>

/** Whether the settings now turn instruction mode on. Off while none were read. */
export const instructionModeOf = (settings: SettingsStore): boolean =>
  settings.get()?.instructionMode === true

/** A store of `initial` until `set` is called. */
export const makeSettingsStore = (
  initial: Settings | undefined,
): SettingsStore & { readonly set: (settings: Settings) => void } => makeStore(initial)

/**
 * Calls `publish` with the settings after each change. When the watch
 * fails, as the engine not answering, refusing or a defect makes it, the
 * window keeps the settings it has, and following the session goes on.
 * Unmounting interrupts.
 */
export const followSettings = (
  engine: EngineClient,
  publish: (settings: Settings) => void,
): Effect.Effect<void> =>
  Stream.runForEach(engine.WatchSettings(), (view) =>
    Effect.sync(() => publish(view.settings)),
  ).pipe(catchUnlessInterrupted(() => Effect.void))
