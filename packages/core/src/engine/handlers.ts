import { Effect, Layer, Option, Stream } from "effect"
import type { Registry } from "@runbooks/blocks-core/registry"
import { actionOf, AgentListener, NEVER_LISTENING } from "../domain/agentAccess/listener.ts"
import { CliInstaller } from "../domain/system/cliInstaller.ts"
import { FolderOpener } from "../domain/system/folderOpener.ts"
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

const readBy =
  (origin: Origin) =>
  (view: SettingsView): SettingsView =>
    origin === "person" ? view : { ...view, settings: { ...view.settings, hiddenInRunbooks: [] } }

const handlers = EngineProtocol.toLayer(
  Effect.gen(function* () {
    const engine = yield* Engine
    const settings = yield* SettingsStore
    // Only the app's main provides the agent listener, URL opener, CLI installer, path picker, folder opener, launch notice and custom CA trust; every other engine takes each one's default.
    const listener = Option.match(yield* Effect.serviceOption(AgentListener), {
      onNone: () => NEVER_LISTENING,
      onSome: ({ watch }) => watch,
    })
    const windowCommands = yield* makeWindowCommandRelay
    const appCommands = yield* makeAppCommandRelay
    const remoteRunbooks = Option.getOrElse(
      yield* Effect.serviceOption(RemoteRunbooks),
      () => RemoteRunbooks.none,
    )
    const cliInstaller = Option.getOrElse(
      yield* Effect.serviceOption(CliInstaller),
      () => CliInstaller.none,
    )
    const pathPicker = Option.getOrElse(
      yield* Effect.serviceOption(PathPicker),
      () => PathPicker.none,
    )
    const folderOpener = Option.getOrElse(
      yield* Effect.serviceOption(FolderOpener),
      () => FolderOpener.none,
    )
    const firstLaunch = Option.getOrElse(
      yield* Effect.serviceOption(FirstLaunch),
      () => FirstLaunch.none,
    )
    const trusted = yield* Option.match(yield* Effect.serviceOption(TrustedCustomCa), {
      onSome: Effect.succeed,
      onNone: () =>
        Effect.service(TrustedCustomCa).pipe(Effect.provide(TrustedCustomCa.readingTheFile)),
    })
    const caBundleFile = Effect.map(settings.get, ({ settings: now }) => now.caBundleFile)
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
      OpenSessionFolder: ({ session }) =>
        Effect.gen(function* () {
          const { origin } = yield* Caller
          if (origin !== "person")
            return yield* new Forbidden({
              command: "OpenSessionFolder",
              origin,
              reason: "personOnly",
            })
          const { folder } = yield* engine.getSessionFolder({ session })
          return yield* folderOpener.open(folder)
        }),
      ShowRunbookFile: ({ session }) =>
        Effect.gen(function* () {
          const { origin } = yield* Caller
          if (origin !== "person")
            return yield* new Forbidden({
              command: "ShowRunbookFile",
              origin,
              reason: "personOnly",
            })
          const { path } = yield* engine.getSession({ session })
          return yield* folderOpener.showFile(path)
        }),
      ResumeSession: engine.resumeSession,
      ResetSession: engine.resetSession,
      DeleteSavedSession: engine.deleteSavedSession,
      Events: engine.events,
      ReadEvents: engine.readEvents,
      GetBlock: engine.getBlock,
      GetScriptFiles: engine.getScriptFiles,
      GetNextFiles: engine.getNextFiles,
      AcceptNextFiles: engine.acceptNextFiles,
      KeepNextFiles: engine.keepNextFiles,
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
      TickItem: engine.tickItem,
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

export { Engine, type LiveEnvironment } from "./engine.ts"
export type { PathNotRead } from "./env.ts"

export const serveEngine = <R extends Registry>(options: EngineOptions<R>) =>
  EngineHandlers.pipe(Layer.provideMerge(Engine.layer(options)))
