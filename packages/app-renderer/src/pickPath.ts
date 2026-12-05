/**
 * A form's Browse…: the OS's dialog main shows the person (`PickPath`) to
 * pick the path a field takes (`FieldView.browse`), and the text the field
 * gets of what they picked, which the form enters as if they had typed it.
 *
 * A field relative to the working folder starts the dialog there, and gets
 * a path picked inside it relative to it (`labelInside`). Any other path it
 * gets whole, as does a field that takes a path whole, so the field's rules
 * and the block's run check it as they check a typed one: a pick is no
 * more trusted than typing.
 */
import { Effect } from "effect"
import {
  type EngineClient,
  type FieldView,
  labelInside,
  type SessionId,
} from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "./defect.ts"

/** How a text field takes a path a person picks: its `browse`. */
export type PathBrowse = NonNullable<Extract<FieldView, { readonly type: "string" }>["browse"]>

/** What came of a Browse…: the text the field gets, a cancel, or why no path came. */
export type Picked =
  | { readonly _tag: "Picked"; readonly text: string }
  | { readonly _tag: "Cancelled" }
  | { readonly _tag: "Failed"; readonly said: string }

const NOT_PICKED = failureLines(", so no path was picked")

const failed = (said: string): Picked => ({ _tag: "Failed", said })

/** Shows the person the dialog for a field of `session` that takes a path as `browse` says. */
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
