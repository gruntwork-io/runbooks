import { Deferred, Effect, FiberSet, Option, Schema, type Scope } from "effect"
import { RpcClient, RpcClientError, type RpcMessage, RpcSerialization } from "effect/rpc"
import { type EngineClient, EngineProtocol } from "@runbooks/core/protocol"

export interface EngineBridge {
  readonly send: (message: string) => void
  readonly onMessage: (listener: (message: string) => void) => () => void
}

declare global {
  interface Window {
    readonly engine: EngineBridge
  }
}

const RequestId = Schema.Union([Schema.String, Schema.Number])

const ServerMessage = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("Exit"), requestId: RequestId, exit: Schema.Any }),
  Schema.Struct({
    _tag: Schema.Literal("Chunk"),
    requestId: RequestId,
    values: Schema.NonEmptyArray(Schema.Unknown),
  }),
  Schema.Struct({ _tag: Schema.Literal("Defect"), defect: Schema.Unknown }),
])
const decodeServerMessage = Schema.decodeUnknownOption(ServerMessage)

function readServerMessage(text: string): RpcMessage.FromServerEncoded | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  return Option.getOrUndefined(decodeServerMessage(parsed))
}

export const makeEngineClient = Effect.fnUntraced(function* (
  bridge: EngineBridge,
): Effect.fn.Return<EngineClient, never, Scope.Scope> {
  const receiver =
    yield* Deferred.make<(message: RpcMessage.FromServerEncoded) => Effect.Effect<void>>()
  const deliver = yield* FiberSet.makeRuntime<never>()
  const stop = bridge.onMessage((text) => {
    const message = readServerMessage(text)
    if (message === undefined) return
    deliver(Effect.flatMap(Deferred.await(receiver), (receive) => receive(message)))
  })
  yield* Effect.addFinalizer(() => Effect.sync(stop))

  const protocol = RpcClient.Protocol.of({
    run: (_client, receive) => Effect.andThen(Deferred.succeed(receiver, receive), Effect.never),
    send: (_client, request) =>
      Effect.try({
        try: () => bridge.send(JSON.stringify(request)),
        catch: (cause) =>
          new RpcClientError.RpcClientError({
            reason: new RpcClientError.RpcClientDefect({
              message: "The engine bridge refused the message.",
              cause,
            }),
          }),
      }),
    supportsAck: true,
    supportsTransferables: false,
    codecFor: RpcSerialization.json.codecFor,
  })
  return yield* RpcClient.make(EngineProtocol).pipe(
    Effect.provideService(RpcClient.Protocol, protocol),
  )
})
