import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { Cause, Effect, Exit } from "effect"
import { oneReadAtATime } from "./oneReadAtATime.ts"

/** Rejections no one handled while a test ran. */
let unhandled: Array<unknown>
const hear = (reason: unknown) => unhandled.push(reason)
beforeEach(() => {
  unhandled = []
  process.on("unhandledRejection", hear)
})
afterEach(() => {
  process.off("unhandledRejection", hear)
})

/** The defect an ask ended with, or its answer. */
const endOf = async <A>(ask: () => Effect.Effect<A>) => {
  const exit = await Effect.runPromiseExit(ask())
  return Exit.isSuccess(exit) ? { answer: exit.value } : { defect: Cause.squash(exit.cause) }
}

describe("oneReadAtATime", () => {
  it("gives a read that rejects to its askers as a defect, and starts the next ask's read", async () => {
    let reads = 0
    const broken = new Error("the read broke")
    const ask = oneReadAtATime(() => {
      reads += 1
      return reads === 1 ? Promise.reject(broken) : Promise.resolve(reads)
    })
    expect(await endOf(ask)).toEqual({ defect: broken })
    expect(await endOf(ask)).toEqual({ answer: 2 })
    // Let a rejection no one handled surface before looking.
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })
    expect(unhandled).toEqual([])
  })

  it("does the same for a read that throws before it gives a promise", async () => {
    let reads = 0
    const ask = oneReadAtATime(() => {
      reads += 1
      if (reads === 1) throw new Error("no promise")
      return Promise.resolve(reads)
    })
    expect(await endOf(ask)).toEqual({ defect: new Error("no promise") })
    expect(await endOf(ask)).toEqual({ answer: 2 })
  })

  it("starts the read queued during one that rejects, for the asks that waited on it", async () => {
    let reads = 0
    let reject!: (error: Error) => void
    const ask = oneReadAtATime(() => {
      reads += 1
      return reads === 1
        ? new Promise<number>((_, rejecting) => {
            reject = rejecting
          })
        : Promise.resolve(reads)
    })
    const first = Effect.runPromiseExit(ask())
    const queued = Effect.runPromise(ask())
    reject(new Error("the read broke"))
    expect(Exit.isFailure(await first)).toBe(true)
    expect(await queued).toBe(2)
  })
})
