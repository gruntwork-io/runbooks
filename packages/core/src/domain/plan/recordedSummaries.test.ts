/**
 * The summaries the window's View Plan tests draw
 * (packages/app-renderer/src/plan), recorded in
 * testdata/test-fixtures/plan-view/summaries.json with the plan folder each
 * summarizes. The window imports only the protocol, so its tests can't run
 * the summarizer: they read its summary of each folder they draw from the
 * file, and this test holds the file to what the summarizer gives today.
 *
 * A plan written `{ "fixture": path }` is that file of
 * testdata/test-fixtures/terragrunt-plans, the real plans OpenTofu 1.12.6
 * (their `terraform_version`) wrote for today's Terragrunt plan demo.
 *
 * A window test that draws a folder with no summary here fails, naming it:
 * add `{ "files": ... }` to the file, and write every summary again with
 * `WRITE_PLAN_SUMMARIES=1 bun test packages/core/src/domain/plan/recordedSummaries.test.ts`.
 */
import { describe, expect, it } from "bun:test"
import { Predicate, Schema } from "effect"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { summarizePlanDir } from "./summary.ts"

const TEST_FIXTURES = join(import.meta.dirname, "../../../../../testdata/test-fixtures")
const RECORDED = join(TEST_FIXTURES, "plan-view/summaries.json")
const PLANS = join(TEST_FIXTURES, "terragrunt-plans")

const Recorded = Schema.Array(
  Schema.Struct({
    files: Schema.Array(
      Schema.Struct({
        relativePath: Schema.String,
        content: Schema.Union([
          Schema.Struct({ json: Schema.Unknown }),
          Schema.Struct({ error: Schema.String }),
        ]),
      }),
    ),
    summary: Schema.optionalKey(Schema.Unknown),
  }),
)

/** A plan the file names by its path under terragrunt-plans, read; any other JSON as it is. */
const resolved = (json: unknown): unknown =>
  Predicate.isObject(json) && Object.keys(json).length === 1 && typeof json["fixture"] === "string"
    ? JSON.parse(readFileSync(join(PLANS, json["fixture"]), "utf8"))
    : json

const summarized = (files: (typeof Recorded.Type)[number]["files"]) =>
  summarizePlanDir(
    files.map((file) => ({
      relativePath: file.relativePath,
      content: "json" in file.content ? { json: resolved(file.content.json) } : file.content,
    })),
  )

describe("the plan summaries the window's tests draw", () => {
  const recorded = Schema.decodeUnknownSync(Recorded)(JSON.parse(readFileSync(RECORDED, "utf8")))

  it("are the summarizer's, for each folder recorded", () => {
    const now = recorded.map(({ files }) => ({ files, summary: summarized(files) }))
    if (process.env["WRITE_PLAN_SUMMARIES"] === "1")
      writeFileSync(RECORDED, `${JSON.stringify(now, null, 2)}\n`)
    expect(recorded).toEqual(now)
  })

  it("record each folder once", () => {
    const keys = recorded.map(({ files }) => JSON.stringify(files))
    expect(keys.filter((key, i) => keys.indexOf(key) !== i)).toEqual([])
  })
})
