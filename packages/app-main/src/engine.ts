/**
 * The engine the window drives: `serveEngine` over the blocks' registry and
 * the Node layers, as the CLI's entry points build theirs. What it keeps
 * goes in the app's user data folder, which the entry point passes in, and
 * where today's app keeps its own data too:
 *
 * - `settings.json`, the settings store's file. On a start with no
 *   settings file, the store keeps what today's app's own files hold: the
 *   theme, the custom CA and agent access (`legacySettings`, below). It
 *   writes none of today's files.
 * - `v1/sessions/db/sessions.db`, the sessions database
 *   (`nodeSessionDatabase`): what each session saves, so that opening its
 *   runbook again resumes it. Each payload is encrypted with the cipher the
 *   entry point passes in (`sessionCipher.ts`), and none is saved where it
 *   gives none. Where the file cannot be used, this run's sessions are kept
 *   in memory, with a warning. Today's app's database is
 *   `v0/sessions/db/sessions.db`, which this app can't read and never
 *   opens, so it keeps its own (`LAYOUT_FOLDER`). The engine leaves today's
 *   as it is; a packaged app's main removes it (`removeTodaysSessions`).
 * - `v1/sessions/dirs` and `v1/sessions/state`: each session's working
 *   folder and credential provider state, by session id. At each start the
 *   engine drops, with their folders, the sessions retention names
 *   (`SessionStore.expired`): unused for `MAX_SESSION_AGE_MILLIS`, or past
 *   the `MAX_KEPT_SESSIONS` used last. A working folder it drops, as one
 *   the person deletes, goes to the trash the entry point passes in
 *   (`sessions/trash.ts`).
 * - `v1/plugins`: where the transport owner copies each credential plugin
 *   it starts, a folder of its own per start, removed when it stops.
 *
 * It also gives the store of where agents reach the app (`AgentListener`),
 * which the engine serves and the app's listener sets (`agentAccess.ts`).
 *
 * The providers in `@runbooks/blocks/inProcess` run in process, live:
 * GitAuth's `git` checks each token with its host, reads gh's and glab's
 * logins, and offers Sign in with GitHub. Every other credential block
 * signs in through the plugin its provider names, from the vendored plugins
 * the entry point gives (`nodeCredentialProviders`). In dev mode
 * (`fakeCredentialsOn`), credential blocks sign in against the fakes
 * (`@runbooks/blocks/fakes`), which run in memory and start no binary, and
 * the in-process providers take what they find at face value, as `runbooks
 * test` does: `git` asks no host and runs neither CLI.
 */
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
import { PathPicker } from "@runbooks/core/domain/system/pathPicker"
import type { RemoteRunbooks } from "@runbooks/core/domain/system/remoteRunbooks"
import { TrustedCustomCa } from "@runbooks/core/domain/system/customCa"
import { type LiveEnvironment, serveEngine } from "@runbooks/core/handlers"
import type { CustomCaView, EngineServed } from "@runbooks/core/protocol"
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
  /** The app's user data folder. */
  readonly userData: string
  /**
   * The folder today's app's settings files are in: the app's user data
   * folder, which today's app shares. On a start with no settings file,
   * the settings store keeps what today's files there hold: the
   * theme, the custom CA and agent access (`legacySettings.ts`).
   */
  readonly legacySettings: string
  /** Checked against a runbook's `runbooks:` requirement. */
  readonly appVersion: string
  /** The app's process environment, read at the entry point. */
  readonly processEnvironment: Readonly<Record<string, string>>
  /**
   * What main sets over it later, read as each run starts, and its reads of
   * PATH for the runs that ask for one (`LiveEnvironment`).
   */
  readonly liveEnvironment?: LiveEnvironment
  /**
   * The custom CA main trusts, then each change of it, which `GetCustomCa`
   * waits on and answers (`TrustedCustomCa`): main's trust's `changes`.
   * Absent: GetCustomCa reads the file the settings name.
   */
  readonly customCa?: Stream.Stream<CustomCaView>
  /**
   * What reads the OS trust store again: main's trust (`MainTrust`). The
   * engine reads it on a sign-in block's Check again, and GitAuth's provider
   * and the pull request blocks after a certificate failure. Required: an
   * engine with none gives the words of `runbooks mcp`, which this app's
   * engine never is.
   */
  readonly systemTrust: SystemTrustShape
  /**
   * Whether the app is packaged: Electron's `app.isPackaged`, which an
   * environment can set true with ELECTRON_FORCE_IS_PACKAGED, and an app so
   * forced takes the packaged paths. A packaged app's credential blocks
   * sign in through the plugins whatever `processEnvironment` holds. An
   * unpackaged one's sign in against the fakes when it holds
   * RUNBOOKS_FAKE_CREDENTIALS=1 (`fakeCredentialsOn`).
   */
  readonly packaged: boolean
  /** The vendored credential plugins the other blocks sign in through, outside dev mode: `appPlugins`. */
  readonly plugins: VendoredPlugins
  /** What encrypts each saved session's payloads: in the app, `safeStorageCipher`. */
  readonly sessionCipher: Layer.Layer<SessionCipher>
  /** The vendored boilerplate CLI, which a task that renders a template runs. */
  readonly boilerplate: BoilerplateCli
  /** The vendored boilerplate WASM, from the CLI's release, which renders a single template in process. */
  readonly boilerplateWasm: BoilerplateWasm
  /**
   * The worker script that reads a person's preview (`PreviewMarkdown`)
   * off the engine's thread, which stops it at a deadline: in the app,
   * previewParserWorker.js, built beside main (`nodePreviewParser`).
   */
  readonly previewParserWorker: string
  /** Where a session's working folder goes when it is deleted: in the app, `appTrash`. None deletes it. */
  readonly trash?: Layer.Layer<Trash>
  /**
   * What opens a runbook from a URL (`OpenFromUrl`): in the app,
   * `remoteRunbooksLayer`. Absent, the engine opens none.
   */
  readonly remoteRunbooks?: Layer.Layer<RemoteRunbooks>
  /**
   * What installs the `runbooks` command for the window (`InstallCli`): in
   * the app, `cliActions`' installer. Absent, the engine installs none.
   */
  readonly cliInstaller?: CliInstaller["Service"]
  /**
   * What shows the OS's dialog for the window to pick a path (`PickPath`):
   * in the app, `dialogPathPicker`. Absent, the engine shows none.
   */
  readonly pathPicker?: PathPicker["Service"]
  /**
   * Why the app's own launch did not open, for the window to take once
   * (`TakeLaunchNotice`): in the app, `firstLaunchNotice`'s service.
   * Absent, the engine gives none.
   */
  readonly firstLaunch?: FirstLaunch["Service"]
}

