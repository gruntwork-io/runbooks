import { Deferred, Effect } from "effect"

export function oneReadAtATime<A>(read: () => Promise<A>): () => Effect.Effect<A> {
  let running: Deferred.Deferred<A> | undefined
  let queued: Deferred.Deferred<A> | undefined

  const start = (answer: Deferred.Deferred<A>): void => {
    running = answer
    const settle = (answered: Effect.Effect<A>) => {
      Deferred.doneUnsafe(answer, answered)
      running = queued
      queued = undefined
      if (running !== undefined) start(running)
    }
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
