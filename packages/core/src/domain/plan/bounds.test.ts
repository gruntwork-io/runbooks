/**
 * What the summary holds at most, past today's per-unit limits (which
 * summary.test.ts covers): a unit's outputs, and each text a plan or a run
 * report gives, which a script writes and nothing else bounds.
 */
import { describe, expect, it } from "bun:test"
import { parseRunReport, summarizePlan, summarizePlanDir } from "./summary.ts"

const plan = (resourceChanges: unknown[], extra: Record<string, unknown> = {}) => ({
  format_version: "1.2",
  resource_changes: resourceChanges,
  ...extra,
})

/** The outputs of a plan that creates `count` of them, `out_000` on. */
const outputs = (count: number) =>
  Object.fromEntries(
    Array.from({ length: count }, (_, i) => [
      `out_${String(i).padStart(3, "0")}`,
      { actions: ["create"] },
    ]),
  )

/** The changes of a plan that creates `count` resources, `r_000` on. */
const creating = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    address: `aws_x.r_${String(i).padStart(3, "0")}`,
    change: { actions: ["create"], before: null, after: { id: "v" } },
  }))

describe("a unit's resources", () => {
  it("lists the first 500, most destructive first, and counts the rest", () => {
    const unit = summarizePlan("app", plan(creating(600)))
    expect(unit.resources).toHaveLength(500)
    expect(unit.resources.at(-1)?.address).toBe("aws_x.r_499")
    expect(unit.omittedResources).toBe(100)
    expect(unit.counts.add).toBe(600)
  })

  it("leaves none out at 500", () => {
    const unit = summarizePlan("app", plan(creating(500)))
    expect(unit.resources).toHaveLength(500)
    expect(unit).not.toHaveProperty("omittedResources")
  })

  it("leaves one out at 501", () => {
    const unit = summarizePlan("app", plan(creating(501)))
    expect(unit.resources).toHaveLength(500)
    expect(unit.omittedResources).toBe(1)
  })
})

describe("a unit's outputs", () => {
  it("lists the first 500 by name and counts the rest", () => {
    const unit = summarizePlan("app", plan([], { output_changes: outputs(600) }))
    expect(unit.outputs).toHaveLength(500)
    expect(unit.outputs.at(-1)?.name).toBe("out_499")
    expect(unit.omittedOutputs).toBe(100)
  })

  it("leaves none out at 500", () => {
    const unit = summarizePlan("app", plan([], { output_changes: outputs(500) }))
    expect(unit.outputs).toHaveLength(500)
    expect(unit).not.toHaveProperty("omittedOutputs")
  })
})

describe("a text the plan or the run report gives", () => {
  const long = "a".repeat(10_000)
  /** `text` cut to 4,096 characters, the last one the … that marks the cut. */
  const cut = (text: string) => `${text.slice(0, 4095)}…`

  it("is cut to 4,096 characters, with … at the cut, in a resource's address, previous address and reason", () => {
    const unit = summarizePlan(
      "app",
      plan([
        {
          address: `x.${long}`,
          previous_address: `y.${long}`,
          action_reason: long,
          change: { actions: ["delete"], before: { id: "1" }, after: null },
        },
      ]),
    )
    const [resource] = unit.resources
    expect(resource?.address).toBe(cut(`x.${long}`))
    expect(resource?.previousAddress).toBe(cut(`y.${long}`))
    expect(resource?.actionReason).toBe(cut(long))
  })

  it("is left whole at 4,096 characters, and cut at 4,097", () => {
    const at = (length: number) =>
      summarizePlan(
        "app",
        plan([
          {
            address: "a".repeat(length),
            change: { actions: ["delete"], before: { id: "1" }, after: null },
          },
        ]),
      ).resources[0]?.address
    expect(at(4096)).toBe("a".repeat(4096))
    expect(at(4097)).toBe(`${"a".repeat(4095)}…`)
  })

  it("is cut to 4,096 characters, with … at the cut, in an attribute's path", () => {
    const unit = summarizePlan(
      "app",
      plan([
        {
          address: "x.tagged",
          change: {
            actions: ["create"],
            before: null,
            after: { tags: { [`k8s.io/${long}`]: "v" } },
          },
        },
      ]),
    )
    const path = unit.resources[0]?.attributes[0]?.path ?? ""
    expect(path.startsWith('tags["k8s.io/aaa')).toBe(true)
    expect(path).toHaveLength(4096)
    expect(path.endsWith("…")).toBe(true)
  })

  it("is cut to 4,096 characters, with … at the cut, in an output's name", () => {
    const unit = summarizePlan(
      "app",
      plan([], { output_changes: { [long]: { actions: ["create"] } } }),
    )
    expect(unit.outputs[0]?.name).toBe(cut(long))
  })

  it("is cut to 4,096 characters, with … at the cut, in a unit's name, and a report's reason and cause", () => {
    const [entry] =
      parseRunReport([{ Name: long, Result: "failed", Reason: long, Cause: long }]) ?? []
    expect(entry?.name).toBe(cut(long))
    expect(entry?.reason).toBe(cut(long))
    expect(entry?.cause).toBe(cut(long))

    const summary = summarizePlanDir([
      { relativePath: `${long}/tfplan.json`, content: { json: plan([]) } },
    ])
    expect(summary?.units[0]?.name).toBe(cut(long))
  })

  it("keeps a character past U+FFFF whole where it is cut", () => {
    const [entry] =
      parseRunReport([{ Name: `${"a".repeat(4094)}\u{1F600}b`, Result: "succeeded" }]) ?? []
    expect(entry?.name).toBe(`${"a".repeat(4094)}…`)
  })
})
