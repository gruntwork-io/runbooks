import { describe, expect, it } from "bun:test"
import { Effect, Fiber, Option, Stream } from "effect"
import type { BlockId } from "@runbooks/blocks-core/contract"
import {
  type BlockView,
  type EventEnvelope,
  type EventPage,
  LIMITS,
  type SessionId,
  type SessionView,
} from "../engine/protocol.ts"
import { settle } from "./settle.ts"

interface Failure {
  readonly _tag: string
}

export interface ClosingClient {
  readonly Events: (payload: {
    readonly session: SessionId
    readonly after?: number
  }) => Stream.Stream<EventEnvelope, Failure>
  readonly ReadEvents: (payload: {
    readonly session: SessionId
    readonly after?: number
    readonly limit?: number
    readonly timeoutMillis?: number
  }) => Effect.Effect<EventPage, Failure>
  readonly GetSession: (payload: {
    readonly session: SessionId
  }) => Effect.Effect<SessionView, Failure>
  readonly GetBlock: (payload: {
    readonly session: SessionId
    readonly block: BlockId
  }) => Effect.Effect<BlockView, Failure>
}

export interface ClosingSession {
  readonly session: SessionId
  readonly block: BlockId
  readonly client: ClosingClient
  readonly closeAtLastSave: Effect.Effect<{ readonly finish: Effect.Effect<void, unknown> }>
}

const soon = <A, E>(effect: Effect.Effect<A, E>) => Effect.timeoutOption(effect, "1 second")

const failedWith = <A>(effect: Effect.Effect<A, Failure>) =>
  Effect.map(
    soon(Effect.flip(effect)),
    Option.map((failure) => failure._tag),
  )

const since = (sequence: number | undefined) => (sequence === undefined ? {} : { after: sequence })

const loggedBy = ({ client, session }: ClosingSession) =>
  Effect.map(client.ReadEvents({ session, limit: LIMITS.maxEventPage }), ({ events }) => events)

const atLastSave = <A>(
  closing: ClosingSession,
  body: (finish: Effect.Effect<void, unknown>) => Effect.Effect<A, unknown>,
) =>
  Effect.gen(function* () {
    const { finish } = yield* closing.closeAtLastSave
    return yield* body(finish).pipe(Effect.ensuring(Effect.ignore(finish)))
  })

const sequencesLookedAt = ({ client, session, block }: ClosingSession) =>
  Effect.gen(function* () {
    return {
      block: (yield* client.GetBlock({ session, block })).sequence,
      session: (yield* client.GetSession({ session })).sequence,
    }
  })

export function closingSessionContract(
  name: string,
  run: (test: (closing: ClosingSession) => Effect.Effect<void, unknown>) => Promise<void>,
): void {
  describe(`${name}: a session as it closes`, () => {
    it("shows a block as of the last event logged, and as of SessionClosed once that is logged", () =>
      run((closing) =>
        Effect.gen(function* () {
          const before = (yield* loggedBy(closing)).at(-1)
          expect(yield* sequencesLookedAt(closing)).toEqual({
            block: before?.sequence,
            session: before?.sequence,
          })
          yield* atLastSave(closing, (finish) =>
            Effect.gen(function* () {
              const closed = (yield* loggedBy(closing)).at(-1)
              expect(closed?.event._tag).toBe("SessionClosed")
              expect(yield* sequencesLookedAt(closing)).toEqual({
                block: closed?.sequence,
                session: closed?.sequence,
              })
              yield* finish
            }),
          )
        }),
      ))

    it("ends an event stream asked for after SessionClosed at once, and a page after it does not wait", () =>
      run((closing) =>
        Effect.gen(function* () {
          const { client, session } = closing
          const seen = yield* atLastSave(closing, (finish) =>
            Effect.gen(function* () {
              const closed = (yield* loggedBy(closing)).at(-1)
              expect(closed?.event._tag).toBe("SessionClosed")
              const after = closed?.sequence ?? 0
              const streamed = yield* soon(Stream.runCollect(client.Events({ session, after })))
              const page = yield* soon(
                client.ReadEvents({ session, after, timeoutMillis: LIMITS.maxWaitMillis }),
              )
              yield* finish
              return { after, streamed, page }
            }),
          )
          expect({ streamed: seen.streamed, page: seen.page }).toEqual({
            streamed: Option.some([]),
            page: Option.some({ events: [], next: seen.after }),
          })
        }),
      ))

    it("holds an event stream open until the session closes, and ends it with SessionClosed", () =>
      run((closing) =>
        Effect.gen(function* () {
          const recording = yield* Effect.forkChild(
            Stream.runCollect(closing.client.Events({ session: closing.session })),
          )
          yield* settle
          expect(recording.pollUnsafe()).toBeUndefined()
          yield* atLastSave(closing, (finish) => finish)
          const events = yield* soon(Fiber.join(recording))
          expect(
            Option.map(events, (all) => ({
              last: all.at(-1)?.event._tag,
              ascending: all.every(
                (envelope, at) => at === 0 || envelope.sequence > all[at - 1]!.sequence,
              ),
            })),
          ).toEqual(Option.some({ last: "SessionClosed", ascending: true }))
        }),
      ))

    it("holds a page asked for after the last event until the session logs one, and gives it", () =>
      run((closing) =>
        Effect.gen(function* () {
          const { client, session } = closing
          const before = (yield* loggedBy(closing)).at(-1)?.sequence
          const waiting = yield* Effect.forkChild(
            client.ReadEvents({ session, ...since(before), timeoutMillis: LIMITS.maxWaitMillis }),
          )
          yield* settle
          expect(waiting.pollUnsafe()).toBeUndefined()
          const page = yield* atLastSave(closing, (finish) =>
            Effect.tap(soon(Fiber.join(waiting)), () => finish),
          )
          expect(
            Option.map(page, ({ events, next }) => ({
              later: events.length > 0 && events[0]!.sequence > (before ?? -1),
              next: next === events.at(-1)?.sequence,
            })),
          ).toEqual(Option.some({ later: true, next: true }))
        }),
      ))

    it("fails an event stream and a page asked for after an event it never logged, with UnknownSequence", () =>
      run((closing) =>
        Effect.gen(function* () {
          const { client, session } = closing
          const after = ((yield* loggedBy(closing)).at(-1)?.sequence ?? -1) + 1
          expect([
            yield* failedWith(client.ReadEvents({ session, after })),
            yield* failedWith(Stream.runCollect(client.Events({ session, after }))),
          ]).toEqual([Option.some("UnknownSequence"), Option.some("UnknownSequence")])
        }),
      ))

    it("forgets the session once its last save ends: a look, a page and an event stream fail with UnknownSession", () =>
      run((closing) =>
        Effect.gen(function* () {
          const { client, session, block } = closing
          yield* atLastSave(closing, (finish) => finish)
          expect([
            yield* failedWith(client.GetBlock({ session, block })),
            yield* failedWith(client.GetSession({ session })),
            yield* failedWith(client.ReadEvents({ session })),
            yield* failedWith(Stream.runCollect(client.Events({ session }))),
          ]).toEqual(Array(4).fill(Option.some("UnknownSession")))
        }),
      ))
  })
}
