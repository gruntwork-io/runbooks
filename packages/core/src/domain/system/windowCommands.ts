/**
 * The engine's relay of window commands, from main to the page
 * (`SendWindowCommand`, `WatchWindowCommands`): what a person sends, every
 * watch open then hears, once and in order. The engine keeps none for a
 * watch opened later. Each watch holds the latest `WINDOW_COMMANDS_HELD`
 * it has not read, so a page that stops reading holds no more. Both are
 * a person's only.
 */
import { Effect, PubSub, type Scope, Stream } from "effect"
import {
  Caller,
  Forbidden,
  WINDOW_COMMANDS_HELD,
  type WindowCommand,
  type WindowCommandSent,
} from "../../engine/protocol.ts"

export interface WindowCommandRelay {
  readonly send: (command: WindowCommand) => Effect.Effect<void, Forbidden, Caller>
  /** Ends when the relay's scope closes, as the engine stopping closes it. */
  readonly watch: Stream.Stream<WindowCommandSent, Forbidden, Caller>
}

const personOnly = (command: "SendWindowCommand" | "WatchWindowCommands") =>
  Effect.gen(function* () {
    const { origin } = yield* Caller
    if (origin !== "person") return yield* new Forbidden({ command, origin, reason: "personOnly" })
  })

/** A relay that lasts as long as the scope. */
export const makeWindowCommandRelay: Effect.Effect<WindowCommandRelay, never, Scope.Scope> =
  Effect.gen(function* () {
    const sent = yield* PubSub.sliding<WindowCommandSent>(WINDOW_COMMANDS_HELD)
    // Ends every watch. A watch read through `Stream.interruptWhen`, as the
    // settings' is, would read one more ahead of its reader than it holds.
    yield* Effect.addFinalizer(() => PubSub.shutdown(sent))
    return {
      send: (command) =>
        Effect.andThen(personOnly("SendWindowCommand"), PubSub.publish(sent, { command })).pipe(
          Effect.asVoid,
        ),
      watch: Stream.unwrap(Effect.as(personOnly("WatchWindowCommands"), Stream.fromPubSub(sent))),
    }
  })
