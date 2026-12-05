import { Effect } from "effect"

/**
 * The error for a state the code rules out: `what` says which, as a clause
 * with no full stop. A person reads it as a block's or a call's unexpected
 * error, so its message says first that the fault is in Runbooks, not in
 * the runbook. A failure a runbook, a person or the OS can cause is not
 * one: it goes in the Effect's error channel.
 *
 * Code that returns an Effect dies with it through `bugInRunbooks`. Code
 * that can't, a synchronous callback, a getter or a module's top level,
 * throws it; an Effect that runs that code then dies with it.
 */
export const bugInRunbooksError = (what: string): Error =>
  new Error(`This is a bug in Runbooks, not in the runbook: ${what}.`)

/** Ends an Effect with a defect, for a state the code rules out: `bugInRunbooksError(what)`. */
export const bugInRunbooks = (what: string): Effect.Effect<never> =>
  Effect.die(bugInRunbooksError(what))

/**
 * Runs `run`, a promise Runbooks' own code settles and never rejects: a
 * promise built to resolve, or a function that catches what it can't
 * finish. `what` names it, as a clause with no full stop. A rejection is a
 * bug in Runbooks (`bugInRunbooksError`), which names the promise and what
 * it was rejected with; `Effect.promise` would end the Effect with the
 * rejection alone, the OS's own words, which a person reads as the
 * runbook's. A promise that can reject for a reason the OS, a person or a
 * runbook causes goes through `Effect.tryPromise` with an error of its own.
 */
export const neverRejects = <A>(
  what: string,
  run: (signal: AbortSignal) => PromiseLike<A>,
): Effect.Effect<A> =>
  Effect.tryPromise({
    try: run,
    catch: (rejection) =>
      bugInRunbooksError(
        `${what} rejected with ${rejection instanceof Error ? rejection.message : String(rejection)}`,
      ),
  }).pipe(Effect.orDie)
