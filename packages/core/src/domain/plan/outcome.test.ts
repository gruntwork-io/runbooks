import { describe, expect, it } from "bun:test"
import {
  fitPlan,
  fitSavedPlan,
  mergingFileSummaries,
  summarizeFile,
  summarizePlanDir,
  type PlanDirFile,
  type PlanSummary,
  type UnitOutcome,
} from "./summary.ts"

const UNIT = "live/app"

const planFile = (name: string, extra: object = {}): PlanDirFile => ({
  relativePath: `${name}/tfplan.json`,
  content: { json: { format_version: "1.2", resource_changes: [], ...extra } },
})

const CREATES = {
  resource_changes: [{ address: "terraform_data.a", change: { actions: ["create"] } }],
}

const outputs = (count: number) => ({
  output_changes: Object.fromEntries(
    Array.from({ length: count }, (_, i) => [`output_${i}`, { actions: ["create"] }]),
  ),
})

const entry = (Result: string, extra: object = {}, Name = UNIT) => ({ Name, Result, ...extra })

const reportOf = (...entries: ReadonlyArray<object>): PlanDirFile => ({
  relativePath: "report.json",
  content: { json: entries },
})

const unreadable: PlanDirFile = {
  relativePath: `${UNIT}/tfplan.json`,
  content: { error: "The file couldn't be read." },
}

const notJson: PlanDirFile = {
  relativePath: `${UNIT}/tfplan.json`,
  content: {
    items: () => {
      throw new SyntaxError("Unexpected token")
    },
  },
}

const CASES: ReadonlyArray<readonly [string, UnitOutcome, ReadonlyArray<PlanDirFile>]> = [
  ["a plan", "planned", [planFile(UNIT, CREATES)]],
  ["a plan and its result", "planned", [planFile(UNIT, CREATES), reportOf(entry("succeeded"))]],
  ["a plan of outputs only", "planned", [planFile(UNIT, outputs(1))]],
  [
    "a retried plan",
    "plannedOnRetry",
    [planFile(UNIT, CREATES), reportOf(entry("succeeded", { Reason: "retry succeeded" }))],
  ],
  ["an empty plan", "noChanges", [planFile(UNIT), reportOf(entry("succeeded"))]],
  [
    "a retried plan of no changes",
    "noChanges",
    [planFile(UNIT), reportOf(entry("succeeded", { Reason: "retry succeeded" }))],
  ],
  ["a failed run", "failed", [planFile(UNIT, CREATES), reportOf(entry("failed"))]],
  ["a failed run with no plan", "failed", [reportOf(entry("failed"))]],
  [
    "an ignored error",
    "errorIgnored",
    [planFile(UNIT, CREATES), reportOf(entry("succeeded", { Reason: "error ignored" }))],
  ],
  [
    "an ignored error with no plan",
    "errorIgnored",
    [reportOf(entry("succeeded", { Reason: "error ignored" }))],
  ],
  [
    "a plan that errored",
    "erroredPartway",
    [planFile(UNIT, { errored: true }), reportOf(entry("succeeded"))],
  ],
  ["an early exit", "stoppedEarly", [reportOf(entry("early exit"))]],
  ["an excluded unit", "excluded", [reportOf(entry("excluded"))]],
  ["a file that can't be read", "unreadable", [unreadable, reportOf(entry("succeeded"))]],
  ["a file that isn't JSON", "unreadable", [notJson, reportOf(entry("succeeded"))]],
  ["a report alone", "noPlan", [reportOf(entry("succeeded"))]],
]

const outcomesOf = (summary: PlanSummary | null) =>
  Object.fromEntries((summary?.units ?? []).map((unit) => [unit.name, unit.outcome]))

describe("a unit's outcome", () => {
  it.each(CASES)("of %s is %s, whichever file comes first", (_, outcome, files) => {
    for (const order of [files, [...files].reverse()]) {
      expect(outcomesOf(summarizePlanDir(order))).toEqual({ [UNIT]: outcome })
    }
  })

  it.each([
    ["planned", {}],
    ["plannedOnRetry", { Reason: "retry succeeded" }],
  ] as const)("is %s where its outputs were cut before its report came", (outcome, extra) => {
    const merge = mergingFileSummaries(600)
    merge.add(summarizeFile(planFile(UNIT, outputs(20))))
    expect(merge.finish()?.units).toMatchObject([{ outputs: [], omittedOutputs: 20 }])
    merge.add(summarizeFile(reportOf(entry("succeeded", extra))))
    expect(outcomesOf(merge.finish())).toEqual({ [UNIT]: outcome })
  })

  const many = summarizePlanDir([
    ...CASES.flatMap(([, , files], at) =>
      files.map((file): PlanDirFile => {
        if (file.relativePath !== "report.json") {
          return { ...file, relativePath: `u${at}/tfplan.json` }
        }
        if (!("json" in file.content) || !Array.isArray(file.content.json)) return file
        return {
          relativePath: `u${at}.report.json`,
          content: { json: file.content.json.map((item: object) => ({ ...item, Name: `u${at}` })) },
        }
      }),
    ),
    planFile("zz", outputs(30)),
  ])!

  it("is the same in a plan cut to any size", () => {
    const whole = outcomesOf(many)
    let cutOutputs = false
    for (let max = JSON.stringify(many).length; max >= 0; max--) {
      const fit = fitPlan(many, max)
      for (const unit of fit.units) {
        if (unit.name === "(all units)") continue
        expect([max, unit.name, unit.outcome]).toEqual([max, unit.name, whole[unit.name]!])
        cutOutputs ||= (unit.omittedOutputs ?? 0) > 0
      }
    }
    expect(cutOutputs).toBe(true)
  })

  it("is left out of a saved plan, and takes none of its room", () => {
    const without: unknown = JSON.parse(
      JSON.stringify(many, (key, value: unknown) => (key === "outcome" ? undefined : value)),
    )
    const room = JSON.stringify(without).length
    expect(fitSavedPlan(many, room)).toStrictEqual(without as PlanSummary)
    expect(JSON.stringify(fitSavedPlan(many, room - 1))).not.toBe(JSON.stringify(without))
    expect(JSON.stringify(fitSavedPlan(many, 2_000))).not.toContain("outcome")
  })
})
