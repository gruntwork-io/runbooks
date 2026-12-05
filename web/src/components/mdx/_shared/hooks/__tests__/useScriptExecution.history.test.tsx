import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import type { ReactNode } from "react"
import { renderHook, act, cleanup, waitFor } from "@testing-library/react"
import { ApiProvider } from "@/contexts/ApiContext"
import { IpcSessionHistoryProvider } from "@/contexts/IpcSessionHistoryContext"
import { RunbookContextProvider } from "@/contexts/RunbookContext"
import { useRunbookContext } from "@/contexts/useRunbook"
import { isSensitiveOutput, revealOutputs } from "@/lib/outputValues"
import { makeTestApi, type HeldCall, type TestApi } from "@/test/test-api"
import { useScriptExecution } from "../useScriptExecution"
import type { SavedBlockState } from "../../../../../../../src/domain/session/history"
import { summarizePlanDir } from "../../../../../../../src/domain/exec/planSummary"

// A Command's hook under the real session history provider and runbook
// context. The mock boundary is the preload API: exec:run and its events come
// from the test, and session:record-event is where a run leaves the renderer.
// Only the contexts that would need their own providers are stubbed.
vi.mock("@/hooks/useExecutableRegistry", () => {
  const registry = {
    getExecutableByComponentId: (componentId: string) => ({
      id: `exec-${componentId}`,
      componentId,
    }),
    registryVersion: 0,
  }
  return { useExecutableRegistry: () => registry }
})
vi.mock("@/hooks/useGeneratedFiles", () => {
  const ctx = { updateGeneratedFileTree: () => {} }
  return { useGeneratedFiles: () => ctx }
})
vi.mock("@/contexts/useGitWorkTree", () => {
  const ctx = { invalidateGitFileTree: () => {} }
  return { useGitWorkTree: () => ctx }
})
vi.mock("@/contexts/useLogs", () => {
  const ctx = { registerLogs: () => {} }
  return { useLogs: () => ctx }
})

let testApi: TestApi
/** Every exec:run, in call order; the test ends each as the main process does with its result. */
let runs: readonly HeldCall<"exec:run">[]

beforeEach(() => {
  testApi = makeTestApi({
    "session:record-event": () => ({ ok: true }),
    "exec:cancel": () => ({ ok: true }),
  })
  runs = testApi.hold("exec:run")
})

afterEach(() => {
  cleanup()
})

/** Ends the exec:run in flight, as the main process does with its result. */
const endRun = (result: Parameters<HeldCall<"exec:run">["resolve"]>[0]) =>
  runs.at(-1)!.resolve(result)

/** The executionId of the exec:run in flight, which main puts on each of its events. */
const runId = () => {
  const id = runs.at(-1)?.params.executionId
  if (!id) throw new Error("no exec:run with an executionId")
  return id
}

/** The payload of each run event sent to the main process, oldest first. */
const recorded = () =>
  testApi.callsTo("session:record-event").map((event) => {
    expect(event).toMatchObject({ sessionId: "s1", blockId: "deploy", kind: "run" })
    return event.payload
  })

/**
 * Mount the block in a session whose history says it was left as `saved`,
 * with any props a Command can have besides its id and command.
 */
function renderBlock(
  saved?: unknown,
  props: Partial<Parameters<typeof useScriptExecution>[0]> = {},
) {
  const blockStates: SavedBlockState[] =
    saved === undefined ? [] : [{ blockId: "deploy", kind: "run", payload: saved }]
  return renderHook(
    () => ({
      exec: useScriptExecution({
        componentId: "deploy",
        componentType: "command",
        command: "deploy",
        ...props,
      }),
      runbook: useRunbookContext(),
    }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <ApiProvider api={testApi.api}>
          <IpcSessionHistoryProvider sessionId="s1" blockStates={blockStates}>
            <RunbookContextProvider>{children}</RunbookContextProvider>
          </IpcSessionHistoryProvider>
        </ApiProvider>
      ),
    },
  )
}

const LOG = { line: "deployed", timestamp: "2026-01-01T00:00:01.000Z" }
const LOG_FILE = "/sessions/elegant-elephant/.runbooks/logs/deploy/run.log"

