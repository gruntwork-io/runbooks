import { describe, expect, it } from "bun:test"
import { Effect, Schema } from "effect"
import { BlockId, SessionId } from "@runbooks/core/protocol"
import { makeEngineClient } from "./engine.ts"
import { dies, fails, fakeMain } from "./fakeMain.ts"
import { lookUp } from "./lookup.ts"

const SESSION = Schema.decodeSync(SessionId)("1b9d6bcd-bbfd-7b2d-9b5d-ab8dfbbd4bed")
const BLOCK = Schema.decodeSync(BlockId)("clone")
const REQUEST = { _tag: "Owners" } as const

const looking = (answer: unknown) => {
  const main = fakeMain((tag) => (tag === "Lookup" ? answer : undefined))
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const engine = yield* makeEngineClient(main.bridge)
        const outcome = yield* lookUp(engine, SESSION, BLOCK, REQUEST)
        return { outcome, asked: main.asked }
      }),
    ).pipe(Effect.timeout("2 seconds")),
  )
}

describe("a view's lookup", () => {
  it("sends the block and the request as they are, and gives the reply as the block gave it", async () => {
    const reply = { _tag: "Owners", owners: [], truncated: false }
    const { outcome, asked } = await looking(reply)
    expect(outcome).toEqual({ _tag: "Replied", reply })
    expect(asked).toEqual([
      { tag: "Lookup", payload: { session: SESSION, block: BLOCK, request: REQUEST } },
    ])
  })

  it("says why there is no reply: the block's own words, the engine's refusal, a closed session, a command it doesn't take, or a defect", async () => {
    const said = async (answer: unknown) => (await looking(answer)).outcome
    expect(
      await said(fails({ _tag: "LookupFailed", message: "GitHub at github.com answered 403." })),
    ).toEqual({ _tag: "Failed", said: "GitHub at github.com answered 403." })
    expect(
      await said(
        fails({
          _tag: "LookupRefused",
          block: "clone",
          reason: "notSignedIn",
          message: "git can't give its git credential now. Sign in there, then try again.",
        }),
      ),
    ).toEqual({
      _tag: "Failed",
      said: "git can't give its git credential now. Sign in there, then try again.",
    })
    expect(await said(fails({ _tag: "UnknownSession", session: SESSION }))).toEqual({
      _tag: "Failed",
      said: "This session is closed, so nothing was listed. Open it again with Switch Session.",
    })
    expect(await said(fails({ _tag: "UnknownBlock", session: SESSION, block: "clone" }))).toEqual({
      _tag: "Failed",
      said: "The engine has no block clone in this runbook's session, so nothing was listed.",
    })
    expect(
      await said(
        fails({ _tag: "Forbidden", command: "Lookup", origin: "person", reason: "personOnly" }),
      ),
    ).toEqual({
      _tag: "Failed",
      said: "Runbooks can't do that from this window, so nothing was listed. This is a fault in Runbooks: please report it. Details: Lookup",
    })
    expect(await said(dies({ name: "Error", message: "main fell over" }))).toEqual({
      _tag: "Failed",
      said: "Something in Runbooks failed, so nothing was listed. Quit and open it again; if it happens again, report an issue. Details: main fell over",
    })
  })
})
