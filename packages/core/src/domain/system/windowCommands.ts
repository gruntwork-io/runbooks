/**
 * The engine's relays of commands between main and the page: window
 * commands, from main to the page (`SendWindowCommand`,
 * `WatchWindowCommands`), and app commands, from the page to main
 * (`SendAppCommand`, `WatchAppCommands`). What a person sends, every watch
 * open then hears, once and in order. The engine keeps none for a watch
 * opened later. Each watch holds the latest `held` it has not read, so a
 * reader that stops reading holds no more. Both ends are a person's only.
 */
import { Effect, PubSub, type Scope, Stream } from "effect"
import {
  APP_COMMANDS_HELD,
  type AppCommand,
  Caller,
  type EngineCommand,
  Forbidden,
  WINDOW_COMMANDS_HELD,
  type WindowCommand,
} from "../../engine/protocol.ts"

export interface CommandRelay<C extends string> {
  readonly send: (command: C) => Effect.Effect<void, Forbidden, Caller>
  /** Ends when the relay's scope closes, as the engine stopping closes it. */
  readonly watch: Stream.Stream<{ readonly command: C }, Forbidden, Caller>
}

export type WindowCommandRelay = CommandRelay<WindowCommand>
export type AppCommandRelay = CommandRelay<AppCommand>

const personOnly = (command: EngineCommand["_tag"]) =>
  Effect.gen(function* () {
    const { origin } = yield* Caller
    if (origin !== "person") return yield* new Forbidden({ command, origin, reason: "personOnly" })
  })

/** A relay that lasts as long as the scope, served as `send` and `watch` name. */
const makeCommandRelay = <C extends string>(options: {
  readonly send: EngineCommand["_tag"]
  readonly watch: EngineCommand["_tag"]
  readonly held: number
}): Effect.Effect<CommandRelay<C>, never, Scope.Scope> =>
  Effect.gen(function* () {
    const sent = yield* PubSub.sliding<{ readonly command: C }>(options.held)
    // Ends every watch. A watch read through `Stream.interruptWhen`, as the
    // settings' is, would read one more ahead of its reader than it holds.
    yield* Effect.addFinalizer(() => PubSub.shutdown(sent))
    return {
      send: (command) =>
        Effect.andThen(personOnly(options.send), PubSub.publish(sent, { command })).pipe(
          Effect.asVoid,
        ),
      watch: Stream.unwrap(Effect.as(personOnly(options.watch), Stream.fromPubSub(sent))),
    }
  })

/** The relay of window commands, from main to the page. */
export const makeWindowCommandRelay = makeCommandRelay<WindowCommand>({
  send: "SendWindowCommand",
  watch: "WatchWindowCommands",
  held: WINDOW_COMMANDS_HELD,
})

/** The relay of app commands, from the page to main. */
export const makeAppCommandRelay = makeCommandRelay<AppCommand>({
  send: "SendAppCommand",
  watch: "WatchAppCommands",
  held: APP_COMMANDS_HELD,
})
