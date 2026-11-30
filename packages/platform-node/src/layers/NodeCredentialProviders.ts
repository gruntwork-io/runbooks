/**
 * The credential providers an entry point signs AwsAuth, GoogleAuth and
 * AzureAuth in with: `pluginCredentialProviders`, each provider the plugin
 * of its name, through the transport owner (`nodePluginProcess`). The
 * plugins are the vendored ones: the binaries in `VendoredPlugins.binDir`,
 * each run only with the SHA-256 the lock file pins for this host's
 * platform.
 *
 * Where no plugin can run, because the lock can't be read or this host is
 * no platform a plugin is built for, each provider fails to open with
 * `providerFailed`, saying why: the block shows it, and the rest of the
 * runbook runs.
 */
import { Effect, Layer, Option, Result, Schema } from "effect"
import { CredentialError } from "@runbooks/blocks-core/contract"
import { pluginCredentialProviders } from "@runbooks/core/credential/plugin"
import { CredentialProviders } from "@runbooks/core/credential/provider"
import { Platform } from "@runbooks/core/plugin/transport"
import type { FileSystem } from "@runbooks/core/services/FileSystem"
import { nodePluginProcess } from "./NodePluginProcess.ts"
import { readPluginsLock } from "./PluginsLock.ts"

/** Where an entry point's plugins are, and what to do when one is not there. */
export interface VendoredPlugins {
  /** The folder the binaries are in: resources/bin, or a packaged app's bin. */
  readonly binDir: string
  /** The lock file that pins them: resources/plugins.lock, or a packaged app's plugins.lock. */
  readonly lockFile: string
  /**
   * What the person can do when a binary is not there or is not the pinned
   * one, a sentence, as `BoilerplateCli.whenMissing`.
   */
  readonly whenMissing: string
}

export interface NodeCredentialProvidersConfig {
  readonly plugins: VendoredPlugins
  /** Where each start copies the binary it runs (`PluginProcessConfig.runDir`). */
  readonly runDir: string
  /** The calling app and its version, sent to each plugin: runbooks/0.31.0. */
  readonly caller: string
  /** This process's `process.platform` and `process.arch`. */
  readonly host: { readonly platform: string; readonly arch: string }
}

/** The lock file's names for an OS and an architecture, by Node's. */
const OS: Readonly<Record<string, string>> = { darwin: "darwin", linux: "linux", win32: "windows" }
const ARCH: Readonly<Record<string, string>> = { arm64: "arm64", x64: "amd64" }

/** The platform a plugin is built for that `host` is, if it is one. */
const platformOf = (host: NodeCredentialProvidersConfig["host"]): Option.Option<Platform> =>
  Schema.decodeUnknownOption(Platform)(
    `${OS[host.platform] ?? host.platform}-${ARCH[host.arch] ?? host.arch}`,
  )

/** Providers none of which opens: each fails with `providerFailed`, and `why` names its provider. */
const unavailable = (why: (provider: string) => string): Layer.Layer<CredentialProviders> =>
  Layer.succeed(
    CredentialProviders,
    CredentialProviders.of({
      open: (provider) =>
        Effect.fail(new CredentialError({ kind: "providerFailed", message: why(provider) })),
    }),
  )

/** The vendored plugins' providers, as the module comment says. The lock is read once, here. */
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
            platform: platform.value,
            plugins: pinned.success,
            caller: config.caller,
            whenMissing: config.plugins.whenMissing,
          }),
        ),
      )
    }),
  )
