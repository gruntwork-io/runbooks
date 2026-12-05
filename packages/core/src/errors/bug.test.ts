import { describe, expect, it } from "bun:test"
import { Cause, Effect, Exit, Option } from "effect"
import { bugInRunbooks, bugInRunbooksError } from "./bug.ts"

describe("bugInRunbooks", () => {
  it("ends the Effect with a defect, not a failure, whose message says the fault is in Runbooks and then what broke", async () => {
    const exit = await Effect.runPromiseExit(
      bugInRunbooks("a block was ready in an untrusted session"),
    )
    if (!Exit.isFailure(exit)) throw new Error("bugInRunbooks succeeded")
    expect(Cause.hasDies(exit.cause)).toBe(true)
    expect(Option.isNone(Cause.findErrorOption(exit.cause))).toBe(true)
    const defect = Cause.squash(exit.cause)
    expect(defect).toBeInstanceOf(Error)
    const message = defect instanceof Error ? defect.message : ""
    expect(message).toStartWith("This is a bug in Runbooks, not in the runbook: ")
    expect(message).toEndWith("a block was ready in an untrusted session.")
  })
})

describe("bugInRunbooksError", () => {
  it("is the error bugInRunbooks dies with, for code that can only throw it", async () => {
    const exit = await Effect.runPromiseExit(bugInRunbooks("a block was ready"))
    if (!Exit.isFailure(exit)) throw new Error("bugInRunbooks succeeded")
    expect(bugInRunbooksError("a block was ready").message).toBe(
      (Cause.squash(exit.cause) as Error).message,
    )
  })
})
