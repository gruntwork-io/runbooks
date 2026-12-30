import type { MessageBoxOptions } from "electron"
import { Cause, Deferred, Effect, Option, Predicate, Schema } from "effect"
import {
  type BlockSummary,
  type ScriptCheck,
  scriptsRunningIn,
  type SessionId,
  stopAsk,
  type Stopping,
} from "@runbooks/core/protocol"
import { errorMessage } from "@runbooks/core/errors/message"

export interface ScriptsClient {
  readonly ListSessions: () => Effect.Effect<
    ReadonlyArray<{ readonly session: SessionId; readonly closing?: true }>,
    unknown
  >
  readonly GetSession: (request: {
    readonly session: SessionId
  }) => Effect.Effect<{ readonly blocks: ReadonlyArray<BlockSummary> }, unknown>
}

export class StopNotAsked extends Schema.TaggedError<StopNotAsked>()("StopNotAsked", {
  message: Schema.String,
}) {}

export interface StopQuestion {
  readonly mayStop: (
    client: ScriptsClient,
    stopping: Stopping,
    session?: SessionId,
  ) => Effect.Effect<boolean, StopNotAsked>
}

interface StopQuestionHost {
  readonly show: (box: MessageBoxOptions) => Promise<number | undefined>
  readonly front: () => void
}

const runningInSession = (client: ScriptsClient, session: SessionId) =>
  client.GetSession({ session }).pipe(
    Effect.map(({ blocks }) => scriptsRunningIn(blocks)),
    Effect.catchIf(Predicate.isTagged("UnknownSession"), () => Effect.succeed(0)),
  )

const runningIn = (client: ScriptsClient, only: SessionId | undefined) =>
  client.ListSessions().pipe(
    Effect.map((sessions) =>
      sessions.filter(
        ({ session, closing }) => closing === undefined && (only === undefined || session === only),
      ),
    ),
    Effect.flatMap((sessions) =>
      Effect.forEach(sessions, ({ session }) => runningInSession(client, session)),
    ),
    Effect.map((counts) => counts.reduce((total, count) => total + count, 0)),
  )

const checkScripts = (client: ScriptsClient, session?: SessionId): Effect.Effect<ScriptCheck> =>
  Effect.suspend(() => runningIn(client, session)).pipe(
    Effect.timeout("2 seconds"),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed("unknown" as const),
    ),
  )

const leavesTheApp = (stopping: Stopping) => stopping === "quit" || stopping === "restart"

// On macOS a close first takes the sheet down, which answers it about 0.1 s after the close.
const TAKEN_DOWN_WITHIN = "1 second"

const endOf = (
  up: Deferred.Deferred<boolean>,
  stopping: Stopping,
): Effect.Effect<Option.Option<boolean>> => {
  const answered = Deferred.await(up)
  if (stopping === "quit") return Effect.timeoutOption(answered, TAKEN_DOWN_WITHIN)
  // Later, so that a quit which took the box down asks first, or has ended the app.
  if (stopping === "open")
    return Effect.asSome(Effect.tap(answered, () => Effect.sleep(TAKEN_DOWN_WITHIN)))
  return Effect.succeedNone
}

export function makeStopQuestion({ show, front }: StopQuestionHost): StopQuestion {
  let up: Deferred.Deferred<boolean> | undefined
  const agreed = async (box: MessageBoxOptions, leaves: boolean) => {
    const answered = Deferred.makeUnsafe<boolean>()
    up = answered
    let yes = false
    try {
      yes = (await show(box)) === 1
      return yes
    } finally {
      up = undefined
      Deferred.doneUnsafe(answered, Effect.succeed(yes && leaves))
    }
  }
  const mayStop: StopQuestion["mayStop"] = (client, stopping, session) =>
    Effect.gen(function* () {
      const ask = stopAsk(stopping, yield* checkScripts(client, session))
      if (ask === undefined) return true
      front()
      if (up !== undefined) {
        const left = yield* endOf(up, stopping)
        if (Option.isNone(left)) return false
        if (left.value) return stopping === "open"
        // A turn later the session that the answer closes is closing.
        yield* Effect.yieldNow
        return yield* mayStop(client, stopping, session)
      }
      return yield* Effect.tryPromise({
        try: () =>
          agreed(
            {
              type: "warning",
              message: ask.title,
              detail: ask.detail,
              buttons: [ask.keep, ask.stop],
              defaultId: 0,
              cancelId: 0,
            },
            leavesTheApp(stopping),
          ),
        catch: (cause) => new StopNotAsked({ message: errorMessage(cause) }),
      })
    })
  return { mayStop }
}
