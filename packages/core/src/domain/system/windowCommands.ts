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
  readonly watch: Stream.Stream<{ readonly command: C }, Forbidden, Caller>
}

export type WindowCommandRelay = CommandRelay<WindowCommand>

const personOnly = (command: EngineCommand["_tag"]) =>
  Effect.gen(function* () {
    const { origin } = yield* Caller
    if (origin !== "person") return yield* new Forbidden({ command, origin, reason: "personOnly" })
  })

const makeCommandRelay = <C extends string>(options: {
  readonly send: EngineCommand["_tag"]
  readonly watch: EngineCommand["_tag"]
  readonly held: number
}): Effect.Effect<CommandRelay<C>, never, Scope.Scope> =>
  Effect.gen(function* () {
    const sent = yield* PubSub.sliding<{ readonly command: C }>(options.held)
    yield* Effect.addFinalizer(() => PubSub.shutdown(sent))
    return {
      send: (command) =>
        Effect.andThen(personOnly(options.send), PubSub.publish(sent, { command })).pipe(
          Effect.asVoid,
        ),
      watch: Stream.unwrap(Effect.as(personOnly(options.watch), Stream.fromPubSub(sent))),
    }
  })

export const makeWindowCommandRelay = makeCommandRelay<WindowCommand>({
  send: "SendWindowCommand",
  watch: "WatchWindowCommands",
  held: WINDOW_COMMANDS_HELD,
})

export const makeAppCommandRelay = makeCommandRelay<AppCommand>({
  send: "SendAppCommand",
  watch: "WatchAppCommands",
  held: APP_COMMANDS_HELD,
})
