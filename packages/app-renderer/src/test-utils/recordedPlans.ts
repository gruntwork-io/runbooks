/**
 * The summarizer's summary of a plan folder, for the window's View Plan
 * tests, which can't run the summarizer: the window imports only the
 * core's protocol. packages/core/src/domain/plan/recordedSummaries.test.ts
 * records each folder's summary in testdata/test-fixtures/plan-view/summaries.json
 * and holds the file to what the summarizer gives. A test reads that file
 * and gives it here, which keeps this module free of I/O, as the window's
 * code is.
 */
import { Schema } from "effect"
import { PlanSummary } from "@runbooks/core/protocol"

const Recorded = Schema.Array(
  Schema.Struct({
    files: Schema.Unknown,
    summary: Schema.optionalKey(Schema.NullOr(PlanSummary)),
  }),
)

export interface PlanDirFile {
  readonly relativePath: string
  readonly content: { readonly json: unknown } | { readonly error: string }
}

export const fixturePlan = (path: string): unknown => ({ fixture: path })

const NAMED_CHARS = 400

/** Throws, naming the folder, when the recording lacks it, so the test that draws it says what to record. */
export function recordedSummaries(
  recording: unknown,
): (files: ReadonlyArray<PlanDirFile>) => PlanSummary | null {
  const recorded = Schema.decodeUnknownSync(Recorded)(recording)
  return (files) => {
    const key = JSON.stringify(files)
    const entry = recorded.find((r) => JSON.stringify(r.files) === key)
    if (entry?.summary === undefined)
      throw new Error(
        `No summary is recorded for the plan folder ${key.length > NAMED_CHARS ? `${key.slice(0, NAMED_CHARS)}…` : key}. Add {"files": ...} to testdata/test-fixtures/plan-view/summaries.json, then run WRITE_PLAN_SUMMARIES=1 bun test packages/core/src/domain/plan/recordedSummaries.test.ts.`,
      )
    return entry.summary
  }
}
