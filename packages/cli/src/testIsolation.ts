/** runbooks test saves no session, writes no settings file and reads none of the person's. */
import { Effect, Layer, Option } from "effect"
import { noCredentialProviders } from "@runbooks/core/credential/provider"
import { SettingsFile } from "@runbooks/core/services/SettingsFile"
import { SettingsStore } from "@runbooks/core/settings"

export const DefaultSettings = SettingsStore.layer.pipe(
  Layer.provide(
    Layer.succeed(SettingsFile, {
      path: "(none: runbooks test reads no settings file)",
      read: Effect.succeed(Option.none()),
      replace: () => Effect.void,
      keepAside: Effect.succeed("(none)"),
      imported: Effect.succeed(true),
      markImported: Effect.void,
    }),
  ),
)

export const NoCredentialProviders = noCredentialProviders("runbooks test")
