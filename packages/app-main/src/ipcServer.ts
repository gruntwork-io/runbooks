/** Only `import type` from electron, so the tests drive it with stand-ins. */
import type { IpcMainEvent } from "electron"
import { Deferred, Effect, FiberSet, Option, Queue, Schema, type Scope } from "effect"
import { type RpcMessage, RpcSerialization, RpcServer } from "effect/rpc"
import {
  Caller,
  CallerMiddleware,
  type EngineServed,
  EngineProtocol,
} from "@runbooks/core/protocol"
import { FROM_PAGE, MAX_PAGE_MESSAGE, TO_PAGE } from "./bridge.ts"
import { isPageUrl } from "./pageScheme.ts"

export const MAX_QUEUED = 1024

const MAX_PENDING_DISCONNECTS = 16

export const DROPPED = {
  refused: "The engine dropped a message that did not come from the app's page.",
  malformed: `The engine dropped a message from the app's page that was not a request, an ack or an interrupt of at most ${MAX_PAGE_MESSAGE} characters.`,
  flooded: `The engine ended the page's connection: the page sent more than ${MAX_QUEUED} messages before the engine took them.`,
} as const

interface Frame {
  readonly url: string
  readonly parent: unknown
  readonly detached: boolean
  readonly processId: number
  readonly routingId: number
}

interface Contents {
  readonly mainFrame: Frame
  isDestroyed(): boolean
  getType(): string
}

type ConnectionEvent = "did-navigate" | "render-process-gone" | "destroyed"

type PageListener = (event: IpcMainEvent, message: unknown) => void

export interface WindowContents extends Contents {
  readonly ipc: {
    on(channel: string, listener: PageListener): unknown
    off(channel: string, listener: PageListener): unknown
  }
  on(event: ConnectionEvent, listener: () => void): unknown
  off(event: ConnectionEvent, listener: () => void): unknown
  send(channel: string, message: string): void
}

export interface SenderEvent {
  readonly sender: unknown
  readonly senderFrame: Frame | null
}

export function isAppPage(event: SenderEvent, contents: Contents, page: URL): boolean {
  if (event.sender !== contents || contents.isDestroyed() || contents.getType() !== "window")
    return false
  const frame = event.senderFrame
  if (frame === null || frame.detached || frame.parent !== null) return false
  const main = contents.mainFrame
  if (frame.processId !== main.processId || frame.routingId !== main.routingId) return false
  return isPageUrl(frame.url, page)
}

const RequestId = Schema.Union([Schema.String, Schema.Number])

const PageMessage = Schema.Union([
  Schema.Struct({
    _tag: Schema.Literal("Request"),
    id: RequestId,
    tag: Schema.String,
    payload: Schema.Unknown,
    headers: Schema.Array(Schema.mutable(Schema.Tuple([Schema.String, Schema.String]))),
  }),
  Schema.Struct({ _tag: Schema.Literal("Ack"), requestId: RequestId }),
  Schema.Struct({ _tag: Schema.Literal("Interrupt"), requestId: RequestId }),
])
const decodePageMessage = Schema.decodeUnknownOption(PageMessage)

function readPageMessage(message: unknown): RpcMessage.FromClientEncoded | undefined {
  if (typeof message !== "string" || message.length > MAX_PAGE_MESSAGE) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(message)
  } catch {
    return undefined
  }
  return Option.getOrUndefined(decodePageMessage(parsed))
}

interface Connection {
  readonly id: number
  readonly inbox: Queue.Queue<RpcMessage.FromClientEncoded>
  readonly fiber: { readonly interruptUnsafe: () => void }
}

export interface IpcServerOptions {
  readonly contents: WindowContents
  readonly page: URL
  readonly log: (line: string) => void
}

export const makeIpcServerProtocol = Effect.fnUntraced(function* (
  options: IpcServerOptions,
): Effect.fn.Return<RpcServer.Protocol["Service"], never, Scope.Scope> {
  const { contents, page, log } = options
  const receiver =
    yield* Deferred.make<
      (client: number, message: RpcMessage.FromClientEncoded) => Effect.Effect<void>
    >()
  const disconnects = yield* Queue.bounded<number>(MAX_PENDING_DISCONNECTS)
  const fork = yield* FiberSet.makeRuntime<never>()
  yield* Effect.addFinalizer(() => Queue.shutdown(disconnects))

  let nextId = 0
  let current: Connection | undefined
  let logged = new Set<keyof typeof DROPPED>()
  const drop = (kind: keyof typeof DROPPED) => {
    if (logged.has(kind)) return
    logged.add(kind)
    log(DROPPED[kind])
  }

  const open = (): Connection => {
    const id = nextId++
    const inbox = Effect.runSync(Queue.bounded<RpcMessage.FromClientEncoded>(MAX_QUEUED))
    const fiber = fork(
      Effect.flatMap(Deferred.await(receiver), (receive) =>
        Effect.forever(Effect.flatMap(Queue.take(inbox), (message) => receive(id, message))),
      ).pipe(Effect.ensuring(Queue.offer(disconnects, id))),
    )
    return { id, inbox, fiber }
  }
  const end = () => {
    const ended = current
    current = undefined
    ended?.fiber.interruptUnsafe()
  }

  const onMessage = (event: IpcMainEvent, message: unknown) => {
    if (!isAppPage(event, contents, page)) return drop("refused")
    const connection = current
    if (connection === undefined) return
    const read = readPageMessage(message)
    if (read === undefined) return drop("malformed")
    if (Queue.offerUnsafe(connection.inbox, read)) return
    drop("flooded")
    end()
  }
  const onNavigate = () => {
    end()
    logged = new Set()
    current = open()
  }

  contents.ipc.on(FROM_PAGE, onMessage)
  contents.on("did-navigate", onNavigate)
  contents.on("render-process-gone", end)
  contents.on("destroyed", end)
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      if (!contents.isDestroyed()) {
        contents.ipc.off(FROM_PAGE, onMessage)
        contents.off("did-navigate", onNavigate)
        contents.off("render-process-gone", end)
        contents.off("destroyed", end)
      }
      end()
    }),
  )

  return RpcServer.Protocol.of({
    run: (receive) => Effect.andThen(Deferred.succeed(receiver, receive), Effect.never),
    disconnects,
    send: (client, response) =>
      Effect.sync(() => {
        if (current?.id !== client || contents.isDestroyed()) return
        contents.send(TO_PAGE, JSON.stringify(response))
      }),
    end: () => Effect.void,
    clientIds: Effect.sync(() => new Set(current === undefined ? [] : [current.id])),
    initialMessage: Effect.succeed(Option.none()),
    supportsAck: true,
    supportsTransferables: false,
    supportsSpanPropagation: false,
    supportsNotifications: false,
    codecFor: RpcSerialization.json.codecFor,
  })
})

export const serveEngineToPage = (
  protocol: RpcServer.Protocol["Service"],
): Effect.Effect<never, never, EngineServed> =>
  RpcServer.make(EngineProtocol).pipe(
    Effect.provideService(RpcServer.Protocol, protocol),
    Effect.provideService(CallerMiddleware, (effect) =>
      Effect.provideService(effect, Caller, { origin: "person" }),
    ),
  )
