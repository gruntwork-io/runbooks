/**
 * Reads main makes again on asking, one at a time: PATH from the login shell
 * (shellEnvironment.ts) and the system's trust store (trust.ts).
 */
import { Deferred, Effect } from "effect"

/**
 * Asks for reads of `read`, one at a time, each ask ending once a read that
 * started after it has ended. An ask while a read runs waits for the read
 * queued after it, queueing it if no ask has yet: one read waits, however
 * many ask. A read that began before the ask could miss what changed just
 * before it, so no ask takes the answer of one already running. A failed
 * read should be an answer. One that rejects or throws anyway is a defect
 * to its askers, and the reads go on: the next ask starts one.
 *
 * `ask` starts the read, or queues it, at once; the effect it gives waits
 * for its answer.
 */
export function oneReadAtATime<A>(read: () => Promise<A>): () => Effect.Effect<A> {
  /** The read running, by what its askers wait for, if one is. */
  let running: Deferred.Deferred<A> | undefined
  /** The read asked for while one runs, which starts when it ends, if one was. */
  let queued: Deferred.Deferred<A> | undefined

  /** Runs the read `answer`'s askers wait for, then the one queued during it, if one was. */
  const start = (answer: Deferred.Deferred<A>): void => {
    running = answer
    /** Answers this read's askers, then starts the one queued, however it ended. */
    const settle = (answered: Effect.Effect<A>) => {
      Deferred.doneUnsafe(answer, answered)
      running = queued
      queued = undefined
      if (running !== undefined) start(running)
    }
    // Through a promise of its own, so a read that throws rejects it.
    void new Promise<A>((resolve) => {
      resolve(read())
    }).then(
      (answered) => settle(Effect.succeed(answered)),
      (error: unknown) => settle(Effect.die(error)),
    )
  }

  return () => {
    if (running === undefined) {
      const answer = Deferred.makeUnsafe<A>()
      start(answer)
      return Deferred.await(answer)
    }
    queued ??= Deferred.makeUnsafe<A>()
    return Deferred.await(queued)
  }
}
