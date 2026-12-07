/**
 * The settings as the window follows them: as `GetSettings` gave them when
 * it opened the runbook (`app.tsx`), then each change `WatchSettings`
 * streams, so a change shows without a reload. A change the window asks
 * for (`askToChange`) shows the settings the engine answers with at once.
 */
import { Effect, Stream } from "effect"
import type { EngineClient, Settings, SettingsChange } from "@runbooks/core/protocol"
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

/**
 * Asks the engine, as the person, to change the settings `changes` names,
 * and keeps the settings it answers with in `settings`, so what reads them
 * next starts from the engine's, before `WatchSettings` streams them. When
 * the engine does not change them (ReadOnly, Forbidden, SettingsNotSaved),
 * does not answer, or fails, the settings stay as they are. Done once the
 * engine answered.
 */
export const askToChange = (
  engine: EngineClient,
  settings: { readonly set: (settings: Settings) => void },
  changes: SettingsChange,
): Effect.Effect<void> =>
  engine.ChangeSettings({ changes }).pipe(
    Effect.flatMap((result) =>
      Effect.sync(() => {
        if (result._tag === "Changed") settings.set(result.settings.settings)
      }),
    ),
    catchUnlessInterrupted(() => Effect.void),
  )
