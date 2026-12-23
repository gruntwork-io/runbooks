import path from "node:path"
import { Layer, Record as Rec, type Stream } from "effect"
import * as registry from "@runbooks/blocks"
import * as fakeScripts from "@runbooks/blocks/fakes"
import * as inProcessProviders from "@runbooks/blocks/inProcess"
import { fakeCredentialProviders } from "@runbooks/core/credential/fake"
import { withInProcess } from "@runbooks/core/credential/inProcess"
import type { CredentialProviders } from "@runbooks/core/credential/provider"
import { AgentListener } from "@runbooks/core/domain/agentAccess/listener"
import { CliInstaller } from "@runbooks/core/domain/system/cliInstaller"
import { FirstLaunch } from "@runbooks/core/domain/system/firstLaunch"
import { FolderOpener } from "@runbooks/core/domain/system/folderOpener"
import { PathPicker } from "@runbooks/core/domain/system/pathPicker"
import { RecentSessions } from "@runbooks/core/domain/system/recentSessions"
import type { RemoteRunbooks } from "@runbooks/core/domain/system/remoteRunbooks"
import { TrustedCustomCa } from "@runbooks/core/domain/system/customCa"
import {
  type Engine,
  type LiveEnvironment,
  type RunbookReloads,
  serveEngine,
} from "@runbooks/core/handlers"
import type { CustomCaView, EngineServed, WatchMode } from "@runbooks/core/protocol"
import type { FileSystem } from "@runbooks/core/services/FileSystem"
import type { GitHubClient } from "@runbooks/core/services/GitHubClient"
import type { GitLabClient } from "@runbooks/core/services/GitLabClient"
import type { ProcessSpawner } from "@runbooks/core/services/ProcessSpawner"
import type { SessionCipher } from "@runbooks/core/services/SessionCipher"
import { SystemTrust, type SystemTrustShape } from "@runbooks/core/services/SystemTrust"
import type { Trash } from "@runbooks/core/services/Trash"
import { SessionStore } from "@runbooks/core/sessionStore"
import { SettingsStore } from "@runbooks/core/settings"
import { ChildProcessSpawnerLive } from "@runbooks/platform-node/layers/ChildProcessSpawner"
import { GitCliClientLive } from "@runbooks/platform-node/layers/GitCliClient"
import { GitHubHttpClientLive } from "@runbooks/platform-node/layers/GitHubHttpClient"
import { GitLabHttpClientLive } from "@runbooks/platform-node/layers/GitLabHttpClient"
import {
  nodeCredentialProviders,
  type VendoredPlugins,
} from "@runbooks/platform-node/layers/NodeCredentialProviders"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { nodePreviewParser } from "@runbooks/platform-node/layers/NodePreviewParser"
import { nodeSessionDatabase } from "@runbooks/platform-node/layers/NodeSessionDatabase"
import { nodeSettingsFile } from "@runbooks/platform-node/layers/NodeSettingsFile"
import {
  type BoilerplateWasm,
  nodeWasmRuntime,
} from "@runbooks/platform-node/layers/NodeWasmRuntime"
import { ProcessEnvironmentLive } from "@runbooks/platform-node/layers/ProcessEnvironment"
import {
  type BoilerplateCli,
  wasmBoilerplate,
} from "@runbooks/platform-node/layers/WasmBoilerplate"
import { LAYOUT_FOLDER } from "./system/userData.ts"

export interface AppEngineOptions {
  readonly userData: string
  readonly legacySettings: string
  readonly appVersion: string
  readonly processEnvironment: Readonly<Record<string, string>>
  readonly liveEnvironment?: LiveEnvironment
  readonly watch: WatchMode
  readonly customCa?: Stream.Stream<CustomCaView>
  readonly systemTrust: SystemTrustShape
  readonly packaged: boolean
  readonly plugins: VendoredPlugins
  readonly sessionCipher: Layer.Layer<SessionCipher>
  readonly boilerplate: BoilerplateCli
  readonly boilerplateWasm: BoilerplateWasm
  readonly previewParserWorker: string
  readonly trash?: Layer.Layer<Trash>
  readonly remoteRunbooks?: Layer.Layer<RemoteRunbooks>
  readonly cliInstaller?: CliInstaller["Service"]
  readonly pathPicker?: PathPicker["Service"]
  readonly folderOpener?: FolderOpener["Service"]
  readonly recentSessions?: RecentSessions["Service"]
  readonly firstLaunch?: FirstLaunch["Service"]
}

