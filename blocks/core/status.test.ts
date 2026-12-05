import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { BlockStatus, findingsOfPass } from "./status.ts"

const status = Schema.decodeUnknownSync(BlockStatus)
const FOUND = { path: "/work/s1/infra" }

describe("what a run found, when it passed", () => {
  it("gives the findings of a run that ended Done with a pass", () => {
    expect(findingsOfPass(status({ _tag: "Done", outcome: "success" }), FOUND)).toBe(FOUND)
  })

  it("gives none for a run that found none, however it ended", () => {
    expect(findingsOfPass(status({ _tag: "Done", outcome: "success" }), undefined)).toBeUndefined()
  })

  it("gives none for a run that did not end with a pass, though it found something: a warning, a failure, a run going, a block not run, or no status at all", () => {
    for (const shown of [
      status({ _tag: "Done", outcome: "warning" }),
      status({ _tag: "Failed", error: { _tag: "TaskFailed", message: "no" } }),
      status({ _tag: "Running" }),
      status({ _tag: "Idle" }),
      status({ _tag: "NeedsInput", fields: ["Git URL"] }),
      undefined,
    ])
      expect(findingsOfPass(shown, FOUND)).toBeUndefined()
  })
})
