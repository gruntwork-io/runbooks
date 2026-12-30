import { describe, expect, it } from "bun:test"
import { BlockStatus } from "@runbooks/core/protocol"
import { Schema } from "effect"
import { type Look, lookOf, stepLookOf } from "./look.ts"

const decoded = Schema.decodeUnknownSync(BlockStatus)

const failed = (error: object) => ({ _tag: "Failed", error })

const looks: ReadonlyArray<readonly [object, Look]> = [
  [{ _tag: "Idle" }, "notRun"],
  [{ _tag: "Blocked", by: [{ _tag: "Untrusted" }] }, "notRun"],
  [{ _tag: "NeedsInput", fields: ["region"] }, "notRun"],
  [{ _tag: "Running" }, "running"],
  [{ _tag: "Done", outcome: "success" }, "done"],
  [{ _tag: "Done", outcome: "warning" }, "warning"],
  [{ _tag: "Done", outcome: "warning", exitCode: 2 }, "warning"],
  [{ _tag: "Done", outcome: "warning", optional: true }, "done"],
  [failed({ _tag: "TaskFailed", message: "x" }), "failed"],
  [failed({ _tag: "TaskTimedOut", afterMillis: 1000 }), "failed"],
  [failed({ _tag: "CredentialError", kind: "expired", message: "x" }), "failed"],
  [failed({ _tag: "TaskCancelled" }), "stopped"],
  [{ _tag: "Misconfigured" }, "failed"],
]

describe("how a status looks", () => {
  it.each(looks)("gives %j the look %s", (status, look) => {
    expect(lookOf(decoded(status))).toBe(look)
  })

  it("gives a step with no status the look of one that hasn't run", () => {
    expect(lookOf(undefined)).toBe("notRun")
  })
})

describe("how a step looks while changes of its files wait", () => {
  it.each([
    { _tag: "Done", outcome: "success" },
    { _tag: "Done", outcome: "warning", optional: true },
  ])("gives %j the look changesWait", (status) => {
    expect(stepLookOf(decoded(status), true)).toBe("changesWait")
  })

  it.each(looks.filter(([, look]) => look !== "done"))("leaves %j the look %s", (status, look) => {
    expect(stepLookOf(decoded(status), true)).toBe(look)
  })

  it.each(looks)("gives %j the look %s when nothing waits", (status, look) => {
    expect(stepLookOf(decoded(status), false)).toBe(look)
  })
})
