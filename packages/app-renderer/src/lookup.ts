import { Effect } from "effect"
import type { Schema } from "effect"
import type { LookedUp } from "@runbooks/ui/lookup"
import type { BlockView, EngineClient, SessionId } from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "./defect.ts"

type BlockId = BlockView["block"]

const NOT_LISTED = failureLines(", so nothing was listed")

const failed = (said: string): LookedUp => ({ _tag: "Failed", said })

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
