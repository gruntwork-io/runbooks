import { Effect, PubSub, type Scope, Stream } from "effect"
import {
  APP_COMMANDS_HELD,
  type AppCommand,
  WINDOW_COMMANDS_HELD,
  type WindowCommand,
} from "../../engine/protocol.ts"

export interface CommandRelay<C extends string> {
  readonly send: (command: C) => Effect.Effect<void>
  readonly watch: Stream.Stream<{ readonly command: C }>
}

const makeCommandRelay = <C extends string>(options: {
  readonly held: number
}): Effect.Effect<CommandRelay<C>, never, Scope.Scope> =>
  Effect.gen(function* () {
    const sent = yield* PubSub.sliding<{ readonly command: C }>(options.held)
    yield* Effect.addFinalizer(() => PubSub.shutdown(sent))
    return {
      send: (command) => Effect.asVoid(PubSub.publish(sent, { command })),
      watch: Stream.fromPubSub(sent),
    }
  })

export const makeWindowCommandRelay = makeCommandRelay<WindowCommand>({
  held: WINDOW_COMMANDS_HELD,
})

export const makeAppCommandRelay = makeCommandRelay<AppCommand>({
  held: APP_COMMANDS_HELD,
})
