import { describe, expect, it } from "bun:test"
import type { MessageBoxOptions } from "electron"
import { Deferred, Effect, Exit, Fiber, Queue, Schema } from "effect"
import { TestClock } from "effect/testing"
import { BlockSummary, SessionId, type Stopping, UnknownSession } from "@runbooks/core/protocol"
import { makeStopQuestion, type ScriptsClient, StopNotAsked } from "./stopQuestion.ts"

const id = (last: number) =>
  Schema.decodeSync(SessionId)(`0199a5c2-7e3b-7c4d-9a1f-3b2c4d5e6f7${last}`)

const block = (cls: "task" | "credential", status: "Running" | "Idle"): BlockSummary =>
  Schema.decodeUnknownSync(BlockSummary)({
    block: "a",
    tag: "Example",
    class: cls,
    actions: [],
    status: { _tag: status },
    ...(cls === "task" ? { canRun: { _tag: "Ready" } } : {}),
  })

const RUNNING = block("task", "Running")
const IDLE = block("task", "Idle")

type Held = ReadonlyArray<BlockSummary> | "gone" | "refused" | "defect" | "silent" | "cut off"

const clientOf = (...sessions: ReadonlyArray<Held>): ScriptsClient => ({
  ListSessions: () => Effect.succeed(sessions.map((_, index) => ({ session: id(index) }))),
  GetSession: ({ session }) => {
    const held = sessions.find((_, index) => id(index) === session) ?? "gone"
    if (held === "gone") return Effect.fail(new UnknownSession({ session }))
    if (held === "refused") return Effect.fail("refused")
    if (held === "defect") return Effect.die("defect")
    if (held === "silent") return Effect.never
    if (held === "cut off") return Effect.interrupt
    return Effect.succeed({ blocks: held })
  },
})

const asking = (answer: () => Promise<number | undefined> = () => Promise.resolve(1)) => {
  const did: string[] = []
  const boxes: MessageBoxOptions[] = []
  const question = makeStopQuestion({
    show: (box) => {
      did.push("box")
      boxes.push(box)
      return answer()
    },
    front: () => void did.push("front"),
  })
  return { question, boxes, did }
}

const ask = (
  client: ScriptsClient,
  { stopping = "quit", session }: { stopping?: Stopping; session?: SessionId } = {},
  answer?: () => Promise<number | undefined>,
) => {
  const host = asking(answer)
  return Effect.runPromise(host.question.mayStop(client, stopping, session)).then((may) => ({
    ...host,
    may,
  }))
}

