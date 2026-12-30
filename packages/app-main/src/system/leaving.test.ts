import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Exit, Scope } from "effect"
import { makeLeaving, type LeavingWindow } from "./leaving.ts"

const settle = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve)
  })

function fakeWindow() {
  let onClose: ((event: { preventDefault(): void }) => void) | undefined
  let onReady: (() => void) | undefined
  const window: LeavingWindow = {
    on: (_event, listener) => {
      onClose = listener
    },
    once: (_event, listener) => {
      onReady = listener
    },
  }
  const close = () => {
    let held = false
    onClose?.({
      preventDefault: () => {
        held = true
      },
    })
    return held ? "held" : "closes"
  }
  return { window, close, ready: () => onReady?.() }
}

function leaving() {
  const { window, close, ready } = fakeWindow()
  const quits: string[] = []
  const logged: string[] = []
  const state = { stopping: false, time: 1_000 }
  const made = makeLeaving({
    window,
    // A second quit must not close again, or a broken pass would loop without end.
    quit: () => void quits.push(quits.length === 0 ? close() : "quit again"),
    stopping: () => state.stopping,
    log: (line) => logged.push(line),
    now: () => state.time,
  })
  const show = async () => {
    ready()
    await settle()
  }
  return { ...made, close, ready, show, quits, logged, state }
}

async function asking<E>(
  made: ReturnType<typeof leaving>,
  answer: () => Effect.Effect<boolean, E>,
) {
  const asked: string[] = []
  const scope = Effect.runSync(Scope.make())
  await Effect.runPromise(
    Scope.provide(
      made.asks((why) => {
        asked.push(why)
        return answer()
      }),
      scope,
    ),
  )
  const end = () => Effect.runPromise(Scope.close(scope, Exit.void))
  return { asked, end }
}

describe("leaving", () => {
  it("lets the window close, asking nothing, until one tick after it was ready to show", async () => {
    const made = leaving()
    const { asked } = await asking(made, () => Effect.succeed(false))
    expect(made.close()).toBe("closes")
    made.ready()
    expect(made.close()).toBe("closes")
    expect(asked).toEqual([])
    await settle()
    expect(made.close()).toBe("held")
    expect(asked).toEqual(["quit"])
  })

  it("holds the close until the answer is to stop, then quits once and lets that close through", async () => {
    const made = leaving()
    await made.show()
    const answer = Deferred.makeUnsafe<boolean>()
    const { asked } = await asking(made, () => Deferred.await(answer))
    expect(made.close()).toBe("held")
    await settle()
    expect(made.quits).toEqual([])
    Deferred.doneUnsafe(answer, Effect.succeed(true))
    await settle()
    expect(made.quits).toEqual(["closes"])
    expect(asked).toEqual(["quit"])
  })

  it("stays open on Keep running, and asks again at the next close", async () => {
    const made = leaving()
    await made.show()
    const { asked } = await asking(made, () => Effect.succeed(false))
    expect(made.close()).toBe("held")
    await settle()
    expect(made.close()).toBe("held")
    await settle()
    expect(made.quits).toEqual([])
    expect(asked).toEqual(["quit", "quit"])
  })

  it("asks nothing at a close while a signal or a quit is under way", async () => {
    const made = leaving()
    await made.show()
    const { asked } = await asking(made, () => Effect.succeed(false))
    made.state.stopping = true
    expect(made.close()).toBe("closes")
    expect(asked).toEqual([])
  })

  it("asks nothing before a question is handed in, or once its scope has closed", async () => {
    const made = leaving()
    await made.show()
    const gone: string[] = []
    expect(made.close()).toBe("closes")
    const first = made.leave("restart", () => gone.push("before"))
    expect(gone).toEqual(["before"])
    await first
    made.state.time += 60_000
    const { asked, end } = await asking(made, () => Effect.succeed(false))
    await end()
    expect(made.close()).toBe("closes")
    await made.leave("restart", () => gone.push("after"))
    expect(gone).toEqual(["before", "after"])
    expect(asked).toEqual([])
  })

  it("quits, and says why, when the engine ends while the question is open", async () => {
    const made = leaving()
    await made.show()
    const { end } = await asking(made, () => Effect.never)
    expect(made.close()).toBe("held")
    await settle()
    expect(made.quits).toEqual([])
    await end()
    await settle()
    expect(made.quits).toEqual(["closes"])
    expect(made.logged).toHaveLength(1)
  })

  it("quits, and says why, when the question fails", async () => {
    const made = leaving()
    await made.show()
    await asking(made, () => Effect.fail(new Error("no box")))
    expect(made.close()).toBe("held")
    await settle()
    expect(made.quits).toEqual(["closes"])
    expect(made.logged).toEqual(["Couldn't ask before stopping: no box"])
  })

  it("asks nothing for a minute once the computer shuts down", async () => {
    const made = leaving()
    await made.show()
    const { asked } = await asking(made, () => Effect.succeed(false))
    made.shuttingDown()
    made.state.time += 59_999
    expect(made.close()).toBe("closes")
    expect(asked).toEqual([])
    made.state.time += 1
    expect(made.close()).toBe("held")
    expect(asked).toEqual(["quit"])
    made.shuttingDown()
    const gone: string[] = []
    await made.leave("restart", () => gone.push("went"))
    expect(gone).toEqual(["went"])
    expect(asked).toEqual(["quit"])
  })

  it("asks nothing at the installer's quit, however long after the restart it comes", async () => {
    const made = leaving()
    await made.show()
    const { asked } = await asking(made, () => Effect.succeed(true))
    await made.leave("restart", () => {})
    made.state.time += 600_000
    made.quittingForUpdate()
    expect(made.close()).toBe("closes")
    expect(asked).toEqual(["restart"])
  })

  it("asks again at the next close once the install has failed", async () => {
    const made = leaving()
    await made.show()
    const { asked } = await asking(made, () => Effect.succeed(true))
    await made.leave("restart", () => {})
    made.installFailed()
    expect(made.close()).toBe("held")
    expect(asked).toEqual(["restart", "quit"])
  })

  it("never restarts on Keep running", async () => {
    const made = leaving()
    await made.show()
    const { asked } = await asking(made, () => Effect.succeed(false))
    const installs: string[] = []
    await made.leave("restart", () => installs.push("install"))
    expect(installs).toEqual([])
    expect(asked).toEqual(["restart"])
  })

  it("restarts once on Stop, and asks nothing at the closes the restart causes", async () => {
    const made = leaving()
    await made.show()
    const { asked } = await asking(made, () => Effect.succeed(true))
    const closes: string[] = []
    await made.leave("restart", () => closes.push(made.close()))
    expect(closes).toEqual(["closes"])
    expect(made.close()).toBe("closes")
    expect(asked).toEqual(["restart"])
  })
})
