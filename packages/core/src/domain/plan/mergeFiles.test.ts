import { describe, expect, it } from "bun:test"
import { Arbitrary } from "effect"
import { LIMITS } from "../../engine/protocol.ts"
import { between, holds, oneOf } from "../../test-utils/holds.ts"
import { HELD_PLAN_CHARS } from "./planDir.ts"
import {
  fitPlan,
  mergeFileSummaries,
  mergingFileSummaries,
  summarizeFile,
  type FileSummary,
  type PlanSummary,
  type PlanUnit,
  type ReportEntry,
} from "./summary.ts"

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

const NONE = { add: 0, change: 0, destroy: 0, replace: 0, import: 0, forget: 0, move: 0 }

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

const TEN = "abcdefghij".split("").map((name, i) => unitFile(name, 2 * (i + 1), 10))

const bounded = (parts: ReadonlyArray<FileSummary>, heldChars: number) => {
  const merge = mergingFileSummaries(heldChars)
  for (const part of parts) merge.add(part)
  return merge.finish()
}

const heldBy = (summary: PlanSummary | null): number =>
  (summary?.units ?? []).reduce((sum, unit) => sum + JSON.stringify(unit).length, 0)

const narrowestOf = (parts: ReadonlyArray<FileSummary>): number => {
  for (let held = 1; held <= 10_000; held++)
    if ((bounded(parts, held)?.units.length ?? 0) > 0) return held
  throw new Error("no size holds a unit of the parts")
}

const narrowest = (part: FileSummary): number => narrowestOf([part])

const roomFor = (...parts: ReadonlyArray<FileSummary>): number =>
  parts.reduce((sum, part) => sum + narrowest(part), 0)

const FIRST_SIX = roomFor(...TEN.slice(0, 6))

const unread = (name: string) =>
  summarizeFile({
    relativePath: `${name}.json`,
    content: { error: "The file couldn't be read." },
  })

