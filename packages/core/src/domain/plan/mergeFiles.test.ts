/**
 * mergingFileSummaries: a folder's units joined a file at a time, the
 * detail cut to a size as they come, to what `fitPlan` would have cut.
 */
import { describe, expect, it } from "bun:test"
import {
  fitPlan,
  HELD_PLAN_CHARS,
  mergeFileSummaries,
  mergingFileSummaries,
  summarizeFile,
  type FileSummary,
  type PlanSummary,
} from "./summary.ts"

/** A plan that creates `resources` resources of `attributes` attributes each, and two outputs. */
const planOf = (resources: number, attributes: number) => ({
  format_version: "1.2",
  resource_changes: Array.from({ length: resources }, (_, i) => ({
    address: `terraform_data.r${i}`,
    change: {
      actions: ["create"],
      before: null,
      after: Object.fromEntries(
        Array.from({ length: attributes }, (_unused, j) => [`a${j}`, "v".repeat(40)]),
      ),
    },
  })),
  output_changes: { first: { actions: ["create"] }, second: { actions: ["update"] } },
})

/** What a file `name`/tfplan.json of `resources` resources of `attributes` attributes gives. */
const unitFile = (name: string, resources: number, attributes: number): FileSummary =>
  summarizeFile({
    relativePath: `${name}/tfplan.json`,
    content: { json: planOf(resources, attributes) },
  })

const reportFile = (...names: ReadonlyArray<readonly [string, "succeeded" | "failed"]>) =>
  summarizeFile({
    relativePath: "report.json",
    content: { json: names.map(([Name, Result]) => ({ Name, Result })) },
  })

/** The files of ten units, named a to j, of growing size: j has 20 resources of 10 attributes. */
const TEN = "abcdefghij".split("").map((name, i) => unitFile(name, 2 * (i + 1), 10))

const bounded = (parts: ReadonlyArray<FileSummary>, heldChars: number) => {
  const merge = mergingFileSummaries(heldChars)
  for (const part of parts) merge.add(part)
  return merge.finish()
}

/** The length of the JSON of the units of `summary`: what a merge holds is no more than its size. */
const heldBy = (summary: PlanSummary | null): number =>
  (summary?.units ?? []).reduce((sum, unit) => sum + JSON.stringify(unit).length, 0)

