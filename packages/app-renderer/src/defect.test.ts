import { describe, expect, it } from "bun:test"
import { Cause, Effect, Exit, Fiber } from "effect"
import { RpcClientError } from "effect/rpc"
import { catchUnlessInterrupted, failureLines } from "./defect.ts"

const unanswered = new RpcClientError.RpcClientError({
  reason: new RpcClientError.RpcClientDefect({ message: "it timed out.", cause: undefined }),
})

describe("the lines for a failed ask", () => {
  it("end each failure with what came of it", () => {
    const lines = failureLines(", so nothing was reloaded")
    expect([
      lines.closed,
      lines.noBlock("greet"),
      lines.refused("ReloadFiles"),
      lines.unanswered(unanswered),
      lines.failed(Cause.die(new Error("the files could not be parsed"))),
    ]).toEqual([
      "This session is closed, so nothing was reloaded. Open it again with Switch Session.",
      "The engine has no block greet in this runbook's session, so nothing was reloaded.",
      "Runbooks can't do that from this window, so nothing was reloaded. This is a fault in Runbooks: please report it. Details: ReloadFiles",
      "Runbooks stopped responding, so nothing was reloaded. Quit and open it again. Details: it timed out.",
      "Something in Runbooks failed, so nothing was reloaded. Quit and open it again; if it happens again, report an issue. Details: the files could not be parsed",
    ])
  })

  it("say only the failure when nothing is said of what came of it", () => {
    const lines = failureLines("")
    expect([lines.closed, lines.refused("MarkDone"), lines.failed(Cause.die("no"))]).toEqual([
      "This session is closed. Open it again with Switch Session.",
      "Runbooks can't do that from this window. This is a fault in Runbooks: please report it. Details: MarkDone",
      "Something in Runbooks failed. Quit and open it again; if it happens again, report an issue. Details: no",
    ])
  })
})

describe("catching all but an interrupt", () => {
  const said = catchUnlessInterrupted((cause) => Effect.succeed(Cause.pretty(cause).split("\n")[0]))

  it("gives a failure and a defect to the handler", async () => {
    expect(await Effect.runPromise(said(Effect.fail("refused")))).toContain("refused")
    expect(await Effect.runPromise(said(Effect.die(new Error("threw"))))).toContain("threw")
  })

  it("gives a failure that came with an interrupt to the handler", async () => {
    const both = Cause.combine(Cause.fail("refused"), Cause.interrupt())
    expect(await Effect.runPromise(said(Effect.failCause(both)))).toContain("refused")
  })

  it("keeps an interrupt one, so unmounting still stops the ask", async () => {
    const fiber = Effect.runFork(said(Effect.never))
    await Effect.runPromise(Fiber.interrupt(fiber))
    expect(Exit.hasInterrupts(await Effect.runPromise(Fiber.await(fiber)))).toBe(true)
    expect(Exit.hasInterrupts(await Effect.runPromiseExit(said(Effect.interrupt)))).toBe(true)
  })
})
