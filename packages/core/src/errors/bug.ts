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
