import { describe, expect, it } from "bun:test"
import { Arbitrary } from "effect"
import { between, holds, oneOf } from "../../test-utils/holds.ts"
import {
  fitPlan,
  hasChanges,
  summarizePlanDir,
  type PlanSummary,
  type PlanUnit,
} from "./summary.ts"

const sizeOf = (summary: PlanSummary): number => JSON.stringify(summary).length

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

const full = summarizePlanDir([
  { relativePath: "a/tfplan.json", content: { json: planOf(4, 5) } },
  { relativePath: "b/tfplan.json", content: { json: planOf(4, 5) } },
  { relativePath: "c/tfplan.json", content: { json: planOf(2, 120) } },
])
if (full === null) throw new Error("no summary")

const unitIn = (summary: PlanSummary, name: string): PlanUnit => {
  const unit = summary.units.find((u) => u.name === name)
  if (unit === undefined) throw new Error(`no unit ${name}`)
  return unit
}

const listedAttributes = (unit: PlanUnit): number =>
  unit.resources.reduce((sum, r) => sum + r.attributes.length, 0)

const attributesCut = (unit: PlanUnit, original: PlanUnit): boolean =>
  listedAttributes(unit) < listedAttributes(original)

const resourcesOrOutputsCut = (unit: PlanUnit, original: PlanUnit): boolean =>
  unit.resources.length < original.resources.length || unit.outputs.length < original.outputs.length

