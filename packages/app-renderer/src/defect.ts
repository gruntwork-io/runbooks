import { Cause, Effect } from "effect"
import type { RpcClientError } from "effect/rpc"

export const defectText = (cause: Cause.Cause<unknown>): string => {
  const defect = Cause.squash(cause)
  return defect instanceof Error ? defect.message : String(defect)
}

export const clientErrorText = (error: RpcClientError.RpcClientError): string =>
  error.reason.message

export const failureLines = (so: string) => {
  const failedBecause = (reason: string) =>
    `Something in Runbooks failed${so}. Quit and open it again; if it happens again, report an issue. Details: ${reason}`
  return {
    closed: `This session is closed${so}. Open it again with Switch Session.`,
    noBlock: (block: string) => `The engine has no block ${block} in this runbook's session${so}.`,
    refused: (command: string) =>
      `Runbooks can't do that from this window${so}. This is a fault in Runbooks: please report it. Details: ${command}`,
    instructionModeOn: `Instruction mode is on, which runs nothing${so}.`,
    unanswered: (error: RpcClientError.RpcClientError) =>
      `Runbooks stopped responding${so}. Quit and open it again. Details: ${clientErrorText(error)}`,
    failedBecause,
    failed: (cause: Cause.Cause<unknown>) => failedBecause(defectText(cause)),
  }
}

export const catchUnlessInterrupted =
  <B>(onCause: (cause: Cause.Cause<unknown>) => Effect.Effect<B>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A | B, never, R> =>
    Effect.catchCause(effect, (cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.interrupt : onCause(cause),
    )
