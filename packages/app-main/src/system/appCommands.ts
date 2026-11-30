/**
 * The app commands the window sends main (`WatchAppCommands`): main runs
 * each with the same action its menu item runs, so a button in the window
 * and the menu do one thing. Each package gives the actions for its own
 * ids; main.ts collects them.
 */
import { Effect, type Scope, Stream } from "effect"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { AppCommand, EngineServed } from "@runbooks/core/protocol"

/** What main does for each app command a package has given an action. */
export type AppCommandActions = { readonly [C in AppCommand]?: () => void }

/**
 * Runs the action `actions` gives for each app command the window sends,
 * in order, until the scope closes. One with no action, or whose action
 * throws, goes to `log`, and the next still runs.
 */
export const serveAppCommands = (
  actions: AppCommandActions,
  log: (line: string) => void,
): Effect.Effect<void, never, Scope.Scope | EngineServed> =>
  Effect.gen(function* () {
    const client = yield* makeInProcessClient("person")
    yield* Stream.runForEach(client.WatchAppCommands(), ({ command }) =>
      Effect.sync(() => {
        const action = actions[command]
        if (action === undefined) return log(`Main has nothing to run for ${command} yet.`)
        try {
          action()
        } catch (error) {
          log(`Main could not run ${command}: ${String(error)}`)
        }
      }),
    ).pipe(
      // The engine stopping ends the watch, and with it the app.
      Effect.ignore,
      Effect.forkScoped,
    )
  })
