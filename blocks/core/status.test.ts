import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { BlockStatus, foldedFindings } from "./status.ts"

const status = Schema.decodeUnknownSync(BlockStatus)
const FOUND = { path: "/work/s1/infra" }

describe("what a task draws in its folded form's place", () => {
  it("gives the findings of a run that ended Done with a pass", () => {
    expect(foldedFindings(status({ _tag: "Done", outcome: "success" }), FOUND)).toBe(FOUND)
  })

  it("gives none for a run that found none, however it ended", () => {
    expect(foldedFindings(status({ _tag: "Done", outcome: "success" }), undefined)).toBeUndefined()
  })

  it("gives what a run going has, which is what the form was folded for when the run started from there", () => {
    expect(foldedFindings(status({ _tag: "Running" }), FOUND)).toBe(FOUND)
    expect(foldedFindings(status({ _tag: "Running" }), undefined)).toBeUndefined()
  })

  it("gives none for a run that ended without a pass, though it found something: a warning, a failure, a block not run, or no status at all", () => {
    for (const shown of [
      status({ _tag: "Done", outcome: "warning" }),
      status({ _tag: "Failed", error: { _tag: "TaskFailed", message: "no" } }),
      status({ _tag: "Idle" }),
      status({ _tag: "NeedsInput", fields: ["Git URL"] }),
      undefined,
    ])
      expect(foldedFindings(shown, FOUND)).toBeUndefined()
  })
})
