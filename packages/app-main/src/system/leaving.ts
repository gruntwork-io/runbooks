import { Effect, FiberSet, type Scope } from "effect"
import { errorMessage } from "@runbooks/core/errors/message"

const PASS_MS = 60_000

type LeaveReason = "quit" | "restart"

export interface LeavingWindow {
  on(event: "close", listener: (event: { preventDefault(): void }) => void): unknown
  once(event: "ready-to-show", listener: () => void): unknown
}

export interface LeavingOptions {
  readonly window: LeavingWindow
  readonly quit: () => void
  readonly stopping: () => boolean
  readonly log: (line: string) => void
  readonly now?: () => number
}

export interface Leaving {
  readonly leave: (why: LeaveReason, go: () => void) => Promise<void>
  readonly shuttingDown: () => void
  readonly quittingForUpdate: () => void
  readonly installFailed: () => void
  readonly asks: <E>(
    mayStop: (why: LeaveReason) => Effect.Effect<boolean, E>,
  ) => Effect.Effect<void, never, Scope.Scope>
}

export function makeLeaving({
  window,
  quit,
  stopping,
  log,
  now = Date.now,
}: LeavingOptions): Leaving {
  let shown = false
  let passUntil = 0
  let question: ((why: LeaveReason) => Promise<boolean>) | undefined
  const openPass = () => {
    passUntil = now() + PASS_MS
  }
  const asking = () => (now() < passUntil ? undefined : question)

  const leave = async (why: LeaveReason, go: () => void) => {
    const ask = asking()
    if (ask !== undefined) {
      const agreed = await ask(why).catch((error: unknown) => {
        log(`Couldn't ask before stopping: ${errorMessage(error)}`)
        return true
      })
      if (!agreed) return
    }
    openPass()
    go()
  }

  // windowPlace.ts holds the window at 0x0 on a close until this same tick.
  window.once("ready-to-show", () => {
    setImmediate(() => {
      shown = true
    })
  })
  window.on("close", (event) => {
    if (!shown || stopping() || asking() === undefined) return
    event.preventDefault()
    void leave("quit", quit)
  })

  return {
    leave,
    shuttingDown: openPass,
    quittingForUpdate: openPass,
    installFailed: () => {
      passUntil = 0
    },
    asks: (mayStop) =>
      Effect.gen(function* () {
        const run = yield* FiberSet.makeRuntimePromise()
        question = (why) => run(mayStop(why))
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            question = undefined
          }),
        )
      }),
  }
}
