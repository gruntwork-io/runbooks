/**
 * Once the client's scope starts closing, a stream takes no more chunks, so a finalizer that
 * reads a stream to its end needs a client in a scope that closes after it.
 */
import { Deferred, Effect, Option, Queue, type Scope } from "effect"
import { RpcClient, type RpcMessage, RpcSerialization, RpcServer } from "effect/rpc"
import {
  Caller,
  CallerMiddleware,
  type EngineClient,
  type EngineServed,
  EngineProtocol,
  type Origin,
} from "./protocol.ts"

const CLIENT = 0

const { codecFor } = RpcSerialization.json

export const makeInProcessClient = Effect.fnUntraced(function* (
  origin: Origin,
): Effect.fn.Return<EngineClient, never, Scope.Scope | EngineServed> {
  const toServer =
    yield* Deferred.make<
      (client: number, message: RpcMessage.FromClientEncoded) => Effect.Effect<void>
    >()
  const toClient =
    yield* Deferred.make<(message: RpcMessage.FromServerEncoded) => Effect.Effect<void>>()

  const server = RpcServer.Protocol.of({
    run: (receive) => Effect.andThen(Deferred.succeed(toServer, receive), Effect.never),
    disconnects: yield* Queue.bounded<number>(1),
    send: (_client, response) =>
      Effect.flatMap(Deferred.await(toClient), (receive) => receive(response)),
    end: () => Effect.void,
    clientIds: Effect.sync(() => new Set([CLIENT])),
    initialMessage: Effect.succeed(Option.none()),
    supportsAck: true,
    supportsTransferables: false,
    supportsSpanPropagation: true,
    supportsNotifications: false,
    codecFor,
  })
  yield* RpcServer.make(EngineProtocol).pipe(
    Effect.provideService(RpcServer.Protocol, server),
    Effect.provideService(CallerMiddleware, (effect) =>
      Effect.provideService(effect, Caller, { origin }),
    ),
    Effect.forkScoped,
  )

  const client = RpcClient.Protocol.of({
    run: (_client, receive) => Effect.andThen(Deferred.succeed(toClient, receive), Effect.never),
    send: (_client, request) =>
      Effect.flatMap(Deferred.await(toServer), (receive) => receive(CLIENT, request)),
    supportsAck: true,
    supportsTransferables: false,
    codecFor,
  })
  return yield* RpcClient.make(EngineProtocol).pipe(
    Effect.provideService(RpcClient.Protocol, client),
  )
})
