import { Effect } from "effect"
import {
  type BlockView,
  type EngineClient,
  LIMITS,
  type SessionId,
  type SuggestReply,
} from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "./defect.ts"

export interface SuggestAsk {
  readonly field: string
  readonly query: string
  readonly refresh: boolean
}

export type Suggested = SuggestReply | { readonly _tag: "Refused"; readonly said: string }

const NOT_SUGGESTED = failureLines(", so nothing was suggested")

const refused = (said: string): Suggested => ({ _tag: "Refused", said })

export const suggest = (
  engine: EngineClient,
  session: SessionId,
  block: BlockView["block"],
  { field, query, refresh }: SuggestAsk,
): Effect.Effect<Suggested> =>
  engine
    .Suggest({
      session,
      block,
      field,
      query: query.slice(0, LIMITS.maxSuggestQueryChars),
      ...(refresh ? { refresh } : {}),
    })
    .pipe(
      Effect.catchTags({
        SuggestRefused: (error) => Effect.succeed(refused(error.message)),
        UnknownSession: () => Effect.succeed(refused(NOT_SUGGESTED.closed)),
        UnknownBlock: (error) => Effect.succeed(refused(NOT_SUGGESTED.noBlock(error.block))),
        Forbidden: (error) => Effect.succeed(refused(NOT_SUGGESTED.refused(error.command))),
        InstructionModeOn: () => Effect.succeed(refused(NOT_SUGGESTED.instructionModeOn)),
        RpcClientError: (error) => Effect.succeed(refused(NOT_SUGGESTED.unanswered(error))),
      }),
      catchUnlessInterrupted((cause) => Effect.succeed(refused(NOT_SUGGESTED.failed(cause)))),
    )