describe("mergingFileSummaries", () => {
  it("holds at most the size it is given, cutting from the last unit back, and counts the units it leaves out", () => {
    const whole = mergeFileSummaries(TEN)
    expect(heldBy(whole)).toBeGreaterThan(30_000)
    // 1,200 characters is room for six units with no resources listed.
    const held = bounded(TEN, 1_200)
    expect(heldBy(held)).toBeLessThanOrEqual(1_200)
    expect(held?.units.map((u) => [u.name, u.resources.length])).toEqual(
      "abcdef".split("").map((name) => [name, 0]),
    )
    expect(held?.omittedUnits).toBe(4)
    // Every unit is in the totals, those left out too.
    expect(held?.totals).toEqual(whole?.totals)
    expect(held?.totals.add).toBe(2 * (1 + 2 + 3 + 4 + 5 + 6 + 7 + 8 + 9 + 10))
  })

  it("leaves a summary within the size as it is, and none of it counted as left out", () => {
    const held = bounded(TEN, 1_000_000)
    expect(held).toEqual(mergeFileSummaries(TEN))
    expect(held).not.toHaveProperty("omittedUnits")
  })

  it("is cut to the same summary as the whole is, by fitPlan, to any size within what it holds, whatever order the files come in", () => {
    const orders = [
      TEN,
      [...TEN].reverse(),
      [TEN[7], TEN[2], TEN[9], TEN[0], TEN[5], TEN[3], TEN[8], TEN[1], TEN[6], TEN[4]],
    ].map((order) => order.filter((part): part is FileSummary => part !== undefined))
    const whole = mergeFileSummaries(TEN)
    if (whole === null) throw new Error("no summary")
    for (const held of [1_200, 3_000, 6_000, 20_000]) {
      for (const order of orders) {
        const merged = bounded(order, held)
        if (merged === null) throw new Error("no summary")
        for (const size of [800, 1_200, 3_000, 6_000, 20_000]) {
          if (size > held) continue
          expect([held, size, fitPlan(merged, size)]).toEqual([held, size, fitPlan(whole, size)])
        }
      }
    }
  })

  it("lets a unit a later file names again take the place of the first, one left out or not", () => {
    const big = unitFile("z", 20, 10)
    const small = unitFile("z", 1, 1)
    // z is last by name, so the first is the first left out: at 1,200 characters it is, as big, and small stays.
    const merge = mergingFileSummaries(1_200)
    for (const part of [...TEN, big, small]) merge.add(part)
    const summary = merge.finish()
    expect(summary?.totals.add).toBe(2 * 55 + 1)
    expect(summary?.units.map((u) => u.name)).toEqual("abcdef".split(""))
    expect(summary?.omittedUnits).toBe(5)
    // As many units, whichever of the two z files comes first: the later one counts.
    const reversed = mergingFileSummaries(1_200)
    for (const part of [small, ...TEN, big]) reversed.add(part)
    expect(reversed.finish()?.totals.add).toBe(2 * 55 + 20)
  })

  it("holds a unit a later file names again in place of the first, and counts its size once", () => {
    const unread = (name: string) =>
      summarizeFile({
        relativePath: `${name}.json`,
        content: { error: "The file couldn't be read." },
      })
    // Each unit of an error is some 180 characters, so these 3 are 390 at 400 characters.
    const merge = mergingFileSummaries(400)
    for (const part of [unread("d"), unread("d"), unitFile("a", 0, 0)]) merge.add(part)
    const summary = merge.finish()
    expect(summary?.units.map((u) => u.name)).toEqual(["a", "d"])
    expect(summary).not.toHaveProperty("omittedUnits")
  })

  it("brings back a unit it left out when a later file names it again, if the later one fits", () => {
    // At 480 characters, a and c hold with their detail cut, and d, of three resources, does not with its cut.
    const first = [unitFile("a", 0, 0), unitFile("c", 0, 0), unitFile("d", 3, 10)]
    const merge = mergingFileSummaries(480)
    for (const part of first) merge.add(part)
    const left = merge.finish()
    expect(left?.units.map((u) => u.name)).toEqual(["a", "c"])
    expect(left?.omittedUnits).toBe(1)
    // A d with no resource or output is smaller than that, and fits.
    const empty = summarizeFile({
      relativePath: "d/tfplan.json",
      content: { json: { format_version: "1.2", resource_changes: [] } },
    })
    const again = mergingFileSummaries(480)
    for (const part of [...first, empty]) again.add(part)
    const summary = again.finish()
    expect(summary?.units.map((u) => u.name)).toEqual(["a", "c", "d"])
    expect(summary).not.toHaveProperty("omittedUnits")
    // The unit that took its place is the one in the totals.
    expect(summary?.totals.add).toBe(0)
  })

  it("lists units whose names sort alike in the order their files came", () => {
    // One é as a letter and one as an e and an accent: two names, one place in a sort.
    const names = ["\u00e9", "e\u0301", "d"]
    for (const order of [names, [...names].reverse()]) {
      const merged = bounded(
        order.map((name) => unitFile(name, 0, 0)),
        1_000_000,
      )
      const alike = merged?.units.map((u) => u.name).filter((name) => name !== "d")
      expect(alike).toEqual(order.filter((name) => name !== "d"))
      expect(merged?.units[0]?.name).toBe("d")
    }
  })

  it("gives a report's result to the unit it names if it is held, and none to one left out", () => {
    const merge = mergingFileSummaries(1_200)
    for (const part of TEN) merge.add(part)
    merge.add(reportFile(["a", "failed"], ["j", "succeeded"], ["nowhere", "failed"]))
    const summary = merge.finish()
    const named = (name: string) => summary?.units.find((u) => u.name === name)
    expect(named("a")).toMatchObject({ planned: true, result: "failed" })
    // j is the last by name, so it was left out; the report adds none back.
    expect(named("j")).toBeUndefined()
    expect(summary?.omittedUnits).toBe(4)
    // A unit with no plan is its own, and adds nothing to the totals.
    expect(named("nowhere")).toMatchObject({ planned: false, result: "failed" })
    expect(summary?.totals.add).toBe(2 * 55)
  })

  it("is none when no file gave a plan or a report", () => {
    expect(bounded([{ _tag: "Neither" }], 1_000)).toBeNull()
    expect(bounded([], 1_000)).toBeNull()
  })

  it("holds four MiB while a folder is read, four times what a run keeps", () => {
    expect(HELD_PLAN_CHARS).toBe(4_194_304)
  })
})
