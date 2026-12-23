import { describe, expect, it } from "bun:test"
import { Effect, Exit, Fiber, Schema } from "effect"
import { BlockId, LIMITS, SessionId } from "@runbooks/core/protocol"
import { makeEngineClient } from "./engine.ts"
import { dies, fails, fakeMain } from "./fakeMain.ts"
import { suggest, type SuggestAsk } from "./suggest.ts"

const SESSION = Schema.decodeSync(SessionId)("1b9d6bcd-bbfd-7b2d-9b5d-ab8dfbbd4bed")
const BLOCK = Schema.decodeSync(BlockId)("config")

const asking = (answer: unknown, ask: Partial<SuggestAsk> = {}) => {
  const main = fakeMain((tag) => (tag === "Suggest" ? answer : undefined))
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const engine = yield* makeEngineClient(main.bridge)
        const given = { field: "region", query: "", refresh: false, ...ask }
        const outcome = yield* suggest(engine, SESSION, BLOCK, given)
        return { outcome, asked: main.asked }
      }),
    ).pipe(Effect.timeout("2 seconds")),
  )
}

describe("asking the engine for a field's suggestions", () => {
  it("sends the field and what was typed, cut to what the engine takes, and gives its answer as it is", async () => {
    const reply = { _tag: "Items", items: [{ value: "1", label: "one" }], more: true }
    const { outcome, asked } = await asking(reply, { query: "eu" })
    expect(outcome).toEqual(reply as never)
    const payload = { session: SESSION, block: BLOCK, field: "region", query: "eu" }
    expect(asked).toEqual([{ tag: "Suggest", payload }])
    const long = await asking({ _tag: "NotOffered" }, { query: "a".repeat(9_999), refresh: true })
    expect(long.outcome).toEqual({ _tag: "NotOffered" })
    const query = "a".repeat(LIMITS.maxSuggestQueryChars)
    expect(long.asked).toEqual([{ tag: "Suggest", payload: { ...payload, query, refresh: true } }])
  })

  it.each([
    [
      { _tag: "SuggestRefused", block: "config", reason: "busy", message: "Try again soon." },
      "Try again soon.",
    ],
    [
      { _tag: "UnknownSession", session: SESSION },
      "This session is closed, so nothing was suggested. Open it again with Switch Session.",
    ],
    [
      { _tag: "UnknownBlock", session: SESSION, block: "config" },
      "The engine has no block config in this runbook's session, so nothing was suggested.",
    ],
    [
      { _tag: "Forbidden", command: "Suggest", origin: "person", reason: "personOnly" },
      "Runbooks can't do that from this window, so nothing was suggested. This is a fault in Runbooks: please report it. Details: Suggest",
    ],
    [
      { _tag: "InstructionModeOn", command: "Suggest" },
      "Instruction mode is on, which runs nothing, so nothing was suggested.",
    ],
  ])("says why there is no answer: %j", async (error, said) => {
    expect((await asking(fails(error))).outcome).toEqual({ _tag: "Refused", said })
  })

  it("says that Runbooks failed, with the fault's words", async () => {
    expect((await asking(dies({ name: "Error", message: "main fell over" }))).outcome).toEqual({
      _tag: "Refused",
      said: "Something in Runbooks failed, so nothing was suggested. Quit and open it again; if it happens again, report an issue. Details: main fell over",
    })
  })

  it("says that Runbooks stopped responding, where the request can't be sent", async () => {
    const send = () => {
      throw new Error("closed")
    }
    const outcome = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* makeEngineClient({ ...fakeMain(() => undefined).bridge, send })
          const ask = { field: "region", query: "", refresh: false }
          return yield* suggest(engine, SESSION, BLOCK, ask)
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
    expect(outcome).toEqual({
      _tag: "Refused",
      said: "Runbooks stopped responding, so nothing was suggested. Quit and open it again. Details: The window couldn't send its request.",
    })
  })

  it("stays interrupted when it is, and tells the engine to stop", async () => {
    const main = fakeMain(() => undefined)
    const [exit, stopped] = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* makeEngineClient(main.bridge)
          const ask = { field: "region", query: "", refresh: false }
          const fiber = yield* Effect.forkChild(suggest(engine, SESSION, BLOCK, ask))
          yield* Effect.sleep("5 millis")
          yield* Fiber.interrupt(fiber)
          yield* Effect.sleep("5 millis")
          return [yield* Fiber.await(fiber), main.interrupted] as const
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
    expect(Exit.hasInterrupts(exit)).toBe(true)
    expect(stopped).toEqual(["Suggest"])
  })
})