describe("useScriptExecution in a session", () => {
  it("adds a run to the history when it starts, and when it ends with its logs and outputs", async () => {
    const { result } = renderBlock()
    expect(recorded()).toEqual([])

    act(() => result.current.exec.execute())

    expect(recorded()).toEqual([{ status: "running" }])

    act(() => {
      testApi.emit("exec:log-file", { executionId: runId(), path: LOG_FILE })
      testApi.emit("exec:log", { executionId: runId(), ...LOG })
    })
    await act(async () =>
      endRun({
        status: { status: "success", exitCode: 0 },
        outputs: {
          url: { value: "https://x", sensitive: false },
          token: { value: "s3cret", sensitive: true },
        },
      }),
    )

    await waitFor(() => expect(recorded()).toHaveLength(2))
    expect(recorded()[1]).toEqual({
      status: "success",
      exitCode: 0,
      logs: [LOG],
      omittedLogLines: 0,
      logFile: LOG_FILE,
      outputsOmitted: false,
      outputs: {
        url: { value: "https://x", sensitive: false },
        token: { value: "s3cret", sensitive: true },
      },
      error: null,
    })
  })

  it("adds a stopped run as not run, with the line that says it was stopped", async () => {
    const { result } = renderBlock()
    act(() => result.current.exec.execute())
    act(() => testApi.emit("exec:log", { executionId: runId(), ...LOG }))

    act(() => result.current.exec.cancel())
    await act(async () => endRun({ status: null, cancelled: true }))

    await waitFor(() => expect(recorded()).toHaveLength(2))
    expect(recorded()[1]).toMatchObject({
      status: "pending",
      exitCode: null,
      logs: [LOG, { line: "Execution cancelled by user" }],
      outputs: null,
    })
  })

  it("starts from the last run the history has, with its outputs back in the runbook context", async () => {
    const { result } = renderBlock({
      status: "warn",
      exitCode: 2,
      logs: [LOG],
      omittedLogLines: 0,
      logFile: LOG_FILE,
      outputsOmitted: false,
      outputs: {
        url: { value: "https://x", sensitive: false },
        token: { value: "s3cret", sensitive: true },
      },
      error: null,
    })

    // A Command shows a warning as a failure.
    expect(result.current.exec.status).toBe("fail")
    expect(result.current.exec.logs).toEqual([LOG])
    expect(result.current.exec.logFilePath).toBe(LOG_FILE)
    const shown = result.current.exec.outputs ?? {}
    expect(isSensitiveOutput(shown.token!)).toBe(true)

    await waitFor(() => expect(result.current.runbook.blockOutputs.deploy).toBeDefined())
    const registered = result.current.runbook.blockOutputs.deploy!.values
    expect(isSensitiveOutput(registered.token!)).toBe(true)
    expect(revealOutputs(registered)).toEqual({ url: "https://x", token: "s3cret" })
    // Starting from a saved run is not a run.
    expect(recorded()).toEqual([])
  })

  it("puts empty outputs in the runbook context for a last run that ended without any", async () => {
    const { result } = renderBlock({
      status: "success",
      exitCode: 0,
      logs: [LOG],
      omittedLogLines: 0,
      logFile: LOG_FILE,
      outputsOmitted: false,
      outputs: null,
      error: null,
    })

    // As the run did when it ended: blocks that wait on it see it ran.
    await waitFor(() => expect(result.current.runbook.blockOutputs.deploy).toBeDefined())
    expect(result.current.runbook.blockOutputs.deploy!.values).toEqual({})
  })

  it("starts a block whose run never ended as not run, with an error that says so", () => {
    const { result } = renderBlock({ status: "running" })

    expect(result.current.exec.status).toBe("pending")
    expect(result.current.exec.execError?.message).toBe("The last run of this block did not finish")
    expect(result.current.runbook.blockOutputs.deploy).toBeUndefined()
  })

  it("has a block that unmounts mid-run as not finished when it mounts again", () => {
    // As a watch-mode reload does: the run is stopped, and nothing reports its end.
    const first = renderBlock()
    act(() => first.result.current.exec.execute())
    const [started] = recorded()
    first.unmount()

    const { result } = renderBlock(started)

    expect(result.current.exec.status).toBe("pending")
    expect(result.current.exec.execError?.message).toBe("The last run of this block did not finish")
  })

  it("starts over from a state it can't read", () => {
    const { result } = renderBlock({ status: "from-a-later-version" })

    expect(result.current.exec.status).toBe("pending")
    expect(result.current.exec.logs).toEqual([])
  })
})

