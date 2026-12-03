import { useEffect, useReducer, useRef, useState } from "react"
import { useApi } from "@/contexts/ApiContext"
import { useSessionHistory } from "@/contexts/useSessionHistory"
import { cleanIpcErrorMessage } from "@/lib/ipcError"
import type { TerragruntApplyRequest } from "../../../../../../electron/shared/channels"
import type { ApplyResult, PlanResult } from "../../../../../../src/domain/terragrunt/run"
import { INITIAL_RUN, runReducer, runStatus, running } from "../runMachine"
import { restoreUnitRun, savedUnitRun, stackUnitHistoryId } from "../savedRun"

const message = (err: unknown) =>
  cleanIpcErrorMessage(err instanceof Error ? err.message : String(err))

let runSeq = 0

/**
 * Plans and applies a block's unit in the main process, keeping the run's
 * state (see runMachine) and what it means for the unit as it is now: its
 * clone and path, as `unitKey`.
 *
 * The session's history keeps a run that left the unit up to date, and a
 * resumed session starts from it (`restored`): under the block's id, or
 * beside it for a unit of a stack.
 */
export function useTerragruntRun(request: TerragruntApplyRequest, unitKey: string) {
  const historyId = request.unit
    ? stackUnitHistoryId(request.blockId, request.unit)
    : request.blockId
  const api = useApi()
  const history = useSessionHistory()
  const [restored] = useState(() => restoreUnitRun(history.saved(historyId, "run")))
  const [state, dispatchToState] = useReducer(runReducer, restored ?? INITIAL_RUN)
  // The state as of the last action, for a plan or apply called from an
  // earlier render's closure, such as a whole stack's apply right after a plan.
  const latest = useRef(restored ?? INITIAL_RUN)
  const dispatch = (action: Parameters<typeof runReducer>[1]) => {
    latest.current = runReducer(latest.current, action)
    dispatchToState(action)
  }
  const current = useRef<{ id: string; stopping: boolean } | null>(null)
  const unsubscribe = useRef<(() => void) | null>(null)

  useEffect(
    () => () => {
      unsubscribe.current?.()
      if (current.current) {
        void api.invoke("terragrunt-apply:cancel", { runId: current.current.id })
      }
    },
    [api],
  )

  // Saved as it changes: a new plan clears what was saved until it leaves
  // the unit up to date again.
  const lastSaved = useRef(restored ? JSON.stringify(savedUnitRun(restored)) : undefined)
  useEffect(() => {
    const event = savedUnitRun(state)
    const json = JSON.stringify(event)
    if (json === lastSaved.current || (lastSaved.current === undefined && event.kind === "none")) {
      return
    }
    lastSaved.current = json
    history.record(historyId, "run", event)
  }, [state, history, historyId])

  /** Runs one step in the main process, streaming its events into the state. */
  const start = async <T>(call: (runId: string) => Promise<T>): Promise<T | undefined> => {
    const run = { id: `${request.blockId}-${++runSeq}`, stopping: false }
    current.current = run
    unsubscribe.current?.()
    unsubscribe.current = api.on("terragrunt-apply:event", ({ runId, event, at }) => {
      if (runId === run.id) dispatch({ type: "event", event, at })
    })
    try {
      const result = await call(run.id)
      return current.current === run ? result : undefined
    } catch (err) {
      if (current.current === run) {
        dispatch(run.stopping ? { type: "stopped" } : { type: "failed", error: message(err) })
      }
      return undefined
    }
  }

  const plan = async (): Promise<PlanResult | undefined> => {
    // One run at a time: the main process refuses a second, and so does the block.
    if (running(latest.current.phase)) return undefined
    dispatch({ type: "plan-started", inputs: unitKey })
    const result = await start((runId) =>
      api.invoke("terragrunt-apply:plan", { ...request, runId }),
    )
    if (result) dispatch({ type: "planned", plan: result })
    return result
  }

  const apply = async (): Promise<ApplyResult | undefined> => {
    if (latest.current.phase.kind !== "planned") return undefined
    dispatch({ type: "apply-started" })
    const result = await start((runId) =>
      api.invoke("terragrunt-apply:apply", { ...request, runId }),
    )
    if (result) dispatch({ type: "applied", result })
    return result
  }

  const cancel = () => {
    const run = current.current
    if (!run) return
    run.stopping = true
    dispatch({ type: "stop-requested" })
    void api.invoke("terragrunt-apply:cancel", { runId: run.id })
  }

  return { state, status: runStatus(state.phase, unitKey), restored, plan, apply, cancel }
}
