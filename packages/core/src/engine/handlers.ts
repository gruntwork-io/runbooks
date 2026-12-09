/**
 * The engine protocol's handlers: each command served by the `Engine`, the
 * settings commands by the `SettingsStore`, `WatchAgentListener` by the
 * `AgentListener` in context, the window and app commands by relays of the
 * handlers' own (`windowCommands.ts`), `OpenFromUrl` by the
 * `RemoteRunbooks` in context, or else by its default, which opens
 * nothing (`remoteRunbooks.ts`), `InstallCli` by the `CliInstaller` in
 * context, or else by its default, which installs nothing
 * (`cliInstaller.ts`), `PickPath` by the `PathPicker` in context, or else
 * by its default, which shows no dialog (`pathPicker.ts`),
 * `TakeLaunchNotice` by the `FirstLaunch` in context, or else by its
 * default, which gives none (`firstLaunch.ts`), and the custom CA by the
 * `TrustedCustomCa` in context, or else by its default, which reads the
 * file through the `FileSystem` (`customCa.ts`), behind the agent access check
 * (`AgentAccessMiddleware`), which tells that store of each agent command
 * it lets through. Every transport serves this one layer: the in-process
 * transport here, and IPC and MCP (phase 3). A transport adds only
 * `CallerMiddleware`, which says who is calling.
 */
import { Effect, Layer, Option, Stream } from "effect"
import type { Registry } from "@runbooks/blocks-core/registry"
import { actionOf, AgentListener, NEVER_LISTENING } from "../domain/agentAccess/listener.ts"
import { CliInstaller } from "../domain/system/cliInstaller.ts"
import { PathPicker } from "../domain/system/pathPicker.ts"
import { TrustedCustomCa, trustedCustomCaView } from "../domain/system/customCa.ts"
import { FirstLaunch } from "../domain/system/firstLaunch.ts"
import { RemoteRunbooks } from "../domain/system/remoteRunbooks.ts"
import type { FileSystem } from "../services/FileSystem.ts"
import { Engine, type EngineOptions } from "./engine.ts"
import {
  AgentAccessMiddleware,
  Caller,
  EngineProtocol,
  type EngineServed,
  Forbidden,
  type Origin,
  type SettingsView,
} from "./protocol.ts"
import { SettingsStore } from "./settings.ts"
import { makeAppCommandRelay, makeWindowCommandRelay } from "../domain/system/windowCommands.ts"

/**
 * An agent's command, while the settings say agents may not drive the app,
 * is `Forbidden`. One it lets through, the store of agent access, where
 * there is one, hears of as it arrives, and, once the engine has taken one
 * that changes something, of what it did: its command and the block it
 * named (`actionOf`), so a block the session has.
 */
const agentAccess = Layer.effect(
  AgentAccessMiddleware,
  Effect.gen(function* () {
    const settings = yield* SettingsStore
    const seen = Option.match(yield* Effect.serviceOption(AgentListener), {
      onNone: () => () => Effect.void,
      onSome: (store) => store.seen,
    })
    return AgentAccessMiddleware.of((effect, { rpc, payload }) =>
      Effect.gen(function* () {
        const { origin } = yield* Caller
        switch (origin) {
          case "person":
            return yield* effect
          case "agent": {
            if (!(yield* settings.get).settings.agentAccess)
              return yield* new Forbidden({ command: rpc._tag, origin, reason: "agentAccessOff" })
            yield* seen(undefined)
            const action = actionOf(rpc._tag, payload)
            return yield* action === undefined ? effect : Effect.tap(effect, () => seen(action))
          }
        }
      }),
    )
  }),
)

/**
 * The settings as `origin` reads them. The runbooks a person hid notes in
 * name the runbooks they opened, and where they keep them: an agent's
 * settings list none.
 */
const readBy =
  (origin: Origin) =>
  (view: SettingsView): SettingsView =>
    origin === "person" ? view : { ...view, settings: { ...view.settings, hiddenInRunbooks: [] } }

