/** A run's plan and apply, called from closures of earlier renders. */
import { act, renderHook } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

const invoke = vi.fn(async (channel: string) =>
  channel === "terragrunt-apply:plan"
    ? { resources: [{ address: "x.a", type: "x", name: "a", action: "create", properties: {} }] }
    : { resources: [], outputs: [] },
)
const api = { invoke, on: () => () => {} }
vi.mock("@/contexts/ApiContext", () => ({ useApi: () => api }))

const { useTerragruntRun } = await import("../hooks/useTerragruntRun")

describe("useTerragruntRun", () => {
  it("applies right after a plan, from the closure the plan was called from", async () => {
    const { result } = renderHook(() =>
      useTerragruntRun({ blockId: "b", worktreePath: "/w", path: "u", env: {} }, "k"),
    )
    // Both from the same render, as a whole stack's apply calls them.
    const { plan, apply } = result.current
    await act(async () => {
      await plan()
      expect(await apply()).toBeDefined()
    })
    expect(invoke.mock.calls.map(([channel]) => channel)).toEqual([
      "terragrunt-apply:plan",
      "terragrunt-apply:apply",
    ])
    expect(result.current.state.phase.kind).toBe("applied")
  })
})
