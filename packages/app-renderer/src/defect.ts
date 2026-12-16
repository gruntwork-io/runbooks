import { Cause, Effect } from "effect"
import type { RpcClientError } from "effect/rpc"

export const defectText = (cause: Cause.Cause<unknown>): string => {
  const defect = Cause.squash(cause)
  return defect instanceof Error ? defect.message : String(defect)
}

export const clientErrorText = (error: RpcClientError.RpcClientError): string =>
  error.reason.message

export const failureLines = (so: string) => ({
  closed: `This runbook's session closed${so}.`,
  noBlock: (block: string) => `The engine has no block ${block} in this runbook's session${so}.`,
  refused: (what: string) => `The engine doesn't take ${what} from this window${so}.`,
  instructionModeOn: `Instruction mode is on, which runs nothing${so}.`,
  unanswered: (error: RpcClientError.RpcClientError) =>
    `The engine did not answer${so}: ${clientErrorText(error)}`,
  failed: (cause: Cause.Cause<unknown>) => `The engine failed${so}: ${defectText(cause)}`,
})

export const catchUnlessInterrupted =
  <B>(onCause: (cause: Cause.Cause<unknown>) => Effect.Effect<B>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A | B, never, R> =>
    Effect.catchCause(effect, (cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.interrupt : onCause(cause),
    )
