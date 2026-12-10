import { Effect, Stream } from "effect"
import type { EngineClient, Settings, SettingsChange } from "@runbooks/core/protocol"
import { catchUnlessInterrupted } from "./defect.ts"
import { makeStore, type Store } from "./store.ts"

export type SettingsStore = Store<Settings | undefined>

export const instructionModeOf = (settings: SettingsStore): boolean =>
  settings.get()?.instructionMode === true

export const makeSettingsStore = (
  initial: Settings | undefined,
): SettingsStore & { readonly set: (settings: Settings) => void } => makeStore(initial)

export const followSettings = (
  engine: EngineClient,
  publish: (settings: Settings) => void,
): Effect.Effect<void> =>
  Stream.runForEach(engine.WatchSettings(), (view) =>
    Effect.sync(() => publish(view.settings)),
  ).pipe(catchUnlessInterrupted(() => Effect.void))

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