const handlers = EngineProtocol.toLayer(
  Effect.gen(function* () {
    const engine = yield* Engine
    const settings = yield* SettingsStore
    // Only the app listens for agents, and provides one. No other engine does.
    const listener = Option.match(yield* Effect.serviceOption(AgentListener), {
      onNone: () => NEVER_LISTENING,
      onSome: ({ watch }) => watch,
    })
    const windowCommands = yield* makeWindowCommandRelay
    const appCommands = yield* makeAppCommandRelay
    // Only the app's main opens a runbook from a URL, and provides what does.
    const remoteRunbooks = Option.getOrElse(
      yield* Effect.serviceOption(RemoteRunbooks),
      () => RemoteRunbooks.none,
    )
    // Only the app's main installs the `runbooks` command, and provides what does.
    const cliInstaller = Option.getOrElse(
      yield* Effect.serviceOption(CliInstaller),
      () => CliInstaller.none,
    )
    // Only the app's main shows the OS's dialog to pick a path, and provides what does.
    const pathPicker = Option.getOrElse(
      yield* Effect.serviceOption(PathPicker),
      () => PathPicker.none,
    )
    // Only the app's main opens a runbook its launch names, and keeps why one didn't.
    const firstLaunch = Option.getOrElse(
      yield* Effect.serviceOption(FirstLaunch),
      () => FirstLaunch.none,
    )
    // Only the app's main trusts a custom CA, and provides what it trusts.
    // Every other engine reads the file the settings name, as asked.
    const trusted = yield* Option.match(yield* Effect.serviceOption(TrustedCustomCa), {
      onSome: Effect.succeed,
      onNone: () =>
        Effect.service(TrustedCustomCa).pipe(Effect.provide(TrustedCustomCa.readingTheFile)),
    })
    const caBundleFile = Effect.map(settings.get, ({ settings: now }) => now.caBundleFile)
    /**
     * The custom CA as main trusts it, read once per change of the setting,
     * once main has read the file the setting names now.
     */
    const getCustomCa = Effect.gen(function* () {
      const { origin } = yield* Caller
      if (origin !== "person")
        return yield* new Forbidden({ command: "GetCustomCa", origin, reason: "personOnly" })
      return yield* trustedCustomCaView(trusted.changes, caBundleFile)
    })
    return EngineProtocol.of({
      OpenSession: engine.openSession,
      CloseSession: engine.closeSession,
      ListSessions: () => engine.listSessions,
      GetSession: engine.getSession,
      GetDocument: engine.getDocument,
      TrustSession: engine.trustSession,
      ForgetTrust: engine.forgetTrust,
      RenameSession: engine.renameSession,
      ListSavedSessions: engine.listSavedSessions,
      LaunchRunbook: engine.launchRunbook,
      GetSessionFolder: engine.getSessionFolder,
      ResumeSession: engine.resumeSession,
      ResetSession: engine.resetSession,
      DeleteSavedSession: engine.deleteSavedSession,
      Events: engine.events,
      ReadEvents: engine.readEvents,
      GetBlock: engine.getBlock,
      GetScriptFiles: engine.getScriptFiles,
      GetNextFiles: engine.getNextFiles,
      GetGeneratedFiles: engine.getGeneratedFiles,
      ReviewGeneratedFiles: engine.reviewGeneratedFiles,
      GetRepositories: engine.getRepositories,
      GetRepositoryChanges: engine.getRepositoryChanges,
      GetRepositoryInfo: engine.getRepositoryInfo,
      GetRepositoryFolder: engine.getRepositoryFolder,
      GetRepositoryFile: engine.getRepositoryFile,
      Lookup: engine.lookup,
      PreviewMarkdown: engine.previewMarkdown,
      SetValues: engine.setValues,
      EnterOutputs: engine.enterOutputs,
      MarkDone: engine.markDone,
      ConfirmValues: engine.confirmValues,
      RunBlock: engine.runBlock,
      CancelBlock: engine.cancelBlock,
      ResetBlock: engine.resetBlock,
      ReloadFiles: engine.reloadFiles,
      WaitForBlock: engine.waitForBlock,
      GetOutputs: engine.getOutputs,
      ActOnCredential: engine.actOnCredential,
      ResolveApproval: engine.resolveApproval,
      GetSettings: () =>
        Effect.gen(function* () {
          const { origin } = yield* Caller
          return readBy(origin)(yield* settings.get)
        }),
      ChangeSettings: ({ changes }) => settings.change(changes),
      HideInRunbook: ({ session, key }) =>
        Effect.gen(function* () {
          const { origin } = yield* Caller
          if (origin !== "person")
            return yield* new Forbidden({ command: "HideInRunbook", origin, reason: "personOnly" })
          const { path } = yield* engine.getSession({ session })
          return yield* settings.hide(path, key)
        }),
      WatchSettings: () =>
        Stream.unwrap(
          Effect.gen(function* () {
            const { origin } = yield* Caller
            return Stream.map(settings.watch, readBy(origin))
          }),
        ),
      // Person only: the store says what agents do, which is the person's to watch.
      WatchAgentListener: () =>
        Stream.unwrap(
          Effect.gen(function* () {
            const { origin } = yield* Caller
            if (origin !== "person")
              return yield* new Forbidden({
                command: "WatchAgentListener",
                origin,
                reason: "personOnly",
              })
            return listener
          }),
        ),
      WatchLoginPath: () => engine.watchLoginPath,
      SendWindowCommand: ({ command }) => windowCommands.send(command),
      WatchWindowCommands: () => windowCommands.watch,
      SendAppCommand: ({ command }) => appCommands.send(command),
      WatchAppCommands: () => appCommands.watch,
      OpenFromUrl: ({ source }) =>
        Effect.gen(function* () {
          const { origin } = yield* Caller
          if (origin !== "person")
            return yield* new Forbidden({ command: "OpenFromUrl", origin, reason: "personOnly" })
          return yield* remoteRunbooks.open(source)
        }),
      InstallCli: () =>
        Effect.gen(function* () {
          const { origin } = yield* Caller
          if (origin !== "person")
            return yield* new Forbidden({ command: "InstallCli", origin, reason: "personOnly" })
          return yield* cliInstaller.install
        }),
      PickPath: ({ kind, startIn }) =>
        Effect.gen(function* () {
          const { origin } = yield* Caller
          if (origin !== "person")
            return yield* new Forbidden({ command: "PickPath", origin, reason: "personOnly" })
          return yield* pathPicker.pick(startIn === undefined ? { kind } : { kind, startIn })
        }),
      GetCustomCa: () => getCustomCa,
      TakeLaunchNotice: () =>
        Effect.gen(function* () {
          const { origin } = yield* Caller
          if (origin !== "person")
            return yield* new Forbidden({
              command: "TakeLaunchNotice",
              origin,
              reason: "personOnly",
            })
          return yield* firstLaunch.takeNotice
        }),
    })
  }),
)

export const EngineHandlers: Layer.Layer<EngineServed, never, Engine | SettingsStore | FileSystem> =
  Layer.merge(handlers, agentAccess)

/** What an entry point gives `serveEngine` as `liveEnvironment`, and what its read of PATH gives. */
export type { LiveEnvironment } from "./engine.ts"
export type { PathNotRead } from "./env.ts"

/**
 * `EngineHandlers` over an engine of their own, made from `options`: what an
 * entry point serves. The `Engine` stays inside the layer, so a client
 * drives it only through the protocol.
 */
export const serveEngine = <R extends Registry>(options: EngineOptions<R>) =>
  EngineHandlers.pipe(Layer.provide(Engine.layer(options)))
