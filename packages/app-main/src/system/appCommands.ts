import { Effect, type Scope, Stream } from "effect"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { AppCommand, EngineServed } from "@runbooks/core/protocol"

export type AppCommandActions = { readonly [C in AppCommand]: () => void }

export const serveAppCommands = (
  actions: AppCommandActions,
  log: (line: string) => void,
): Effect.Effect<void, never, Scope.Scope | EngineServed> =>
  Effect.gen(function* () {
    const client = yield* makeInProcessClient("person")
    yield* Stream.runForEach(client.WatchAppCommands(), ({ command }) =>
      Effect.sync(() => {
        try {
          actions[command]()
        } catch (error) {
          log(`Main could not run ${command}: ${String(error)}`)
        }
      }),
    ).pipe(Effect.ignore, Effect.forkScoped)
  })
