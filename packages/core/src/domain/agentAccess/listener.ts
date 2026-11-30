/**
 * What the engine serves of agent access (`WatchAgentListener`): where
 * agents reach the app, as the app's MCP listener says it, and whether an
 * agent is acting. The app provides the store (`AgentListener.layer`) to
 * its engine and to its listener, which sets it as it starts, fails and
 * stops. The engine's agent access check (`AgentAccessMiddleware`) tells
 * it of each agent command it lets through (`seen`). An engine with none,
 * as the CLI's, serves `NEVER_LISTENING`.
 *
 * It keeps one record of agents, the latest, and no queue: whether one sent
 * a command in the last `ACTIVE_FOR`, and what one last did that changes
 * something (`AgentAction`), which names a command and a block, nothing
 * else an agent sent.
 */
import {
  Context,
  Deferred,
  Duration,
  Effect,
  FiberHandle,
  Layer,
  Option,
  PubSub,
  Schema,
  Stream,
} from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import {
  AGENT_ACTIONS,
  type AgentAccessState,
  type AgentAction,
  type AgentListenerView,
} from "../../engine/protocol.ts"

export const NOT_LISTENING: AgentListenerView = { _tag: "NotListening" }

/**
 * How long after an agent's last command the window says one is connected,
 * as today's does (web/src/contexts/AgentBridgeContext.tsx's ACTIVE_FOR_MS).
 */
export const ACTIVE_FOR = Duration.minutes(2)

export interface AgentListenerShape {
  /**
   * Agent access now, then again after each change: the latest only for a
   * reader that falls behind. It ends when the store closes.
   */
  readonly watch: Stream.Stream<AgentAccessState>
  /** Says where agents reach the app now. */
  readonly set: (view: AgentListenerView) => Effect.Effect<void>
  /**
   * An agent's command: an agent is acting for `ACTIVE_FOR` from now, and,
   * given an `action`, that is what it last did.
   */
  readonly seen: (action: AgentAction | undefined) => Effect.Effect<void>
}

const isAction = (command: string): command is AgentAction["command"] =>
  (AGENT_ACTIONS as ReadonlyArray<string>).includes(command)
const isBlockId = Schema.is(BlockId)

/**
 * What an agent did, sending `command` with `payload`, if it changes
 * something: the command, and the payload's `block` if it names one. Not a
 * path, a value or an action.
 */
export const actionOf = (command: string, payload: unknown): AgentAction | undefined => {
  if (!isAction(command)) return undefined
  const block =
    typeof payload === "object" && payload !== null && "block" in payload ? payload.block : null
  return { command, block: isBlockId(block) ? block : null }
}

export class AgentListener extends Context.Service<AgentListener, AgentListenerShape>()(
  "@runbooks/core/domain/agentAccess/AgentListener",
) {
  /** A store that is not listening, with no agent acting, until it is told otherwise. */
  static readonly layer: Layer.Layer<AgentListener> = Layer.effect(
    AgentListener,
    Effect.gen(function* () {
      let view = NOT_LISTENING
      let acting = false
      let lastAction: AgentAction | null = null
      /** Wakes each `watch` reader. Each keeps one pending wake at most. */
      const changed = yield* PubSub.sliding<void>(1)
      const changes = Effect.asVoid(PubSub.publish(changed, undefined))
      /** Ends the acting `ACTIVE_FOR` after the last command: one sleep at most, the latest. */
      const lapse = yield* FiberHandle.make<void, never>()
      const closed = yield* Deferred.make<void>()
      yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined))
      const now = (): AgentAccessState => ({
        listener: view,
        agent: acting ? { lastAction } : null,
      })
      return AgentListener.of({
        set: (next) =>
          Effect.andThen(
            Effect.sync(() => {
              view = next
            }),
            changes,
          ),
        seen: (action) =>
          Effect.gen(function* () {
            acting = true
            if (action !== undefined) lastAction = action
            yield* changes
            yield* FiberHandle.run(
              lapse,
              Effect.sleep(ACTIVE_FOR).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    acting = false
                  }),
                ),
                Effect.andThen(changes),
              ),
            )
          }),
        watch: Stream.unwrap(
          Effect.map(PubSub.subscribe(changed), (wake) =>
            Stream.paginate(true, (first: boolean) =>
              Effect.map(
                first ? Effect.void : PubSub.take(wake),
                () => [[now()], Option.some(false)] as const,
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
