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

export const ACTIVE_FOR = Duration.minutes(2)

export interface AgentListenerShape {
  readonly watch: Stream.Stream<AgentAccessState>
  readonly set: (view: AgentListenerView) => Effect.Effect<void>
  readonly seen: (action: AgentAction | undefined) => Effect.Effect<void>
}

const isAction = (command: string): command is AgentAction["command"] =>
  (AGENT_ACTIONS as ReadonlyArray<string>).includes(command)
const isBlockId = Schema.is(BlockId)

export const actionOf = (command: string, payload: unknown): AgentAction | undefined => {
  if (!isAction(command)) return undefined
  const block =
    typeof payload === "object" && payload !== null && "block" in payload ? payload.block : null
  return { command, block: isBlockId(block) ? block : null }
}

export class AgentListener extends Context.Service<AgentListener, AgentListenerShape>()(
  "@runbooks/core/domain/agentAccess/AgentListener",
) {
  static readonly layer: Layer.Layer<AgentListener> = Layer.effect(
    AgentListener,
    Effect.gen(function* () {
      let view = NOT_LISTENING
      let acting = false
      let lastAction: AgentAction | null = null
      const changed = yield* PubSub.sliding<void>(1)
      const changes = Effect.asVoid(PubSub.publish(changed, undefined))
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

export const NEVER_LISTENING: Stream.Stream<AgentAccessState> = Stream.concat(
  Stream.succeed({ listener: NOT_LISTENING, agent: null }),
  Stream.never,
)
