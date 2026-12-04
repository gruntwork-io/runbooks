import { Effect } from "effect"

/**
 * Ends an Effect with a defect, for a state the code rules out: `what` says
 * which, as a clause with no full stop. A person reads a defect as a block's
 * or a call's unexpected error, so the message says first that the fault is
 * in Runbooks, not in the runbook. A failure a runbook, a person or the OS
 * can cause is not a defect: it goes in the Effect's error channel.
 */
export const bugInRunbooks = (what: string): Effect.Effect<never> =>
  Effect.die(new Error(`This is a bug in Runbooks, not in the runbook: ${what}.`))
