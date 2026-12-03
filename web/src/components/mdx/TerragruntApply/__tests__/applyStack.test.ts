/** The order a stack's units apply in, and what stops them. */
import { describe, expect, it } from "vitest"
import { applyStack, sameChanges, type StackApplySteps } from "../components/StackRun"
import type { RunStatus } from "../runMachine"

const change = (address: string, action: "create" | "update" = "create") => ({ address, action })

function steps(
  status: Record<string, RunStatus>,
  overrides: Partial<StackApplySteps> = {},
): StackApplySteps & { log: string[]; holds: Record<string, string> } {
  const log: string[] = []
  const holds: Record<string, string> = {}
  return {
    log,
    holds,
    statusOf: (unit) => status[unit],
    reviewedOf: (unit) => [change(`x.${unit}`)],
    plan: async (unit) => {
      log.push(`plan ${unit}`)
      return { changes: [change(`x.${unit}`)] }
    },
    apply: async (unit) => {
      log.push(`apply ${unit} start`)
      await new Promise((resolve) => {
        setTimeout(resolve, unit === "slow" ? 30 : 1)
      })
      log.push(`apply ${unit} end`)
      return []
    },
    hold: (unit, reason) => {
      holds[unit] = reason
    },
    stopped: () => false,
    onOutputs: () => {},
    ...overrides,
  }
}

describe("applyStack", () => {
  it("applies units that don't depend on each other at the same time, and a dependent after both", async () => {
    const s = steps({ slow: "ready", fast: "ready", last: "ready" })
    const outcomes = await applyStack(
      [
        { name: "slow", dependencies: [] },
        { name: "fast", dependencies: [] },
        { name: "last", dependencies: ["slow", "fast"] },
      ],
      s,
    )
    expect(outcomes).toEqual({ slow: "applied", fast: "applied", last: "applied" })
    expect(s.log.indexOf("apply fast end")).toBeLessThan(s.log.indexOf("apply slow end"))
    expect(s.log.indexOf("plan last")).toBeGreaterThan(s.log.indexOf("apply slow end"))
    expect(s.log.indexOf("apply last start")).toBeGreaterThan(s.log.indexOf("plan last"))
  })

  it("applies a unit's reviewed plan as it is when nothing it reads was applied", async () => {
    const s = steps({ group: "current", account: "ready" })
    await applyStack(
      [
        { name: "group", dependencies: [] },
        { name: "account", dependencies: ["group"] },
      ],
      s,
    )
    expect(s.log).toEqual(["apply account start", "apply account end"])
  })

  it("holds a unit whose new plan changes something else, and skips what depends on it", async () => {
    const s = steps(
      { group: "ready", account: "ready", budget: "ready", other: "ready" },
      {
        plan: async (unit) => ({ changes: [change(`x.${unit}`, "update")] }),
      },
    )
    const outcomes = await applyStack(
      [
        { name: "group", dependencies: [] },
        { name: "other", dependencies: [] },
        { name: "account", dependencies: ["group"] },
        { name: "budget", dependencies: ["account"] },
      ],
      s,
    )
    expect(outcomes).toEqual({
      group: "applied",
      other: "applied",
      account: "held",
      budget: "skipped",
    })
    expect(s.holds.account).toMatch(/plan changed once "group" applied/)
  })

  it("skips the units that depend on a failed apply", async () => {
    const s = steps(
      { group: "ready", account: "ready" },
      { apply: async (unit) => (unit === "group" ? undefined : []) },
    )
    expect(
      await applyStack(
        [
          { name: "group", dependencies: [] },
          { name: "account", dependencies: ["group"] },
        ],
        s,
      ),
    ).toEqual({ group: "failed", account: "skipped" })
  })

  it("plans a unit with nothing to change again after a unit it reads applies, and holds new changes", async () => {
    const s = steps({ group: "ready", account: "current" })
    const outcomes = await applyStack(
      [
        { name: "group", dependencies: [] },
        { name: "account", dependencies: ["group"] },
      ],
      s,
    )
    expect(outcomes).toEqual({ group: "applied", account: "held" })
    expect(s.log).toContain("plan account")
    expect(s.holds.account).toMatch(/has changes once "group" applied/)
  })
})

describe("sameChanges", () => {
  it("compares the resources and actions, in any order", () => {
    expect(sameChanges([change("a"), change("b")], [change("b"), change("a")])).toBe(true)
    expect(sameChanges([change("a")], [{ address: "a", action: "update" }])).toBe(false)
  })
})
