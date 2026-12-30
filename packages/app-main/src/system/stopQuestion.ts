import type { MessageBoxOptions } from "electron"
import { Cause, Effect, Predicate, Schema } from "effect"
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
    ReadonlyArray<{ readonly session: SessionId }>,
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

const runningInAll = (client: ScriptsClient) =>
  client.ListSessions().pipe(
    Effect.flatMap((sessions) =>
      Effect.forEach(sessions, ({ session }) => runningInSession(client, session)),
    ),
    Effect.map((counts) => counts.reduce((total, count) => total + count, 0)),
  )

const checkScripts = (client: ScriptsClient, session?: SessionId): Effect.Effect<ScriptCheck> =>
  Effect.suspend(() =>
    session === undefined ? runningInAll(client) : runningInSession(client, session),
  ).pipe(
    Effect.timeout("2 seconds"),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed("unknown" as const),
    ),
  )

export function makeStopQuestion({ show, front }: StopQuestionHost): StopQuestion {
  let boxUp = false
  const agreed = async (box: MessageBoxOptions) => {
    front()
    if (boxUp) return false
    boxUp = true
    try {
      return (await show(box)) === 1
    } finally {
      boxUp = false
    }
  }
  return {
    mayStop: (client, stopping, session) =>
      Effect.gen(function* () {
        const ask = stopAsk(stopping, yield* checkScripts(client, session))
        if (ask === undefined) return true
        return yield* Effect.tryPromise({
          try: () =>
            agreed({
              type: "warning",
              message: ask.title,
              detail: ask.detail,
              buttons: [ask.keep, ask.stop],
              defaultId: 0,
              cancelId: 0,
            }),
          catch: (cause) => new StopNotAsked({ message: errorMessage(cause) }),
        })
      }),
  }
}
