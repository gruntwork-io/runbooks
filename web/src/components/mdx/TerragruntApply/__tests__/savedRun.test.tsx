/** What a block's run leaves in the session's history, and how a resumed session starts from it. */
import { act, renderHook } from "@testing-library/react"
import type { ReactNode } from "react"
import { describe, expect, it, vi } from "vitest"
import {
  noSessionHistory,
  SessionHistoryContext,
  type SessionHistory,
} from "@/contexts/SessionHistoryContext.types"
import { INITIAL_RUN, type RunState } from "../runMachine"
import { restoreStack, restoreUnitRun, restoredOutputs, savedUnitRun } from "../savedRun"

const invoke = vi.fn(async (channel: string) =>
  channel === "terragrunt-apply:plan"
    ? { resources: [{ address: "x.a", type: "x", name: "a", action: "create", properties: {} }] }
    : {
        resources: [{ address: "x.a", type: "x", name: "a", properties: {} }],
        outputs: [{ name: "email", value: "aws.prod@example.com", sensitive: false }],
      },
)
const api = { invoke, on: () => () => {} }
vi.mock("@/contexts/ApiContext", () => ({ useApi: () => api }))

const { useTerragruntRun } = await import("../hooks/useTerragruntRun")

const plan = {
  resources: [{ address: "x.a", type: "x", name: "a", action: "create" as const, properties: {} }],
}
const applied: RunState = {
  phase: {
    kind: "applied",
    inputs: "k",
    plan,
    result: {
      resources: [{ address: "x.a", type: "x", name: "a", properties: {} }],
      outputs: [{ name: "email", value: "aws.prod@example.com", sensitive: false }],
    },
  },
  log: [{ line: "Apply complete", at: "2026-12-03T00:00:00Z" }],
}

/** A session's history in memory, with what the block saved. */
function memoryHistory(saved: Record<string, unknown> = {}) {
  const events: { blockId: string; payload: unknown }[] = []
  const history: SessionHistory = {
    ...noSessionHistory,
    saved: (blockId) => saved[blockId],
    record: (blockId, _kind, payload) => {
      events.push({ blockId, payload: JSON.parse(JSON.stringify(payload)) })
      saved[blockId] = JSON.parse(JSON.stringify(payload))
    },
  }
  const Provider = SessionHistoryContext.Provider
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider value={history}>{children}</Provider>
  )
  return { events, wrapper, saved }
}

describe("savedRun", () => {
  it("keeps an apply and restores it with its outputs", () => {
    const restored = restoreUnitRun(JSON.parse(JSON.stringify(savedUnitRun(applied))))
    expect(restored?.phase.kind).toBe("applied")
    expect(restored?.log).toEqual(applied.log)
    expect(restoredOutputs(restored)).toEqual([
      { name: "email", value: "aws.prod@example.com", sensitive: false },
    ])
  })

  it("keeps a plan that changes nothing, but not one with changes", () => {
    const outputs = [{ name: "id", value: "1", sensitive: false }]
    const upToDate = savedUnitRun({
      phase: { kind: "planned", inputs: "k", plan: { resources: [], outputs } },
      log: [],
    })
    expect(restoredOutputs(restoreUnitRun(upToDate))).toEqual(outputs)
    expect(
      savedUnitRun({
        phase: { kind: "planned", inputs: "k", plan },
        log: [],
      }),
    ).toEqual({ kind: "none" })
    expect(restoreUnitRun({ kind: "none" })).toBeUndefined()
    expect(savedUnitRun(INITIAL_RUN)).toEqual({ kind: "none" })
  })

  it("starts over from a payload it can't read", () => {
    expect(restoreUnitRun({ kind: "applied", inputs: 3 })).toBeUndefined()
    expect(restoreStack({ units: "nope" })).toBeUndefined()
  })
})

describe("useTerragruntRun in a session", () => {
  const request = { blockId: "b", worktreePath: "/w", path: "u", env: {} }

  it("saves the apply, and a resumed session starts from it", async () => {
    const first = memoryHistory()
    const { result } = renderHook(() => useTerragruntRun(request, "k"), {
      wrapper: first.wrapper,
    })
    await act(async () => {
      await result.current.plan()
      await result.current.apply()
    })
    expect(first.events.at(-1)?.blockId).toBe("b")

    const resumed = renderHook(() => useTerragruntRun(request, "k"), {
      wrapper: memoryHistory(first.saved).wrapper,
    })
    expect(resumed.result.current.state.phase.kind).toBe("applied")
    expect(resumed.result.current.status).toBe("current")
    expect(restoredOutputs(resumed.result.current.restored)?.[0]?.value).toBe(
      "aws.prod@example.com",
    )
  })

  it("keeps a stack's unit beside the block, and clears it when a new plan starts", async () => {
    const unitRequest = {
      blockId: "b",
      worktreePath: "/w",
      stack: "s",
      unit: "account/group",
      env: {},
    }
    const session = memoryHistory({ "b/account/group": savedUnitRun(applied) })
    const { result } = renderHook(() => useTerragruntRun(unitRequest, "k"), {
      wrapper: session.wrapper,
    })
    expect(result.current.state.phase.kind).toBe("applied")
    await act(async () => {
      await result.current.plan()
    })
    expect(session.events).toEqual([{ blockId: "b/account/group", payload: { kind: "none" } }])
  })
})