describe("useScriptExecution outputs from an earlier run", () => {
  const SAVED_RUN = {
    status: "success",
    exitCode: 0,
    logs: [LOG],
    omittedLogLines: 0,
    logFile: LOG_FILE,
    outputsOmitted: false,
    outputs: { billing_scope: { value: "old-scope", sensitive: false } },
    error: null,
  }

  /** Whether the runbook context has the block's outputs marked as from an earlier run. */
  const marked = (result: ReturnType<typeof renderBlock>["result"]) =>
    result.current.runbook.blockOutputs.deploy?.fromEarlierRun === true

  it("marks restored outputs of a block that signs in to Azure", async () => {
    const { result } = renderBlock(SAVED_RUN, { azureAuthId: "azure" })

    await waitFor(() => expect(marked(result)).toBe(true))
    expect(result.current.exec.outputsFromEarlierRun).toBe(true)
  })

  it("marks restored outputs of a block that signs in to a git host", async () => {
    const { result } = renderBlock(SAVED_RUN, { gitAuthId: "git" })
    await waitFor(() => expect(marked(result)).toBe(true))
  })

  it("marks restored outputs of a block that reads the repository", async () => {
    const { result } = renderBlock(SAVED_RUN, { command: 'cat "$REPO_FILES/landing-zone.hcl"' })
    await waitFor(() => expect(marked(result)).toBe(true))
  })

  it("marks restored outputs of a block that uses outputs already from an earlier run", async () => {
    const { result } = renderBlock(SAVED_RUN, {
      command: "echo {{ .outputs.read_landing_zone.subscription }}",
    })
    await waitFor(() => expect(result.current.runbook.blockOutputs.deploy).toBeDefined())
    expect(marked(result)).toBe(false)

    act(() => {
      result.current.runbook.registerOutputs("read-landing-zone", { subscription: "sub-old" })
      result.current.runbook.markOutputsFromEarlierRun("read-landing-zone")
    })
    await waitFor(() => expect(marked(result)).toBe(true))

    // The upstream block running again leaves this block's outputs as they were made
    act(() =>
      result.current.runbook.registerOutputs("read-landing-zone", { subscription: "sub-new" }),
    )
    expect(marked(result)).toBe(true)
  })

  it("leaves restored outputs of a block that reads neither unmarked", async () => {
    const { result } = renderBlock(SAVED_RUN)

    await waitFor(() => expect(result.current.runbook.blockOutputs.deploy).toBeDefined())
    expect(marked(result)).toBe(false)
    expect(result.current.exec.outputsFromEarlierRun).toBe(false)
  })

  it("leaves a restored run without outputs unmarked", async () => {
    const { result } = renderBlock({ ...SAVED_RUN, outputs: null }, { azureAuthId: "azure" })

    await waitFor(() => expect(result.current.runbook.blockOutputs.deploy).toBeDefined())
    expect(marked(result)).toBe(false)
  })

  it("clears the mark when the block runs again, and doesn't mark that run's outputs", async () => {
    const { result } = renderBlock(SAVED_RUN, { azureAuthId: "azure" })
    await waitFor(() => expect(marked(result)).toBe(true))

    // While the new run runs, the outputs are still the earlier run's
    act(() => result.current.exec.execute())
    expect(marked(result)).toBe(true)

    await act(async () =>
      endRun({
        status: { status: "success", exitCode: 0 },
        outputs: { billing_scope: { value: "new-scope", sensitive: false } },
      }),
    )

    await waitFor(() =>
      expect(revealOutputs(result.current.runbook.blockOutputs.deploy!.values)).toEqual({
        billing_scope: "new-scope",
      }),
    )
    expect(marked(result)).toBe(false)
    expect(result.current.exec.outputsFromEarlierRun).toBe(false)
  })

  it("never marks outputs of a run in this session", async () => {
    const { result } = renderBlock(undefined, { azureAuthId: "azure" })

    act(() => result.current.exec.execute())
    await act(async () =>
      endRun({
        status: { status: "success", exitCode: 0 },
        outputs: { billing_scope: { value: "scope", sensitive: false } },
      }),
    )

    await waitFor(() => expect(result.current.runbook.blockOutputs.deploy).toBeDefined())
    expect(marked(result)).toBe(false)
  })
})