describe("fitPlan", () => {
  it("first leaves out the last unit's attributes, and counts them", () => {
    const fit = fitPlan(full, sizeOf(full) - 1)
    expect(sizeOf(fit)).toBeLessThanOrEqual(sizeOf(full) - 1)
    expect(fit.units.slice(0, 2)).toEqual(full.units.slice(0, 2))
    const last = unitIn(fit, "c")
    expect(last.resources.map((r) => [r.attributes.length, r.omittedAttributes])).toEqual([
      [0, 120],
      [0, 120],
    ])
  })

  it("at every size, holds the order of what it leaves out, and counts each", () => {
    const step = 37
    for (let max = sizeOf(full); max > 0; max -= step) {
      const fit = fitPlan(full, max)
      const where = `at ${max} characters`
      expect([where, sizeOf(fit) <= max || fit.units.length === 0]).toEqual([where, true])
      expect(fit.totals).toEqual(full.totals)

      expect(fit.units.map((u) => u.name)).toEqual(
        full.units.slice(0, fit.units.length).map((u) => u.name),
      )
      expect(fit.omittedUnits ?? 0).toBe(full.units.length - fit.units.length)

      const pairs = fit.units.map((unit) => ({ unit, original: unitIn(full, unit.name) }))
      for (const { unit, original } of pairs) {
        expect(unit.counts).toEqual(original.counts)
        expect(unit.resources.length + (unit.omittedResources ?? 0)).toBe(
          original.resources.length + (original.omittedResources ?? 0),
        )
        expect(unit.outputs.length + (unit.omittedOutputs ?? 0)).toBe(
          original.outputs.length + (original.omittedOutputs ?? 0),
        )
        unit.resources.forEach((r, i) => {
          const was = original.resources[i]
          expect(r.address).toBe(was?.address ?? "")
          expect(r.attributes.length + (r.omittedAttributes ?? 0)).toBe(
            (was?.attributes.length ?? 0) + (was?.omittedAttributes ?? 0),
          )
        })
      }

      const cut = pairs.map(({ unit, original }) => attributesCut(unit, original))
      cut.forEach((isCut, i) => {
        if (isCut) expect(cut.slice(i)).toEqual(cut.slice(i).map(() => true))
      })
      const listsAttributes = fit.units.some((u) =>
        u.resources.some((r) => r.attributes.length > 0),
      )
      const resourcesCut = pairs.some(({ unit, original }) => resourcesOrOutputsCut(unit, original))
      if (resourcesCut) expect([where, listsAttributes]).toEqual([where, false])

      if (fit.units.length < full.units.length) {
        expect(fit.units.every((u) => u.resources.length === 0 && u.outputs.length === 0)).toBe(
          true,
        )
      }
    }
  })

  it("fits any summary to any size, and counts what it leaves out", () => {
    const units = Arbitrary.array(
      Arbitrary.map(
        Arbitrary.all({
          resources: between(0, 6),
          attributes: between(0, 4),
          value: oneOf(["v", "é😀", '"\n'.repeat(20)]),
          outputs: between(0, 3),
        }),
        ({ resources, attributes, value, outputs }): Omit<PlanUnit, "name"> => ({
          planned: true,
          outcome:
            hasChanges({ ...full.totals, add: resources }) || outputs > 0 ? "planned" : "noChanges",
          counts: { ...full.totals, add: resources },
          resources: Array.from({ length: resources }, (_, i) => ({
            address: `r${i}`,
            action: "create",
            attributes: Array.from({ length: attributes }, (_unused, j) => ({
              path: `a${j}`,
              after: value,
            })),
          })),
          outputs: Array.from({ length: outputs }, (_, i) => ({ name: `o${i}`, action: "create" })),
        }),
      ),
      { minLength: 1, maxLength: 6 },
    )
    const sum = (counts: ReadonlyArray<number | undefined>) =>
      counts.reduce<number>((total, count) => total + (count ?? 0), 0)
    const heldIn = (summary: PlanSummary) => ({
      units: summary.units.length + (summary.omittedUnits ?? 0),
      listed: summary.units.map(({ resources, omittedResources, outputs, omittedOutputs }) => ({
        resources: resources.length + (omittedResources ?? 0),
        outputs: outputs.length + (omittedOutputs ?? 0),
        attributes:
          omittedResources === undefined
            ? sum(resources.flatMap((r) => [r.attributes.length, r.omittedAttributes]))
            : undefined,
      })),
    })
    return holds(
      Arbitrary.all({ units, percent: between(1, 110) }),
      { runs: 2_000, size: 12, least: { "units left out": 300, "cut inside units": 300 } },
      ({ units: made, percent }) => {
        const given: PlanSummary = {
          units: made.map((unit, i) => ({ ...unit, name: `u${i}` })),
          totals: full.totals,
        }
        const max = Math.floor((sizeOf(given) * percent) / 100)
        const fit = fitPlan(given, max)
        if (sizeOf(given) <= max) {
          expect(fit).toBe(given)
          return undefined
        }
        if (fit.units.length > 0) expect(sizeOf(fit)).toBeLessThanOrEqual(max)
        expect(fit.totals).toEqual(given.totals)
        const [now, was] = [heldIn(fit), heldIn(given)]
        expect(now.units).toBe(was.units)
        expect(now.listed).toEqual(
          was.listed
            .slice(0, now.listed.length)
            .map((unit, i) =>
              now.listed[i]?.attributes === undefined ? { ...unit, attributes: undefined } : unit,
            ),
        )
        return fit.omittedUnits === undefined ? "cut inside units" : "units left out"
      },
    )
  })

  it("gives one unit that says the plans are too large, with the totals whole, where a unit's JSON can't be measured", () => {
    // As JSON.stringify refuses a string past the engine's limit: here, a unit that throws as it is read.
    const refused: PlanUnit = {
      ...unitIn(full, "b"),
      get name(): string {
        throw new RangeError("Invalid string length")
      },
    }
    const fit = fitPlan(
      {
        ...full,
        units: [unitIn(full, "a"), refused, unitIn(full, "c")],
        omittedUnits: 4,
        unread: true,
      },
      5_000,
    )
    expect(fit.units).toEqual([
      {
        name: "(all units)",
        planned: false,
        outcome: "unreadable",
        error: "The plans are too large for Runbooks to summarize.",
        counts: { add: 0, change: 0, destroy: 0, replace: 0, import: 0, forget: 0, move: 0 },
        resources: [],
        outputs: [],
      },
    ])
    expect(fit.totals).toEqual(full.totals)
    expect(fit.omittedUnits).toBe(3 + 4)
    expect(fit.unread).toBe(true)
  })

  it("leaves unread out of the unit that stands for what it couldn't cut, where the summary had none", () => {
    const refused: PlanUnit = {
      ...unitIn(full, "b"),
      get name(): string {
        throw new RangeError("Invalid string length")
      },
    }
    const fit = fitPlan({ ...full, units: [refused] }, 5_000)
    expect(fit.omittedUnits).toBe(1)
    expect(fit).not.toHaveProperty("unread")
  })

  it("throws what isn't a refused string", () => {
    const broken: PlanUnit = {
      ...unitIn(full, "b"),
      get name(): string {
        throw new TypeError("a bug")
      },
    }
    expect(() => fitPlan({ ...full, units: [broken] }, 5_000)).toThrow("a bug")
  })

  it("keeps the same units whether the ones it is not given are counted in the summary or were in it", () => {
    const names = Array.from({ length: 30 }, (_, i) => `n${String(i).padStart(2, "0")}`)
    const entries = names.map((name) => ({ name, result: "failed" as const }))
    const whole = summarizePlanDir([
      {
        relativePath: "report.json",
        content: { json: entries.map(({ name, result }) => ({ Name: name, Result: result })) },
      },
    ])
    if (whole === null) throw new Error("no summary")
    const counted: PlanSummary = {
      ...whole,
      units: whole.units.slice(0, 10),
      omittedUnits: 20,
    }
    let kept = 0
    for (let max = 200; max <= sizeOf(counted); max++) {
      const fromWhole = fitPlan(whole, max)
      const fromCounted = fitPlan(counted, max)
      const same = fromWhole.units.length === fromCounted.units.length
      expect([max, fromWhole.units.length, fromWhole.omittedUnits ?? 0]).toEqual([
        max,
        fromCounted.units.length,
        fromCounted.omittedUnits ?? 0,
      ])
      if (same && fromWhole.units.length > 0) kept++
    }
    expect(kept).toBeGreaterThan(100)
  })

  it("leaves the totals when no unit fits", () => {
    const fit = fitPlan(full, 10)
    expect(fit.units).toEqual([])
    expect(fit.omittedUnits).toBe(3)
    expect(fit.totals).toEqual(full.totals)
  })
})