export const FAKE_CREDENTIALS = "RUNBOOKS_FAKE_CREDENTIALS"

export const fakeCredentialsOn = (
  packaged: boolean,
  environment: Readonly<Record<string, string>>,
): boolean => !packaged && environment[FAKE_CREDENTIALS] === "1"

const credentialProviders = (
  options: AppEngineOptions,
): Layer.Layer<
  CredentialProviders,
  never,
  GitHubClient | GitLabClient | ProcessSpawner | FileSystem
> =>
  fakeCredentialsOn(options.packaged, options.processEnvironment)
    ? withInProcess(
        Rec.map(inProcessProviders, ({ faceValue }) => faceValue),
        fakeCredentialProviders(fakeScripts),
      )
    : withInProcess(
        Rec.map(inProcessProviders, ({ live }) => live),
        nodeCredentialProviders({
          plugins: options.plugins,
          runDir: path.join(options.userData, LAYOUT_FOLDER, "plugins"),
          caller: `runbooks/${options.appVersion}`,
          host: { platform: process.platform, arch: process.arch },
        }),
      ).pipe(Layer.provide(ProcessEnvironmentLive))

const withTrustedCustomCa = <A, E, R>(
  handlers: Layer.Layer<A, E, R>,
  changes: Stream.Stream<CustomCaView> | undefined,
): Layer.Layer<A, E, R> =>
  changes === undefined
    ? handlers
    : handlers.pipe(Layer.provide(Layer.succeed(TrustedCustomCa, TrustedCustomCa.of({ changes }))))

export const appEngine = (
  options: AppEngineOptions,
): Layer.Layer<EngineServed | AgentListener | Engine | RunbookReloads> =>
  withTrustedCustomCa(
    serveEngine({
      registry,
      appVersion: options.appVersion,
      workingFolders: path.join(options.userData, LAYOUT_FOLDER, "sessions", "dirs"),
      stateFolders: path.join(options.userData, LAYOUT_FOLDER, "sessions", "state"),
      processEnvironment: options.processEnvironment,
      ...(options.liveEnvironment === undefined
        ? {}
        : { liveEnvironment: options.liveEnvironment }),
      watch: options.watch,
    }),
    options.customCa,
  ).pipe(
    Layer.provide(
      SettingsStore.importing(options.legacySettings).pipe(
        Layer.provide(Layer.mergeAll(nodeSettingsFile(options.userData), NodeFileSystemLive)),
      ),
    ),
    Layer.provide(credentialProviders(options)),
    Layer.provide(
      SessionStore.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            nodeSessionDatabase(path.join(options.userData, LAYOUT_FOLDER, "sessions", "db")),
            options.sessionCipher,
          ),
        ),
      ),
    ),
    Layer.provide(
      wasmBoilerplate(options.boilerplate).pipe(
        Layer.provide(nodeWasmRuntime(options.boilerplateWasm)),
      ),
    ),
    Layer.provide(nodePreviewParser(options.previewParserWorker)),
    Layer.provide(
      Layer.mergeAll(
        GitCliClientLive.pipe(Layer.provide(ChildProcessSpawnerLive)),
        GitHubHttpClientLive,
        GitLabHttpClientLive,
      ),
    ),
    Layer.provide(Layer.mergeAll(NodeFileSystemLive, ChildProcessSpawnerLive)),
    Layer.provideMerge(AgentListener.layer),
    (engine) => (options.trash === undefined ? engine : Layer.provide(engine, options.trash)),
    (engine) =>
      options.remoteRunbooks === undefined ? engine : Layer.provide(engine, options.remoteRunbooks),
    (engine) =>
      options.cliInstaller === undefined
        ? engine
        : Layer.provide(engine, Layer.succeed(CliInstaller, options.cliInstaller)),
    (engine) =>
      options.pathPicker === undefined
        ? engine
        : Layer.provide(engine, Layer.succeed(PathPicker, options.pathPicker)),
    (engine) =>
      options.folderOpener === undefined
        ? engine
        : Layer.provide(engine, Layer.succeed(FolderOpener, options.folderOpener)),
    (engine) =>
      options.recentSessions === undefined
        ? engine
        : Layer.provide(engine, Layer.succeed(RecentSessions, options.recentSessions)),
    (engine) =>
      options.firstLaunch === undefined
        ? engine
        : Layer.provide(engine, Layer.succeed(FirstLaunch, options.firstLaunch)),
    Layer.provide(Layer.succeed(SystemTrust, options.systemTrust)),
  )
