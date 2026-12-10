/**
 * A block's lookup, asked for its view (`Lookup`): what GitClone's browsers
 * ask the engine, which the engine answers with the block's own words as
 * JSON the view decodes with the block's schema. The engine never gives
 * the window a credential: the reply holds what the block lists.
 *
 * What came of it is the reply, or the words to show for why there is none:
 * the block's own for what it could not list (`LookupFailed`), the engine's
 * for what it refused (`LookupRefused`), and the window's for a session
 * that closed, a command the engine doesn't take from it, no answer or a
 * defect, as every ask the window makes says them (`failureLines`).
 */
import { Effect } from "effect"
import type { Schema } from "effect"
import type { LookedUp } from "@runbooks/ui/lookup"
import type { BlockView, EngineClient, SessionId } from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "./defect.ts"

type BlockId = BlockView["block"]

const NOT_LISTED = failureLines(", so nothing was listed")

const failed = (said: string): LookedUp => ({ _tag: "Failed", said })

/** Asks the lookup of `block` in `session` for `request`. */
export const lookUp = (
  engine: EngineClient,
  session: SessionId,
  block: BlockId,
  request: Schema.Json,
): Effect.Effect<LookedUp> =>
  engine.Lookup({ session, block, request }).pipe(
    Effect.map((reply): LookedUp => ({ _tag: "Replied", reply })),
    Effect.catchTags({
      LookupFailed: (error) => Effect.succeed(failed(error.message)),
      LookupRefused: (error) => Effect.succeed(failed(error.message)),
      UnknownSession: () => Effect.succeed(failed(NOT_LISTED.closed)),
      UnknownBlock: (error) => Effect.succeed(failed(NOT_LISTED.noBlock(error.block))),
      Forbidden: (error) => Effect.succeed(failed(NOT_LISTED.refused(error.command))),
      InstructionModeOn: () => Effect.succeed(failed(NOT_LISTED.instructionModeOn)),
      RpcClientError: (error) => Effect.succeed(failed(NOT_LISTED.unanswered(error))),
    }),
    catchUnlessInterrupted((cause) => Effect.succeed(failed(NOT_LISTED.failed(cause)))),
  )
