import { describe, expect, it } from "bun:test"
import { recordedSummaries } from "./recordedPlans.ts"

describe("recordedSummaries", () => {
  it("says which folder has no summary recorded, however large the folder is", () => {
    const folder = [
      { relativePath: "big/tfplan.json", content: { json: { padding: "x".repeat(60_000) } } },
    ]
    let message = ""
    try {
      recordedSummaries([])(folder)
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toStartWith(
      'No summary is recorded for the plan folder [{"relativePath":"big/tfplan.json"',
    )
    expect(message).toContain("summaries.json")
    // The folder's start, and … where it is cut: a whole one is 60 KB.
    expect(message.length).toBeLessThan(1_000)
    expect(message).toContain("…")
  })

  it("gives the summary recorded for a folder", () => {
    const files = [{ relativePath: "app.json", content: { json: { a: 1 } } }]
    const summary = {
      units: [],
      totals: { add: 0, change: 0, destroy: 0, replace: 0, import: 0, forget: 0, move: 0 },
    }
    expect(recordedSummaries([{ files, summary }])(files)).toEqual(summary)
  })
})
