/**
 * What the window says when asking the engine fails: a refusal the engine
 * gives every caller, no answer, or a defect. Each line ends with what came
 * of it, so every ask says the same failure the same way.
 */
import { Cause, Effect } from "effect"
import type { RpcClientError } from "effect/rpc"

/** The message of the defect in `cause`. */
export const defectText = (cause: Cause.Cause<unknown>): string => {
  const defect = Cause.squash(cause)
  return defect instanceof Error ? defect.message : String(defect)
}

/** Why the engine client couldn't reach the engine, without the reason's class name. */
export const clientErrorText = (error: RpcClientError.RpcClientError): string =>
  error.reason.message

/**
 * The lines for a failed ask, each ending with `so`, what came of it, as
 * ", so nothing was reloaded", or "" when the line says it all.
 */
export const failureLines = (so: string) => ({
  closed: `This runbook's session closed${so}.`,
  noBlock: (block: string) => `The engine has no block ${block} in this runbook's session${so}.`,
  refused: (what: string) => `The engine doesn't take ${what} from this window${so}.`,
  instructionModeOn: `Instruction mode is on, which runs nothing${so}.`,
  unanswered: (error: RpcClientError.RpcClientError) =>
    `The engine did not answer${so}: ${clientErrorText(error)}`,
  failed: (cause: Cause.Cause<unknown>) => `The engine failed${so}: ${defectText(cause)}`,
})

/**
 * `effect`, with any failure or defect given to `onCause`. An interrupt
 * stays one, so unmounting still stops what the window asked.
 */
export const catchUnlessInterrupted =
  <B>(onCause: (cause: Cause.Cause<unknown>) => Effect.Effect<B>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A | B, never, R> =>
    Effect.catchCause(effect, (cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.interrupt : onCause(cause),
    )
