import { Effect } from "effect"
import {
  type EngineClient,
  type FieldView,
  labelInside,
  type SessionId,
} from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "./defect.ts"

export type PathBrowse = NonNullable<Extract<FieldView, { readonly type: "string" }>["browse"]>

export type Picked =
  | { readonly _tag: "Picked"; readonly text: string }
  | { readonly _tag: "Cancelled" }
  | { readonly _tag: "Failed"; readonly said: string }

const NOT_PICKED = failureLines(", so no path was picked")

const failed = (said: string): Picked => ({ _tag: "Failed", said })

export const pickPath = (
  engine: EngineClient,
  session: SessionId,
  browse: PathBrowse,
): Effect.Effect<Picked> =>
  Effect.gen(function* () {
    const working =
      browse.relativeTo === "working"
        ? (yield* engine.GetSessionFolder({ session })).folder
        : undefined
    const answer = yield* engine.PickPath(
      working === undefined ? { kind: browse.kind } : { kind: browse.kind, startIn: working },
    )
    if (answer._tag === "Cancelled") return answer
    const inWorking = working === undefined ? undefined : labelInside(working, answer.path)
    return { _tag: "Picked", text: inWorking ?? answer.path } as const
  }).pipe(
    Effect.catchTags({
      PickPathError: (error) => Effect.succeed(failed(error.message)),
      UnknownSession: () => Effect.succeed(failed(NOT_PICKED.closed)),
      Forbidden: (error) => Effect.succeed(failed(NOT_PICKED.refused(error.command))),
      RpcClientError: (error) => Effect.succeed(failed(NOT_PICKED.unanswered(error))),
    }),
    catchUnlessInterrupted((cause) => Effect.succeed(failed(NOT_PICKED.failed(cause)))),
  )
