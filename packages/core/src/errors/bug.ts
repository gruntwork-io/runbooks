import { Effect } from "effect"
import { errorMessage } from "./message.ts"

/** Not for a failure a runbook, a person or the OS causes: that is a typed error. */
export const bugInRunbooksError = (what: string, options?: { readonly cause?: unknown }): Error =>
  new Error(
    `This is a bug in Runbooks, not in the runbook: ${what.endsWith(".") ? what.slice(0, -1) : what}.`,
    options,
  )

export const bugInRunbooks = (what: string): Effect.Effect<never> =>
  Effect.die(bugInRunbooksError(what))

export const neverRejects = <A>(
  what: string,
  run: (signal: AbortSignal) => PromiseLike<A>,
): Effect.Effect<A> =>
  Effect.tryPromise({
    try: run,
    catch: (rejection) =>
      bugInRunbooksError(`${what} rejected with ${errorMessage(rejection)}`, {
        cause: rejection,
      }),
  }).pipe(Effect.orDie)
