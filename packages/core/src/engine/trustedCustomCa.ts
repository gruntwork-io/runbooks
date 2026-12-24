import { Context, Duration, Effect, Layer, Option, Ref, Stream } from "effect"
import { customCaView, NO_CUSTOM_CA } from "../domain/system/customCa.ts"
import type { CustomCaView } from "../domain/system/shapes.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { SettingsStore } from "./settings.ts"

export class TrustedCustomCa extends Context.Service<
  TrustedCustomCa,
  {
    readonly changes: Stream.Stream<CustomCaView>
  }
>()("@runbooks/core/domain/system/TrustedCustomCa") {
  static readonly readingTheFile: Layer.Layer<TrustedCustomCa, never, SettingsStore | FileSystem> =
    Layer.effect(
      TrustedCustomCa,
      Effect.gen(function* () {
        const settings = yield* SettingsStore
        const fileSystem = yield* FileSystem
        return TrustedCustomCa.of({
          changes: Stream.fromEffect(
            settings.get.pipe(
              Effect.flatMap(({ settings: now }) => customCaView(now.caBundleFile)),
              Effect.provideService(FileSystem, fileSystem),
            ),
          ),
        })
      }),
    )
}

const CATCH_UP_BOUND = Duration.seconds(5)

export const trustedCustomCaView = (
  changes: Stream.Stream<CustomCaView>,
  setting: Effect.Effect<string | null>,
): Effect.Effect<CustomCaView> =>
  Effect.gen(function* () {
    const last = yield* Ref.make(NO_CUSTOM_CA)
    const named = yield* changes.pipe(
      Stream.tap((view) => Ref.set(last, view)),
      Stream.filterEffect((view) => Effect.map(setting, (file) => (view.path ?? null) === file)),
      Stream.runHead,
      Effect.timeoutOption(CATCH_UP_BOUND),
    )
    return yield* Option.match(Option.flatten(named), {
      onSome: Effect.succeed,
      onNone: () => Ref.get(last),
    })
  })
