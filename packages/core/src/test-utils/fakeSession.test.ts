import { Effect, Fiber, Schema } from "effect"
import { TestClock } from "effect/testing"
import { BlockId } from "@runbooks/blocks-core/contract"
import { SessionId } from "../engine/protocol.ts"
import { closingSessionContract } from "./closingSessionContract.ts"
import { fakeSession, savingFakeSession } from "./fakeSession.ts"

const SESSION = Schema.decodeSync(SessionId)("1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed")

closingSessionContract("the fake session", (test) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* fakeSession(
          SESSION,
          [
            [0, { _tag: "SessionRenamed", name: "first" }],
            [1, { _tag: "SessionRenamed", name: "second" }],
          ],
          { a: { run: "r1", start: 0, lines: ["one"] } },
        )
        yield* test({
          session: SESSION,
          block: Schema.decodeSync(BlockId)("a"),
          client: fake.client,
          closeAtLastSave: Effect.gen(function* () {
            const closing = yield* Effect.forkChild(fake.client.CloseSession())
            yield* fake.closed
            return { finish: Effect.andThen(fake.lastSaved, Fiber.join(closing)) }
          }),
        })
      }),
    ),
  ),
)

closingSessionContract(
  "the fake session as the CLI's tests build it, saving once a reader is handed SessionClosed",
  (test) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fake = yield* savingFakeSession(
            SESSION,
            [
              [0, { _tag: "SessionRenamed", name: "first" }],
              [1, { _tag: "SessionRenamed", name: "second" }],
            ],
            { a: { run: "r1", start: 0, lines: ["one"] } },
          )
          yield* test({
            session: SESSION,
            block: Schema.decodeSync(BlockId)("a"),
            client: fake.client,
            closeAtLastSave: Effect.gen(function* () {
              const closing = yield* Effect.forkChild(fake.client.CloseSession())
              yield* fake.closed
              return { finish: Effect.andThen(fake.lastSaved, Fiber.join(closing)) }
            }),
          })
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    ),
)
