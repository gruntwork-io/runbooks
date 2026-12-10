import { Effect, Schema, Stream } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { makeInProcessClient } from "../engine/inProcess.ts"
import type {
  BlockView,
  DocumentView,
  EngineClient,
  EventEnvelope,
  SessionId,
  WatchMode,
} from "../engine/protocol.ts"
import { asCredential } from "./views.ts"

const blockId = Schema.decodeSync(BlockId)

const LOOK_MILLIS = 50
const EVENTS_WITHIN = "200 millis"

export interface TrustedSession {
  readonly client: EngineClient
  readonly session: SessionId
  readonly document: () => Effect.Effect<DocumentView, unknown>
  readonly view: (block: string) => Effect.Effect<BlockView, unknown>
  readonly sent: () => Effect.Effect<ReadonlyArray<EventEnvelope>>
}

export const openTrusted = Effect.fnUntraced(function* (path: string, watch?: WatchMode) {
  const client = yield* makeInProcessClient("person")
  const open = yield* client.OpenSession({
    path,
    ...(watch === undefined ? {} : { watch }),
  })
  if (open._tag !== "Opened")
    return yield* Effect.die(new Error(open.errors.map((e) => e.message).join()))
  const { session } = open.session
  yield* client.TrustSession({ session, hash: open.session.trust.hash })
  const { sequence } = yield* client.GetSession({ session })
  const trusted: TrustedSession = {
    client,
    session,
    document: () => client.GetDocument({ session }),
    view: (block) => client.GetBlock({ session, block: blockId(block) }),
    sent: () =>
      Stream.runCollect(
        client
          .Events({ session, ...(sequence === undefined ? {} : { after: sequence }) })
          .pipe(Stream.interruptWhen(Effect.sleep(EVENTS_WITHIN))),
      ).pipe(Effect.orDie),
  }
  return trusted
})

const lookFor = (s: TrustedSession, block: string, tag: string) =>
  Effect.gen(function* () {
    for (;;) {
      const view = asCredential(yield* s.view(block))
      const { credential } = view
      if (credential?._tag === tag) return { view, credential }
      yield* s.client.WaitForBlock({
        session: s.session,
        block: blockId(block),
        timeoutMillis: LOOK_MILLIS,
      })
    }
  })

export const once = (s: TrustedSession, block: string, tag: string) =>
  Effect.map(lookFor(s, block, tag), ({ view }) => view)

export const credentialOnce = (s: TrustedSession, block: string, tag: string) =>
  Effect.map(lookFor(s, block, tag), ({ credential }) => credential)
