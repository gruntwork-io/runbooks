/**
 * What the engine serves of agent access (`WatchAgentListener`): where
 * agents reach the app, as the app's MCP listener says it, and whether an
 * agent is acting. The app provides the store (`AgentListener.layer`) to
 * its engine and to its listener, which sets it as it starts, fails and
 * stops. An engine with none, as the CLI's, serves `NEVER_LISTENING`.
 */
import { Context, Deferred, Effect, Layer, Option, PubSub, Stream } from "effect"
import type { AgentAccessState, AgentListenerView } from "../../engine/protocol.ts"

export const NOT_LISTENING: AgentListenerView = { _tag: "NotListening" }

export interface AgentListenerShape {
  /**
   * Agent access now, then again after each change: the latest only for a
   * reader that falls behind. It ends when the store closes.
   */
  readonly watch: Stream.Stream<AgentAccessState>
  /** Says where agents reach the app now. */
  readonly set: (view: AgentListenerView) => Effect.Effect<void>
}

export class AgentListener extends Context.Service<AgentListener, AgentListenerShape>()(
  "@runbooks/core/domain/agentAccess/AgentListener",
) {
  /** A store that is not listening until it is set. */
  static readonly layer: Layer.Layer<AgentListener> = Layer.effect(
    AgentListener,
    Effect.gen(function* () {
      let view = NOT_LISTENING
      /** Wakes each `watch` reader. Each keeps one pending wake at most. */
      const changed = yield* PubSub.sliding<void>(1)
      const closed = yield* Deferred.make<void>()
      yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined))
      return AgentListener.of({
        set: (next) =>
          Effect.andThen(
            Effect.sync(() => {
              view = next
            }),
            PubSub.publish(changed, undefined),
          ),
        watch: Stream.unwrap(
          Effect.map(PubSub.subscribe(changed), (wake) =>
            Stream.paginate(true, (first: boolean) =>
              Effect.map(
                first ? Effect.void : PubSub.take(wake),
                () => [[{ listener: view, agent: null }], Option.some(false)] as const,
              ),
            ),
          ),
        ).pipe(Stream.interruptWhen(Deferred.await(closed))),
      })
    }),
  )
}

/** What an engine with no listener serves: not listening, and no agent, until the engine stops. */
export const NEVER_LISTENING: Stream.Stream<AgentAccessState> = Stream.concat(
  Stream.succeed({ listener: NOT_LISTENING, agent: null }),
  Stream.never,
)
