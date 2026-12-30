import { DateTime, Deferred, Effect, Schema, Stream } from "effect"
import {
  BlockView,
  EventEnvelope,
  GetBlock,
  LIMITS,
  type SessionId,
  SessionView,
  UnknownSequence,
  UnknownSession,
} from "../engine/protocol.ts"

const AT = DateTime.makeUnsafe("2026-12-03T00:00:00Z")
const envelopeOf = Schema.decodeUnknownSync(EventEnvelope)
const blockViewOf = Schema.decodeUnknownSync(BlockView)
const sessionViewOf = Schema.decodeUnknownSync(SessionView)

export interface HeldLog {
  readonly run: string
  readonly start: number
  readonly lines: ReadonlyArray<string>
  readonly running?: boolean
}

export interface FakeSessionOptions {
  readonly closing?: ReadonlyArray<unknown>
  readonly readable?: boolean
  readonly sequence?: number
  readonly fails?: boolean
  readonly duringRead?: ReadonlyArray<readonly [number, unknown]>
}

export const fakeSession = (
  session: SessionId,
  events: ReadonlyArray<readonly [number, unknown]>,
  held: Readonly<Record<string, HeldLog>>,
  options: FakeSessionOptions = {},
) =>
  Effect.gen(function* () {
    const closed = yield* Deferred.make<void>()
    const reading = yield* Deferred.make<void>()
    const inHand = yield* Deferred.make<void>()
    const lastSave = yield* Deferred.make<void>()
    const handedClosed = yield* Deferred.make<void>()
    const envelopesOf = (kept: ReadonlyArray<readonly [number, unknown]>) =>
      kept.map(([sequence, event]) => envelopeOf({ session, sequence, at: AT, event }))
    const keptLog = envelopesOf(events)
    const duringLog = envelopesOf(options.duringRead ?? [])
    const last = [...events, ...(options.duringRead ?? [])].at(-1)?.[0] ?? 0
    const late = [...(options.closing ?? []), { _tag: "SessionClosed" }].map((event, at) =>
      envelopeOf({ session, sequence: last + 1 + at, at: AT, event }),
    )
    const logged = () => [
      ...keptLog,
      ...(Deferred.isDoneUnsafe(reading) ? duringLog : []),
      ...(Deferred.isDoneUnsafe(closed) ? late : []),
    ]
    const lastLogged = () => logged().at(-1)?.sequence
    const forgotten = () => Deferred.isDoneUnsafe(closed) && Deferred.isDoneUnsafe(lastSave)
    const sequenceNow = () => options.sequence ?? lastLogged()
    const summary = (block: string) => ({
      block,
      tag: "Run",
      class: "task",
      status:
        held[block]?.running === true ? { _tag: "Running" } : { _tag: "Done", outcome: "success" },
      actions: [],
      canRun: held[block]?.running === true ? { _tag: "Running" } : { _tag: "AlreadyDone" },
    })
    let reads = 0
    const kept = Stream.fromIterable(keptLog)
    const whileReading = Stream.unwrap(
      Effect.as(
        Deferred.await(reading),
        Stream.fromIterable(duringLog).pipe(Stream.tap(() => Deferred.succeed(inHand, undefined))),
      ),
    )
    const closing = Stream.unwrap(
      Deferred.await(closed).pipe(
        Effect.andThen(Effect.yieldNow),
        Effect.as(Stream.fromIterable(late)),
      ),
    )
    const afterEnd = (after: number | undefined) => {
      const end = (lastLogged() ?? -1) + 1
      return after !== undefined && after >= end
        ? new UnknownSequence({ session, after, next: end })
        : undefined
    }
    const client = {
      Events: ({ after }: { readonly session: SessionId; readonly after?: number }) =>
        Stream.unwrap(
          Effect.sync(() => {
            const unknown = forgotten() ? new UnknownSession({ session }) : afterEnd(after)
            if (unknown !== undefined) return Stream.fail(unknown)
            const all =
              options.fails === true
                ? Stream.concat(
                    kept,
                    Stream.unwrap(
                      Effect.as(
                        Deferred.succeed(handedClosed, undefined),
                        Stream.fail(new UnknownSession({ session })),
                      ),
                    ),
                  )
                : options.duringRead === undefined
                  ? Stream.concat(kept, closing)
                  : kept.pipe(Stream.concat(whileReading), Stream.concat(closing))
            return (
              after === undefined
                ? all
                : Stream.filter(all, (envelope) => envelope.sequence > after)
            ).pipe(
              Stream.tap((envelope) =>
                envelope === late.at(-1) ? Deferred.succeed(handedClosed, undefined) : Effect.void,
              ),
            )
          }),
        ),
      ReadEvents: ({
        after,
        limit,
        timeoutMillis,
      }: {
        readonly session: SessionId
        readonly after?: number
        readonly limit?: number
        readonly timeoutMillis?: number
      }) =>
        Effect.gen(function* () {
          const unknown = forgotten() ? new UnknownSession({ session }) : afterEnd(after)
          if (unknown !== undefined) return yield* unknown
          const read = () =>
            logged()
              .filter((envelope) => after === undefined || envelope.sequence > after)
              .slice(0, limit ?? LIMITS.defaultEventPage)
          let page = read()
          if (page.length === 0 && (timeoutMillis ?? 0) > 0 && !Deferred.isDoneUnsafe(closed)) {
            yield* Effect.timeoutOption(Deferred.await(closed), timeoutMillis ?? 0)
            page = read()
          }
          const next = page.at(-1)?.sequence ?? after
          return { events: page, ...(next === undefined ? {} : { next }) }
        }),
      GetSession: () =>
        Effect.suspend(() =>
          forgotten()
            ? Effect.fail(new UnknownSession({ session }))
            : Effect.succeed(
                sessionViewOf({
                  session,
                  name: "rb",
                  path: "/rb/runbook.mdx",
                  sequence: sequenceNow() ?? 0,
                  trust: { trusted: true, hash: `sha256:${"0".repeat(64)}` },
                  blocks: Object.keys(held).map(summary),
                  shown: [],
                  warnings: [],
                }),
              ),
        ),
      GetBlock: (payload: unknown) =>
        Effect.gen(function* () {
          const {
            block,
            logOffset = 0,
            logLimit = LIMITS.defaultLogLimit,
          } = Schema.decodeUnknownSync(GetBlock.payloadSchema)(payload)
          if (logLimit > 0) {
            reads++
            if (options.duringRead !== undefined) {
              yield* Deferred.succeed(reading, undefined)
              yield* Deferred.await(inHand)
            }
          }
          if (options.readable === false || forgotten())
            return yield* new UnknownSession({ session })
          const log = held[block]!
          const from = Math.max(logOffset, log.start)
          const sequence = sequenceNow()
          return blockViewOf({
            ...summary(block),
            ...(sequence === undefined ? {} : { sequence }),
            outputs: {},
            log: {
              run: log.run,
              offset: from,
              total: log.start + log.lines.length,
              lines: log.lines
                .slice(from - log.start, from - log.start + logLimit)
                .map((text) => ({ stream: "stdout", text, at: AT })),
            },
          })
        }),
      CloseSession: () =>
        Deferred.succeed(closed, undefined).pipe(Effect.andThen(Deferred.await(lastSave))),
    }
    return {
      client,
      reads: () => reads,
      isClosed: Deferred.isDone(closed),
      closed: Deferred.await(closed),
      closedHanded: Deferred.await(handedClosed),
      lastSaved: Deferred.succeed(lastSave, undefined),
    }
  })

export const SAVE_MILLIS = 500

export const savingFakeSession = (...args: Parameters<typeof fakeSession>) =>
  Effect.tap(fakeSession(...args), (fake) =>
    Effect.forkChild(
      Effect.andThen(
        Effect.raceFirst(fake.closedHanded, Effect.andThen(fake.closed, Effect.sleep(SAVE_MILLIS))),
        fake.lastSaved,
      ),
    ),
  )