describe("useScriptExecution plan from an earlier run", () => {
  /** A plan summary of one resource's `action`: what a run's plan dir makes. */
  const planOf = (action: "update" | "create") =>
    summarizePlanDir([
      {
        relativePath: "live/app/tfplan.json",
        content: {
          json: {
            format_version: "1.2",
            resource_changes: [
              {
                address: "terraform_data.app",
                change: {
                  actions: [action],
                  before: action === "create" ? null : { n: 1 },
                  after: { n: 2 },
                },
              },
            ],
          },
        },
      },
    ])!
  const PLAN = planOf("update")

  const SAVED_RUN = {
    status: "success",
    exitCode: 0,
    logs: [LOG],
    omittedLogLines: 0,
    logFile: LOG_FILE,
    outputsOmitted: false,
    outputs: null,
    error: null,
  }
  const OUTPUTS = { billing_scope: { value: "old-scope", sensitive: false } }
  const SUCCESS = { status: "success" as const, exitCode: 0 }

  /** The plan's mark, as ScriptBlock gets it, and the outputs' own. */
  const marks = (result: ReturnType<typeof renderBlock>["result"]) => ({
    plan: result.current.exec.planFromEarlierRun,
    outputs: result.current.exec.outputsFromEarlierRun,
  })

  it("marks the plan of a run restored from the history, on a block with no outputs", () => {
    const { result } = renderBlock({ ...SAVED_RUN, plan: PLAN })

    expect(result.current.exec.plan).toEqual(PLAN)
    expect(marks(result)).toEqual({ plan: true, outputs: false })
  })

  it("marks the plan a run really saved, once the history restores it, and not in the session that made it", async () => {
    const first = renderBlock()
    act(() => first.result.current.exec.execute())
    await act(async () => endRun({ status: SUCCESS, outputs: {}, plan: PLAN }))
    expect(first.result.current.exec.plan).toBe(PLAN)
    expect(marks(first.result)).toEqual({ plan: false, outputs: false })

    // What main keeps for the run, which the next session mounts the block from.
    await waitFor(() => expect(recorded()).toHaveLength(2))
    const saved = recorded()[1]
    expect(saved).toMatchObject({ status: "success", plan: PLAN })
    first.unmount()

    const { result } = renderBlock(saved)
    expect(result.current.exec.plan).toEqual(PLAN)
    expect(marks(result)).toEqual({ plan: true, outputs: false })
  })

  it("leaves a restored run saved without a plan unmarked, as one saved before plans were, or too large to keep", () => {
    const { result } = renderBlock(SAVED_RUN)

    expect(result.current.exec.plan).toBeNull()
    expect(marks(result)).toEqual({ plan: false, outputs: false })
  })

  it("leaves a block with no saved run unmarked", () => {
    const { result } = renderBlock()

    expect(result.current.exec.plan).toBeNull()
    expect(marks(result)).toEqual({ plan: false, outputs: false })
  })

  it("leaves a plan from a run in this session unmarked, even though no run was restored", async () => {
    const { result } = renderBlock()

    act(() => result.current.exec.execute())
    await act(async () => endRun({ status: SUCCESS, outputs: {}, plan: PLAN }))

    expect(result.current.exec.plan).toBe(PLAN)
    expect(marks(result)).toEqual({ plan: false, outputs: false })
  })

  it("clears the mark as soon as the block runs again, and for the plan that run makes", async () => {
    const { result } = renderBlock({ ...SAVED_RUN, plan: PLAN })
    expect(marks(result).plan).toBe(true)

    // The run replaces the plan as it starts: nothing restored is left on show.
    act(() => result.current.exec.execute())
    expect(result.current.exec.plan).toBeNull()
    expect(marks(result).plan).toBe(false)

    await act(async () => endRun({ status: SUCCESS, outputs: {}, plan: planOf("create") }))
    expect(result.current.exec.plan).toEqual(planOf("create"))
    expect(marks(result).plan).toBe(false)
  })

  it("doesn't mark the new run's plan for being the same as the restored one", async () => {
    const { result } = renderBlock({ ...SAVED_RUN, plan: PLAN })
    expect(marks(result).plan).toBe(true)
    const restored = result.current.exec.plan!

    act(() => result.current.exec.execute())
    // A copy of the restored plan, equal in every field and in its JSON, but made by this run.
    const made = structuredClone(restored)
    expect(JSON.stringify(made)).toBe(JSON.stringify(restored))
    await act(async () => endRun({ status: SUCCESS, outputs: {}, plan: made }))

    expect(result.current.exec.plan).toBe(made)
    expect(result.current.exec.plan).toEqual(restored)
    expect(marks(result).plan).toBe(false)
  })

  it("leaves no plan marked after the new run ends without one", async () => {
    const { result } = renderBlock({ ...SAVED_RUN, plan: PLAN })

    act(() => result.current.exec.execute())
    await act(async () => endRun({ status: SUCCESS, outputs: {} }))

    expect(result.current.exec.plan).toBeNull()
    expect(marks(result).plan).toBe(false)
  })

  it("leaves no plan marked after the new run is cancelled", async () => {
    const { result } = renderBlock({ ...SAVED_RUN, plan: PLAN })

    act(() => result.current.exec.execute())
    act(() => result.current.exec.cancel())
    await act(async () => endRun({ status: null, cancelled: true }))

    expect(result.current.exec.plan).toBeNull()
    expect(marks(result).plan).toBe(false)
  })

  it("leaves no plan marked after the new run fails", async () => {
    const { result } = renderBlock({ ...SAVED_RUN, plan: PLAN })

    act(() => result.current.exec.execute())
    await act(async () => endRun({ status: { status: "fail", exitCode: 1 }, outputs: {} }))

    expect(result.current.exec.plan).toBeNull()
    expect(marks(result).plan).toBe(false)
  })

  describe("beside the outputs' own mark, which main sets for a block that read Azure or the repository", () => {
    it("marks both for a block that signs in to Azure, restored with a plan and outputs", async () => {
      const { result } = renderBlock(
        { ...SAVED_RUN, outputs: OUTPUTS, plan: PLAN },
        { azureAuthId: "azure" },
      )

      await waitFor(() => expect(marks(result)).toEqual({ plan: true, outputs: true }))
      expect(result.current.runbook.blockOutputs.deploy?.fromEarlierRun).toBe(true)
    })

    it("marks the plan alone when the block's outputs read neither Azure nor the repository", async () => {
      const { result } = renderBlock({ ...SAVED_RUN, outputs: OUTPUTS, plan: PLAN })

      await waitFor(() => expect(result.current.runbook.blockOutputs.deploy).toBeDefined())
      expect(marks(result)).toEqual({ plan: true, outputs: false })
      expect(result.current.runbook.blockOutputs.deploy?.fromEarlierRun).toBeUndefined()
    })

    it("marks the outputs alone for a restored run that has no plan", async () => {
      const { result } = renderBlock({ ...SAVED_RUN, outputs: OUTPUTS }, { azureAuthId: "azure" })

      await waitFor(() => expect(marks(result).outputs).toBe(true))
      expect(marks(result)).toEqual({ plan: false, outputs: true })
    })

    it("marks the plan of a restored run that has none of the outputs main marks, with no outputs at all", async () => {
      const { result } = renderBlock({ ...SAVED_RUN, plan: PLAN }, { azureAuthId: "azure" })

      await waitFor(() => expect(result.current.runbook.blockOutputs.deploy).toBeDefined())
      expect(marks(result)).toEqual({ plan: true, outputs: false })
    })

    it("clears each on its own: the plan as the run starts, the outputs when it ends", async () => {
      const { result } = renderBlock(
        { ...SAVED_RUN, outputs: OUTPUTS, plan: PLAN },
        { azureAuthId: "azure" },
      )
      await waitFor(() => expect(marks(result)).toEqual({ plan: true, outputs: true }))

      // Running: the plan is gone, and the outputs are still the earlier run's.
      act(() => result.current.exec.execute())
      expect(marks(result)).toEqual({ plan: false, outputs: true })

      await act(async () =>
        endRun({
          status: SUCCESS,
          outputs: { billing_scope: { value: "new-scope", sensitive: false } },
          plan: planOf("create"),
        }),
      )
      await waitFor(() => expect(marks(result)).toEqual({ plan: false, outputs: false }))
    })
  })
})
