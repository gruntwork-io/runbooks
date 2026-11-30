/**
 * The engine protocol's handlers: each command served by the `Engine`, the
 * settings commands by the `SettingsStore`, and the window commands by a
 * relay of the handlers' own (`windowCommands.ts`), behind the agent access
 * check (`AgentAccessMiddleware`). Every transport serves this one layer:
 * the in-process transport here, and IPC and MCP (phase 3). A transport
 * adds only `CallerMiddleware`, which says who is calling.
 */
import { Effect, Layer } from "effect"
import type { Registry } from "@runbooks/blocks-core/registry"
import { Engine, type EngineOptions } from "./engine.ts"
import {
  AgentAccessMiddleware,
  Caller,
  EngineProtocol,
  type EngineServed,
  Forbidden,
} from "./protocol.ts"
import { SettingsStore } from "./settings.ts"
import { makeWindowCommandRelay } from "../domain/system/windowCommands.ts"

/** An agent's command, while the settings say agents may not drive the app, is `Forbidden`. */
const agentAccess = Layer.effect(
  AgentAccessMiddleware,
  Effect.gen(function* () {
    const settings = yield* SettingsStore
    return AgentAccessMiddleware.of((effect, { rpc }) =>
      Effect.gen(function* () {
        const { origin } = yield* Caller
        switch (origin) {
          case "person":
            return yield* effect
          case "agent":
            if (!(yield* settings.get).settings.agentAccess)
              return yield* new Forbidden({ command: rpc._tag, origin, reason: "agentAccessOff" })
            return yield* effect
        }
      }),
    )
  }),
)

const handlers = EngineProtocol.toLayer(
  Effect.gen(function* () {
    const engine = yield* Engine
    const settings = yield* SettingsStore
    const windowCommands = yield* makeWindowCommandRelay
    return EngineProtocol.of({
      OpenSession: engine.openSession,
      CloseSession: engine.closeSession,
      ListSessions: () => engine.listSessions,
      GetSession: engine.getSession,
      GetDocument: engine.getDocument,
      TrustSession: engine.trustSession,
      Events: engine.events,
      ReadEvents: engine.readEvents,
      GetBlock: engine.getBlock,
      GetScriptFiles: engine.getScriptFiles,
      SetValues: engine.setValues,
      ConfirmValues: engine.confirmValues,
      RunBlock: engine.runBlock,
      CancelBlock: engine.cancelBlock,
      ResetBlock: engine.resetBlock,
      ReloadFiles: engine.reloadFiles,
      WaitForBlock: engine.waitForBlock,
      GetOutputs: engine.getOutputs,
      ActOnCredential: engine.actOnCredential,
      ResolveApproval: engine.resolveApproval,
      GetSettings: () => settings.get,
      ChangeSettings: ({ changes }) => settings.change(changes),
      WatchSettings: () => settings.watch,
      SendWindowCommand: ({ command }) => windowCommands.send(command),
      WatchWindowCommands: () => windowCommands.watch,
    })
  }),
)

export const EngineHandlers: Layer.Layer<EngineServed, never, Engine | SettingsStore> = Layer.merge(
  handlers,
  agentAccess,
)

/**
 * `EngineHandlers` over an engine of their own, made from `options`: what an
 * entry point serves. The `Engine` stays inside the layer, so a client
 * drives it only through the protocol.
 */
export const serveEngine = <R extends Registry>(options: EngineOptions<R>) =>
  EngineHandlers.pipe(Layer.provide(Engine.layer(options)))
