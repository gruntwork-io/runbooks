import { Effect, Layer, Option, Result, Schema } from "effect"
import { CredentialError } from "@runbooks/blocks-core/contract"
import { pluginCredentialProviders } from "@runbooks/core/credential/plugin"
import { CredentialProviders } from "@runbooks/core/credential/provider"
import { Platform } from "@runbooks/core/plugin/transport"
import type { FileSystem } from "@runbooks/core/services/FileSystem"
import { nodePluginProcess } from "./NodePluginProcess.ts"
import { readPluginsLock } from "./PluginsLock.ts"

export interface VendoredPlugins {
  readonly binDir: string
  readonly lockFile: string
  readonly whenMissing: string
}

export interface NodeCredentialProvidersConfig {
  readonly plugins: VendoredPlugins
  readonly runDir: string
  readonly runFolders?: Set<string>
  /** The calling app and its version, sent to each plugin: runbooks/<version>. */
  readonly caller: string
  readonly host: { readonly platform: string; readonly arch: string }
}

const OS: Readonly<Record<string, string>> = { darwin: "darwin", linux: "linux", win32: "windows" }
const ARCH: Readonly<Record<string, string>> = { arm64: "arm64", x64: "amd64" }

const platformOf = (host: NodeCredentialProvidersConfig["host"]): Option.Option<Platform> =>
  Schema.decodeUnknownOption(Platform)(
    `${OS[host.platform] ?? host.platform}-${ARCH[host.arch] ?? host.arch}`,
  )

const unavailable = (why: (provider: string) => string): Layer.Layer<CredentialProviders> =>
  Layer.succeed(
    CredentialProviders,
    CredentialProviders.of({
      open: (provider) =>
        Effect.fail(new CredentialError({ kind: "providerFailed", message: why(provider) })),
    }),
  )

export const nodeCredentialProviders = (
  config: NodeCredentialProvidersConfig,
): Layer.Layer<CredentialProviders, never, FileSystem> =>
  Layer.unwrap(
    Effect.gen(function* () {
      const platform = platformOf(config.host)
      if (Option.isNone(platform))
        return unavailable(
          (provider) =>
            `Runbooks has no ${provider} credential plugin for ${config.host.platform} ${config.host.arch}.`,
        )
      const pinned = yield* Effect.result(readPluginsLock(config.plugins.lockFile))
      if (Result.isFailure(pinned))
        return unavailable(
          (provider) =>
            `The ${provider} credential plugin can't run: Runbooks could not read the lock file that pins it, ${pinned.failure.message}.`,
        )
      return pluginCredentialProviders.pipe(
        Layer.provide(
          nodePluginProcess({
            binDir: config.plugins.binDir,
            runDir: config.runDir,
            ...(config.runFolders === undefined ? {} : { runFolders: config.runFolders }),
            platform: platform.value,
            plugins: pinned.success,
            caller: config.caller,
            whenMissing: config.plugins.whenMissing,
          }),
        ),
      )
    }),
  )