describe("the question before running scripts are stopped", () => {
  it("lets the person go on without a box when nothing runs", async () => {
    for (const client of [clientOf(), clientOf([IDLE], [])]) {
      const { may, did } = await ask(client)
      expect([may, did]).toEqual([true, []])
    }
  })

  it("asks in a warning box whose default and cancel keep the script running, with the window brought to the front first", async () => {
    const { may, boxes, did } = await ask(clientOf([RUNNING]))
    expect(may).toBe(true)
    expect(did).toEqual(["front", "box"])
    expect(boxes).toEqual([
      {
        type: "warning",
        message: "Stop the running script?",
        detail: "A script is still running. Closing Runbooks stops it.",
        buttons: ["Keep running", "Stop and close"],
        defaultId: 0,
        cancelId: 0,
      },
    ])
  })

  it("says no when the person keeps the script running, and when the window is gone", async () => {
    for (const answer of [0, undefined]) {
      const { may, boxes } = await ask(clientOf([RUNNING]), {}, () => Promise.resolve(answer))
      expect([answer, may, boxes.length]).toEqual([answer, false, 1])
    }
  })

  it("counts the running scripts of every open session when none is named", async () => {
    const { boxes } = await ask(clientOf([RUNNING], [IDLE], [RUNNING, RUNNING]))
    expect(boxes[0]?.detail).toBe("3 scripts are still running. Closing Runbooks stops them.")
  })

  it("looks at the named session only", async () => {
    const client = clientOf([RUNNING], [IDLE])
    const quiet = await ask(client, { session: id(1) })
    expect([quiet.may, quiet.boxes]).toEqual([true, []])
    const busy = await ask(client, { session: id(0) })
    expect(busy.boxes[0]?.message).toBe("Stop the running script?")
  })

  it("asks nothing about a sign-in at work", async () => {
    const { may, boxes } = await ask(clientOf([block("credential", "Running"), IDLE]))
    expect([may, boxes]).toEqual([true, []])
  })

  it("counts no script in a session that has gone", async () => {
    const all = await ask(clientOf("gone", [RUNNING]))
    expect(all.boxes[0]?.message).toBe("Stop the running script?")
    const named = await ask(clientOf("gone"), { session: id(0) })
    expect([named.may, named.boxes]).toEqual([true, []])
  })

  it("asks with the couldn't-check words when the check fails or dies", async () => {
    const unlisted: ScriptsClient = { ...clientOf(), ListSessions: () => Effect.fail("refused") }
    for (const client of [unlisted, clientOf([RUNNING], "refused"), clientOf("defect")]) {
      const { boxes } = await ask(client)
      expect(boxes[0]?.message).toBe("Stop a script that may be running?")
    }
  })

  it("asks with the couldn't-check words once the check has had 2 seconds", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { question, boxes } = asking()
        const fiber = yield* Effect.forkChild(question.mayStop(clientOf("silent"), "quit"))
        yield* TestClock.adjust("1999 millis")
        expect(boxes).toEqual([])
        yield* TestClock.adjust("1 millis")
        expect(yield* Fiber.join(fiber)).toBe(true)
        expect(boxes[0]?.message).toBe("Stop a script that may be running?")
      }).pipe(Effect.provide(TestClock.layer())),
    ))

  it("asks nothing and ends interrupted when the check is cut off", async () => {
    const { question, boxes } = asking()
    const exit = await Effect.runPromiseExit(question.mayStop(clientOf("cut off"), "quit"))
    expect(Exit.hasInterrupts(exit)).toBe(true)
    expect(boxes).toEqual([])
  })

  it("shows one box at a time: another way to stop brings the window to the front and says no", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const answer = yield* Deferred.make<number>()
        const shown = yield* Deferred.make<void>()
        const { question, did } = asking(() => {
          Deferred.doneUnsafe(shown, Effect.void)
          return Effect.runPromise(Deferred.await(answer))
        })
        const client = clientOf([RUNNING])
        const first = yield* Effect.forkChild(question.mayStop(client, "close"))
        yield* Deferred.await(shown)
        expect(yield* question.mayStop(client, "close")).toBe(false)
        expect(did).toEqual(["front", "box", "front"])
        expect(yield* question.mayStop(clientOf([IDLE]), "quit")).toBe(true)
        yield* Deferred.succeed(answer, 1)
        expect(yield* Fiber.join(first)).toBe(true)
        expect(yield* question.mayStop(client, "quit")).toBe(true)
        expect(did).toEqual(["front", "box", "front", "front", "box"])
      }),
    ))

  const held = () => {
    const up = Effect.runSync(Queue.unbounded<(answer: number) => void>())
    const host = asking(
      () =>
        new Promise((resolve) => {
          Queue.offerUnsafe(up, resolve)
        }),
    )
    const answer = (response: number) => Effect.map(Queue.take(up), (put) => put(response))
    const press = (client: ScriptsClient, stopping: Stopping) =>
      Effect.forkChild(host.question.mayStop(client, stopping), { startImmediately: true })
    return { ...host, answer, press }
  }

  it.each<Stopping>(["quit", "close", "open"])(
    "asks about quitting once a quit has taken down the box of %s, which reads as Keep running",
    (stopping) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { press, answer, boxes } = held()
          const client = clientOf([RUNNING])
          const first = yield* press(client, stopping)
          const quit = yield* press(client, "quit")
          expect(boxes).toHaveLength(1)
          yield* answer(0)
          expect(yield* Fiber.join(first)).toBe(false)
          yield* answer(1)
          expect(yield* Fiber.join(quit)).toBe(true)
          expect(boxes).toHaveLength(2)
          expect(boxes[1]?.detail).toBe("A script is still running. Closing Runbooks stops it.")
        }),
      ),
  )

  it("says no to a second quit after a second, and adds no box, while the first box stays up", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { press, answer, did } = held()
        const client = clientOf([RUNNING])
        const first = yield* press(client, "quit")
        const second = yield* press(client, "quit")
        expect(did).toEqual(["front", "box", "front"])
        yield* TestClock.adjust("999 millis")
        expect(second.pollUnsafe()).toBeUndefined()
        yield* TestClock.adjust("1 millis")
        expect(yield* Fiber.join(second)).toBe(false)
        yield* answer(1)
        expect(yield* Fiber.join(first)).toBe(true)
        expect(did).toEqual(["front", "box", "front"])
      }).pipe(Effect.provide(TestClock.layer())),
    ))

  it("holds an opening until the box that is up is answered, however long that takes, then asks", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { press, answer, boxes } = held()
        const client = clientOf([RUNNING])
        yield* press(client, "close")
        const opening = yield* press(client, "open")
        yield* TestClock.adjust("1 hour")
        expect(opening.pollUnsafe()).toBeUndefined()
        expect(boxes).toHaveLength(1)
        yield* answer(0)
        yield* TestClock.adjust("1 second")
        yield* answer(1)
        expect(yield* Fiber.join(opening)).toBe(true)
        expect(boxes[1]?.detail).toBe(
          "A script is still running. Opening another runbook stops it.",
        )
      }).pipe(Effect.provide(TestClock.layer())),
    ))

  it("asks about quitting before an opening that waited on the same box, which then waits on", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { press, answer, boxes } = held()
        const client = clientOf([RUNNING])
        yield* press(client, "quit")
        const opening = yield* press(client, "open")
        const quit = yield* press(client, "quit")
        yield* answer(0)
        yield* TestClock.adjust("1 second")
        expect(boxes.map(({ detail }) => detail)).toEqual([
          "A script is still running. Closing Runbooks stops it.",
          "A script is still running. Closing Runbooks stops it.",
        ])
        yield* answer(0)
        expect(yield* Fiber.join(quit)).toBe(false)
        yield* TestClock.adjust("1 second")
        yield* answer(1)
        expect(yield* Fiber.join(opening)).toBe(true)
        expect(boxes[2]?.detail).toBe(
          "A script is still running. Opening another runbook stops it.",
        )
      }).pipe(Effect.provide(TestClock.layer())),
    ))

  it.each<Stopping>(["quit", "restart"])(
    "asks nothing more once the person agreed to %s: a quit that waited is let go, an opening goes on",
    (stopping) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { press, answer, boxes } = held()
          const client = clientOf([RUNNING])
          const leave = yield* press(client, stopping)
          const quit = yield* press(client, "quit")
          const opening = yield* press(client, "open")
          yield* answer(1)
          expect(yield* Fiber.join(leave)).toBe(true)
          expect(yield* Fiber.join(quit)).toBe(false)
          yield* TestClock.adjust("1 second")
          expect(yield* Fiber.join(opening)).toBe(true)
          expect(boxes).toHaveLength(1)
        }).pipe(Effect.provide(TestClock.layer())),
      ),
  )

  const closingClient = (closing: () => boolean): ScriptsClient => ({
    ...clientOf([RUNNING], [IDLE]),
    ListSessions: () =>
      Effect.sync(() => [
        { session: id(0), ...(closing() ? { closing: true as const } : {}) },
        { session: id(1) },
      ]),
  })

  it("counts no script of a session that is closing, named or not", async () => {
    for (const session of [undefined, id(0)]) {
      const { may, boxes } = await ask(
        closingClient(() => true),
        session === undefined ? {} : { session },
      )
      expect([may, boxes]).toEqual([true, []])
    }
  })

  it.each<Stopping>(["quit", "open"])(
    "lets a waiting %s go on with no box of its own once Stop and close closes the session",
    (stopping) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { question, press, answer, boxes } = held()
          let closing = false
          const client = closingClient(() => closing)
          const close = question.mayStop(client, "close", id(0))
          yield* Effect.forkChild(
            Effect.map(close, (may) => {
              closing = may
            }),
            { startImmediately: true },
          )
          const waiting = yield* press(client, stopping)
          yield* answer(1)
          yield* TestClock.adjust("1 second")
          expect(yield* Fiber.join(waiting)).toBe(true)
          expect(boxes).toHaveLength(1)
        }).pipe(Effect.provide(TestClock.layer())),
      ),
  )

  it("asks while another check, which may find nothing, is still under way", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { question, boxes } = asking()
        const slow = yield* Effect.forkChild(question.mayStop(clientOf("silent"), "close"), {
          startImmediately: true,
        })
        expect(yield* question.mayStop(clientOf([RUNNING]), "quit")).toBe(true)
        expect(boxes).toHaveLength(1)
        yield* Fiber.interrupt(slow)
      }),
    ))

  it("fails, saying why, when the box can't be shown, and can ask again after", async () => {
    let broken = true
    const { question, boxes } = asking(() =>
      broken ? Promise.reject(new Error("No window.")) : Promise.resolve(1),
    )
    const mayStop = question.mayStop(clientOf([RUNNING]), "quit")
    const failed = await Effect.runPromise(Effect.flip(mayStop))
    expect(failed).toBeInstanceOf(StopNotAsked)
    expect(failed.message).toBe("No window.")
    broken = false
    expect(await Effect.runPromise(mayStop)).toBe(true)
    expect(boxes).toHaveLength(2)
  })
})