describe("mergingFileSummaries", () => {
  it("holds at most the size it is given, cutting from the last unit back, and counts the units it leaves out", () => {
    const whole = mergeFileSummaries(TEN)
    expect(heldBy(whole)).toBeGreaterThan(30_000)
    const held = bounded(TEN, FIRST_SIX)
    expect(heldBy(held)).toBe(FIRST_SIX)
    expect(held?.units.map((u) => [u.name, u.resources.length])).toEqual(
      "abcdef".split("").map((name) => [name, 0]),
    )
    expect(held?.omittedUnits).toBe(4)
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
    const merge = mergingFileSummaries(FIRST_SIX)
    for (const part of [...TEN, big, small]) merge.add(part)
    const summary = merge.finish()
    expect(summary?.totals.add).toBe(2 * 55 + 1)
    expect(summary?.units.map((u) => u.name)).toEqual("abcdef".split(""))
    expect(summary?.omittedUnits).toBe(5)
    const reversed = mergingFileSummaries(FIRST_SIX)
    for (const part of [small, ...TEN, big]) reversed.add(part)
    expect(reversed.finish()?.totals.add).toBe(2 * 55 + 20)
  })

  it("holds a unit a later file names again in place of the first, and counts its size once", () => {
    const merge = mergingFileSummaries(roomFor(unread("d"), unitFile("a", 0, 0)))
    for (const part of [unread("d"), unread("d"), unitFile("a", 0, 0)]) merge.add(part)
    const summary = merge.finish()
    expect(summary?.units.map((u) => u.name)).toEqual(["a", "d"])
    expect(summary).not.toHaveProperty("omittedUnits")
  })

  it("brings back a unit it left out when a later file names it again, if the later one fits", () => {
    const first = [unitFile("a", 0, 0), unitFile("c", 0, 0), unitFile("d", 3, 10)]
    const empty = summarizeFile({
      relativePath: "d/tfplan.json",
      content: { json: { format_version: "1.2", resource_changes: [] } },
    })
    const room = roomFor(first[0]!, first[1]!, empty)
    expect(narrowest(first[2]!)).toBeGreaterThan(narrowest(empty))
    const merge = mergingFileSummaries(room)
    for (const part of first) merge.add(part)
    const left = merge.finish()
    expect(left?.units.map((u) => u.name)).toEqual(["a", "c"])
    expect(left?.omittedUnits).toBe(1)
    const again = mergingFileSummaries(room)
    for (const part of [...first, empty]) again.add(part)
    const summary = again.finish()
    expect(summary?.units.map((u) => u.name)).toEqual(["a", "c", "d"])
    expect(summary).not.toHaveProperty("omittedUnits")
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

  it("gives a report's result to the unit it names if it is held, and none to a unit a plan names that is left out", () => {
    const report = reportFile(["a", "failed"], ["j", "succeeded"])
    const resultChars = narrowestOf([TEN[0]!, reportFile(["a", "failed"])]) - narrowest(TEN[0]!)
    const merge = mergingFileSummaries(FIRST_SIX + resultChars)
    for (const part of TEN) merge.add(part)
    merge.add(report)
    const summary = merge.finish()
    const named = (name: string) => summary?.units.find((u) => u.name === name)
    expect(named("a")).toMatchObject({ planned: true, result: "failed" })
    expect(named("j")).toBeUndefined()
    expect(summary?.omittedUnits).toBe(4)
    expect(summary?.totals.add).toBe(2 * 55)
  })

  it("holds a unit only a report names in its place by name, a unit of no changes, and leaves out the last one held to make room", () => {
    const merge = mergingFileSummaries(FIRST_SIX)
    for (const part of TEN) merge.add(part)
    merge.add(reportFile(["0nowhere", "failed"]))
    const summary = merge.finish()
    expect(summary?.units.map((u) => u.name)).toEqual(["0nowhere", "a", "b", "c", "d", "e"])
    expect(summary?.units[0]).toMatchObject({ planned: false, result: "failed" })
    expect(summary?.units[0]?.counts).toEqual({ ...NONE, add: 0 })
    expect(summary?.omittedUnits).toBe(5)
    expect(summary?.totals.add).toBe(2 * 55)
  })

  it("counts a unit only a report names that sorts after what is held as left out, and holds nothing of it", () => {
    const merge = mergingFileSummaries(FIRST_SIX)
    for (const part of TEN) merge.add(part)
    merge.add(reportFile(["zz", "failed"], ["zzz", "failed"], ["zz", "failed"]))
    const summary = merge.finish()
    expect(summary?.units.map((u) => u.name)).toEqual("abcdef".split(""))
    expect(summary?.omittedUnits).toBe(4 + 3)
  })

  it("counts a unit only a report names each time it is left out: held from one report, cut by a plan, and named by a second", () => {
    const merge = mergingFileSummaries(roomFor(unitFile("a", 0, 0), unitFile("b", 0, 0)))
    merge.add(reportFile(["m", "failed"]))
    expect(merge.finish()?.units.map((u) => u.name)).toEqual(["m"])
    merge.add(unitFile("a", 0, 0))
    merge.add(unitFile("b", 0, 0))
    const cut = merge.finish()
    expect(cut?.units.map((u) => u.name)).toEqual(["a", "b"])
    expect(cut?.omittedUnits).toBe(1)
    merge.add(reportFile(["m", "failed"]))
    expect(merge.finish()?.omittedUnits).toBe(2)
  })

  it("gives a unit a plan names later the result a report gave it first, held or not", () => {
    for (const held of [1_000_000, FIRST_SIX]) {
      const merge = mergingFileSummaries(held)
      merge.add(reportFile(["b", "failed"]))
      for (const part of TEN) merge.add(part)
      const summary = merge.finish()
      expect(summary?.units.find((u) => u.name === "b")).toMatchObject({
        planned: true,
        result: "failed",
      })
    }
  })

  describe("at exactly the size held", () => {
    const size = (summary: PlanSummary | null, name: string): number => {
      const unit = summary?.units.find((u) => u.name === name)
      if (unit === undefined) throw new Error(`no unit ${name}`)
      return JSON.stringify(unit).length
    }
    const a = unitFile("a", 3, 10)
    const b = unitFile("b", 3, 10)
    const alone = (part: FileSummary, name: string, held: number) =>
      size(bounded([part], held), name)
    const whole = alone(a, "a", 1_000_000)
    const noAttributes = alone(b, "b", whole - 1)
    const names = alone(a, "a", 300)

    it("holds a unit as it is", () => {
      expect(bounded([a], whole)?.units[0]?.resources[0]?.attributes).toHaveLength(10)
      expect(bounded([a], whole - 1)?.units[0]?.resources[0]?.attributes).toHaveLength(0)
    })

    it("stops cutting the detail of the units held at that size", () => {
      const held = bounded([a, b], whole + noAttributes)
      expect(held?.units.map((u) => u.resources[0]?.attributes.length)).toEqual([10, 0])
      const less = bounded([a, b], whole + noAttributes - 1)
      expect(less?.units.map((u) => u.resources[0]?.attributes.length)).toEqual([0, 0])
    })

    it("leaves out no unit that the units held come to at that size, and one past it", () => {
      expect(names * 2).toBeLessThan(whole)
      const held = bounded([a, b], names * 2)
      expect(held?.units.map((u) => u.name)).toEqual(["a", "b"])
      expect(held).not.toHaveProperty("omittedUnits")
      const less = bounded([a, b], names * 2 - 1)
      expect(less?.units.map((u) => u.name)).toEqual(["a"])
      expect(less?.omittedUnits).toBe(1)
    })
  })

  it("is none when no file gave a plan or a report", () => {
    expect(bounded([{ _tag: "Neither" }], 1_000)).toBeNull()
    expect(bounded([], 1_000)).toBeNull()
  })

  it("holds four times what a run keeps while a folder is read", () => {
    expect(HELD_PLAN_CHARS).toBe(4 * LIMITS.maxPlanChars)
  })
})

const wholeOf = (parts: ReadonlyArray<FileSummary>): PlanSummary | null => {
  const units = new Map<string, PlanUnit>()
  const reports: ReportEntry[] = []
  for (const part of parts) {
    if (part._tag === "Unit") units.set(part.unit.name, part.unit)
    else if (part._tag === "Report") for (const entry of part.entries) reports.push(entry)
  }
  for (const entry of reports) {
    const unit = units.get(entry.name)
    const fromReport = {
      result: entry.result,
      outcome: "failed" as const,
      ...(entry.reason ? { reason: entry.reason } : {}),
      ...(entry.cause ? { cause: entry.cause } : {}),
    }
    units.set(
      entry.name,
      unit
        ? { ...unit, ...fromReport }
        : {
            name: entry.name,
            planned: false,
            counts: NONE,
            resources: [],
            outputs: [],
            ...fromReport,
          },
    )
  }
  if (units.size === 0) return null
  const sorted = [...units.values()].sort((a, b) => a.name.localeCompare(b.name))
  const totals = { ...NONE }
  for (const unit of sorted) totals.add += unit.counts.add
  return { units: sorted, totals }
}

describe("mergingFileSummaries against the whole", () => {
  const aLetter = oneOf("abcdefghijklmnopqrstuvwxyz".split(""))
  const aTurn = between(0, 1_000)
  const inputs = Arbitrary.all({
    units: Arbitrary.array(
      Arbitrary.all({
        letter: aLetter,
        resources: between(1, 8),
        attributes: between(1, 6),
        turn: aTurn,
      }),
      { minLength: 1, maxLength: 11 },
    ),
    firstAgain: oneOf([[], [], [{ resources: 1, turn: 0 }], [{ resources: 3, turn: 1_000 }]]),
    reported: Arbitrary.array(
      Arbitrary.all({ letter: aLetter, reason: oneOf([{}, { reason: "why" }]) }),
      {
        maxLength: 6,
      },
    ),
    reportTurn: aTurn,
  })

  it("is cut by fitPlan to what the whole is, from files in any order, with reports and a unit named twice, where it holds four times that size", () =>
    holds(
      inputs,
      { runs: 300, size: 20, least: { "leaves units out": 80, "names a unit twice": 40 } },
      ({ units, firstAgain, reported, reportTurn }) => {
        const named = units.map((unit, at) => ({ ...unit, name: `n${unit.letter}${at}` }))
        const parts = [
          ...named.map((unit) => ({
            turn: unit.turn,
            part: unitFile(unit.name, unit.resources, unit.attributes),
          })),
          ...firstAgain.map(({ resources, turn }) => ({
            turn,
            part: unitFile(named[0]!.name, resources, 1),
          })),
          {
            turn: reportTurn,
            part: {
              _tag: "Report" as const,
              entries: reported.map(({ letter, reason }, at) => ({
                name: named[2 * at]?.name ?? `report${at}${letter}`,
                result: "failed" as const,
                ...reason,
              })),
            },
          },
        ]
        const order = parts.sort((a, b) => a.turn - b.turn).map(({ part }) => part)
        const whole = wholeOf(order)!
        const planned = new Set<string>()
        const reportedFirst = order.flatMap((part) => {
          if (part._tag === "Unit") planned.add(part.unit.name)
          if (part._tag !== "Report") return []
          return Array.from(part.entries).filter(
            ({ name }) => !planned.has(name) && named.some((unit) => unit.name === name),
          )
        }).length
        const left = [200, 600, 1_500, 3_000, 8_000].map((fit) => {
          const held = bounded(order, 4 * fit)!
          const { omittedUnits = 0, ...cut } = fitPlan(held, fit)
          const { omittedUnits: least = 0, ...expected } = fitPlan(whole, fit)
          expect({ fit, cut }).toEqual({ fit, cut: expected })
          // `omittedUnits` may count once more each unit that a report names before its plan.
          const cutBefore = held.omittedUnits !== undefined
          expect(omittedUnits).toBeGreaterThanOrEqual(least)
          expect(omittedUnits).toBeLessThanOrEqual(least + (cutBefore ? reportedFirst : 0))
          return cutBefore
        })
        if (left.includes(true)) return "leaves units out"
        return firstAgain.length > 0 ? "names a unit twice" : undefined
      },
    ))
})