/** The variable that asks an app that is not packaged for the fake credential providers. */
export const FAKE_CREDENTIALS = "RUNBOOKS_FAKE_CREDENTIALS"

/**
 * The dev mode: whether credential blocks sign in against the fakes. Only
 * an app that is not packaged (Electron's `app.isPackaged`, which
 * ELECTRON_FORCE_IS_PACKAGED sets true, and such an app never has the dev
 * mode), started with RUNBOOKS_FAKE_CREDENTIALS=1. A packaged app never
 * does, whatever its environment says.
 */
export const fakeCredentialsOn = (
  packaged: boolean,
  environment: Readonly<Record<string, string>>,
): boolean => !packaged && environment[FAKE_CREDENTIALS] === "1"

/**
 * What credential blocks sign in with, in dev mode or not. Outside dev mode,
 * the in-process providers are live: `git` checks a token with the GitHub
 * and GitLab clients the engine's tasks use, which `appEngine` provides
 * once, below this layer, so the provider and a pull request block share
 * one of each. The others are the plugins, each start copied into
 * `v1/plugins` in the user data folder.
 */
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

/** `handlers`, with the custom CA main trusts for GetCustomCa, when main gives it. */
const withTrustedCustomCa = <A, E, R>(
  handlers: Layer.Layer<A, E, R>,
  changes: Stream.Stream<CustomCaView> | undefined,
): Layer.Layer<A, E, R> =>
  changes === undefined
    ? handlers
    : handlers.pipe(Layer.provide(Layer.succeed(TrustedCustomCa, TrustedCustomCa.of({ changes }))))

/** The engine's protocol handlers, over an engine of their own, and the listener's store. */
export const appEngine = (options: AppEngineOptions): Layer.Layer<EngineServed | AgentListener> =>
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
      options.firstLaunch === undefined
        ? engine
        : Layer.provide(engine, Layer.succeed(FirstLaunch, options.firstLaunch)),
    Layer.provide(Layer.succeed(SystemTrust, options.systemTrust)),
  )
