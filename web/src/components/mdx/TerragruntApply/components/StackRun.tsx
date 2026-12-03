import { useEffect, useRef, useState, type ReactNode } from "react"
import { Check, Layers, Loader2, Play, RotateCcw } from "lucide-react"
import { useApi } from "@/contexts/ApiContext"
import { useRunbookContext } from "@/contexts/useRunbook"
import { useAgentBlock } from "@/contexts/useAgentBridge"
import { useSimulation } from "@/contexts/useSimulation"
import { cleanIpcErrorMessage } from "@/lib/ipcError"
import { sensitiveOutput } from "@/lib/outputValues"
import { Button } from "@/components/ui/button"
import { BlockLink } from "../../_shared/components/BlockLink"
import { ProgressStep } from "../../_shared/components/ProgressStep"
import type { BoundBlock } from "../../../../../../src/domain/lookups/validate"
import type {
  ModuleOutputValue,
  PlannedResource,
} from "../../../../../../src/domain/terragrunt/run"
import type { StackUnit } from "../../../../../../electron/shared/channels"
import { simulatedBlockInputs, useAuthEnv, useUnitRun } from "../hooks/useUnitRun"
import { running, type RunPhase, type RunStatus } from "../runMachine"
import { verdictOf } from "../preflight"
import { Finding, Preflight, RemovedUnits, Waiting } from "./Findings"
import { OutputList, PlanAndApply } from "./PlanAndApply"
import { RunsAs, WhatItRuns } from "./WhatItRuns"

const BLOCK_CLASS =
  "runbook-block relative mb-4 scroll-mt-4 rounded-lg border border-border bg-muted p-6 shadow-sm"

/** What the stack block can do to one of its units, kept current by the unit as it renders. */
interface UnitControls {
  /** Runs the unit's preflight and plan; nothing when either stopped. */
  readonly plan: () => Promise<{ outputs?: readonly ModuleOutputValue[] } | undefined>
  readonly apply: () => Promise<readonly ModuleOutputValue[] | undefined>
  readonly cancel: () => void
}

/** Where a unit's run is, as the stack block sees it. */
interface UnitSummary {
  readonly phase: RunPhase["kind"]
  readonly status: RunStatus
  readonly busy: boolean
  readonly changes?: readonly Pick<PlannedResource, "address" | "action">[] | undefined
  readonly error?: string | undefined
}

/** The units of `units` that depend on `name`, directly or through others, in the order they apply. */
export function dependentsOf(units: readonly StackUnit[], name: string): StackUnit[] {
  const reached = new Set([name])
  const found: StackUnit[] = []
  for (const unit of units) {
    if (unit.dependencies.some((dep) => reached.has(dep))) {
      reached.add(unit.name)
      found.push(unit)
    }
  }
  return found
}

/** A unit's outputs as block outputs: `<unit>__<output>`, with anything but letters, digits and _ as _. */
export function stackOutputKey(unit: string, output: string): string {
  return `${unit.replace(/[^A-Za-z0-9_]+/g, "_")}__${output}`
}

type Listing =
  | { readonly kind: "idle" }
  | { readonly kind: "listing" }
  | { readonly kind: "listed"; readonly removed: readonly string[] }
  | { readonly kind: "error"; readonly error: string }

interface StackRunProps {
  id: string
  header: ReactNode
  worktreePath: string
  stack: string
  auth: readonly BoundBlock[]
  /** simulation.yml answers for the units, so nobody needs to sign in. */
  simulating: boolean
}

/**
 * Every unit of a stack: their plans, grouped by unit in the order they
 * apply, each applied on its own after review. A unit applies once the units
 * it depends on are applied, and an apply plans the units that depend on it
 * again, so their plans read its real outputs.
 */
export function StackRun({ id, header, worktreePath, stack, auth, simulating }: StackRunProps) {
  const api = useApi()
  const { registerOutputs, blockInputs } = useRunbookContext()
  const { envs, signedOut, env, allOutputs } = useAuthEnv(auth, simulating)
  const simulation = useSimulation().state
  const realInSimulation = simulation.enabled && !simulating
  const [listing, setListing] = useState<Listing>({ kind: "idle" })
  const [summaries, setSummaries] = useState<Readonly<Record<string, UnitSummary>>>({})
  const [outputs, setOutputs] = useState<Readonly<Record<string, readonly ModuleOutputValue[]>>>({})
  const [sequencing, setSequencing] = useState(false)
  const controls = useRef(new Map<string, UnitControls>())
  const waiters = useRef(new Map<string, () => void>())
  const outputsRef = useRef(outputs)

  // The last units listed, kept while the stack is listed again, so each unit keeps its run.
  const [units, setUnits] = useState<readonly StackUnit[]>([])
  const busy = sequencing || Object.values(summaries).some((s) => s.busy)
  const done = units.length > 0 && units.every((u) => summaries[u.name]?.status === "current")

  const register = (name: string, unitControls: UnitControls) => {
    controls.current.set(name, unitControls)
    waiters.current.get(name)?.()
    waiters.current.delete(name)
    return () => {
      if (controls.current.get(name) === unitControls) controls.current.delete(name)
    }
  }
  const controlsOf = (name: string) =>
    controls.current.get(name) ??
    new Promise<UnitControls>((resolve) => {
      waiters.current.set(name, () => resolve(controls.current.get(name)!))
    })

  const publish = (unit: string, unitOutputs: readonly ModuleOutputValue[]) => {
    const next = { ...outputsRef.current, [unit]: unitOutputs }
    outputsRef.current = next
    setOutputs(next)
    registerOutputs(
      id,
      Object.fromEntries(
        Object.entries(next).flatMap(([name, values]) =>
          values.map((o) => [
            stackOutputKey(name, o.name),
            o.sensitive ? sensitiveOutput(o.value) : o.value,
          ]),
        ),
      ),
    )
  }

  /** Plans each unit in turn, stopping at the first that doesn't plan. */
  const planInOrder = async (queue: readonly StackUnit[]) => {
    setSequencing(true)
    try {
      for (const unit of queue) {
        const result = await (await controlsOf(unit.name)).plan()
        if (!result) return
        if (result.outputs) publish(unit.name, result.outputs)
      }
    } finally {
      setSequencing(false)
    }
  }

  const planStack = async () => {
    if (busy) return
    setListing({ kind: "listing" })
    let listed: { units: StackUnit[]; removed: string[] }
    try {
      listed = await api.invoke("terragrunt-apply:units", {
        blockId: id,
        worktreePath,
        stack,
        env,
        ...(simulating ? { blockInputs: simulatedBlockInputs(blockInputs) } : {}),
      })
    } catch (err) {
      setListing({
        kind: "error",
        error: cleanIpcErrorMessage(err instanceof Error ? err.message : String(err)),
      })
      return
    }
    setUnits(listed.units)
    setListing({ kind: "listed", removed: listed.removed })
    await planInOrder(listed.units)
  }

  const onApplied = async (unit: StackUnit, unitOutputs: readonly ModuleOutputValue[]) => {
    publish(unit.name, unitOutputs)
    // Plans made before this apply read its old or mocked outputs.
    await planInOrder(dependentsOf(units, unit.name))
  }

  const waitsOn = (unit: StackUnit) =>
    unit.dependencies.filter((dep) => summaries[dep]?.status !== "current")

  // What an AI agent sees of the block and does to it: the same plan, apply
  // and stop as the buttons. An apply changes infrastructure, so the window
  // asks the person before it runs.
  const nextToApply = units.find(
    (u) => summaries[u.name]?.status === "ready" && waitsOn(u).length === 0,
  )
  const runningUnit = units.find((u) => summaries[u.name]?.busy)
  useAgentBlock(id, {
    type: "TerragruntApply",
    status: () =>
      busy
        ? "running"
        : done
          ? "success"
          : Object.values(summaries).some((s) => s.status === "failed" || s.phase === "failed")
            ? "fail"
            : "pending",
    blockedBy: () =>
      signedOut.length > 0
        ? [`Not signed in to ${signedOut.map((block) => `block "${block.id}"`).join(", ")}`]
        : [],
    detail: () => ({
      state: {
        stack,
        units: units.map((u) => ({
          unit: u.name,
          dependsOn: u.dependencies,
          phase: summaries[u.name]?.phase ?? "idle",
          changes: summaries[u.name]?.changes,
          error: summaries[u.name]?.error,
        })),
        removedUnits: listing.kind === "listed" ? listing.removed : undefined,
      },
    }),
    actions: () => [
      {
        name: "plan",
        description:
          "Plan every unit of the stack in the order they apply, as the block's Plan button does.",
        changes: false,
        ...(signedOut.length > 0
          ? { unavailable: "Sign in with the block's auth blocks first." }
          : busy
            ? { unavailable: "A plan or apply is running." }
            : {}),
      },
      {
        name: "apply",
        description: `Apply the next unit's plan${nextToApply ? ` (${nextToApply.name})` : ""}, as its Apply button does. It changes real infrastructure.`,
        changes: true,
        ...(nextToApply && !busy ? {} : { unavailable: "No unit has a plan it can apply now." }),
      },
      {
        name: "stop",
        description: "Stop the plan or apply that is running.",
        changes: false,
        ...(runningUnit ? {} : { unavailable: "Nothing is running." }),
      },
    ],
    act: (action) => {
      switch (action) {
        case "plan":
          if (signedOut.length > 0 || busy) return { ok: false, reason: "The block can't plan now" }
          void planStack()
          return { ok: true, note: "Planning; get_block shows each unit's changes." }
        case "apply":
          if (!nextToApply || busy) return { ok: false, reason: "No unit can apply now" }
          void controls.current
            .get(nextToApply.name)
            ?.apply()
            .then((o) => {
              if (o) void onApplied(nextToApply, o)
            })
          return { ok: true, note: `Applying ${nextToApply.name}; get_block shows the result.` }
        case "stop":
          if (!runningUnit) return { ok: false, reason: "Nothing is running" }
          controls.current.get(runningUnit.name)?.cancel()
          return { ok: true }
        default:
          return { ok: false, reason: `Unknown action "${action}"` }
      }
    },
  })

  const withOutputs = units.filter((u) => (outputs[u.name] ?? []).length > 0)

  return (
    <div className={BLOCK_CLASS}>
      <ProgressStep done={done} />
      {header}
      <WhatItRuns
        runsForReal={realInSimulation}
        rows={[
          { label: "Stack", value: stack },
          {
            label: "Units",
            value: units.length > 0 ? `${units.length}, in order` : "every unit",
          },
        ]}
      >
        <RunsAs envs={envs} allOutputs={allOutputs} simulating={simulating} />
      </WhatItRuns>
      {signedOut.length > 0 ? (
        <Waiting>
          Sign in with the{" "}
          {signedOut.map((block, i) => (
            <span key={block.id}>
              {i > 0 && (i === signedOut.length - 1 ? " and " : ", ")}
              <BlockLink blockId={block.id} />
            </span>
          ))}{" "}
          {signedOut.length === 1 ? "block" : "blocks"} above to plan.
        </Waiting>
      ) : (
        <div className="space-y-4">
          {listing.kind === "idle" && (
            <div className="space-y-3">
              <p className="text-sm text-muted-foreground">
                Plan generates the stack, then runs each unit's preflight and plan in the order they
                apply, so you can review every unit's changes. You apply each unit on its own.
              </p>
              <Button type="button" onClick={() => void planStack()}>
                <Play className="size-4" /> Plan
              </Button>
            </div>
          )}
          {listing.kind === "listing" && (
            <p className="m-0 flex items-center gap-2 text-sm text-foreground">
              <Loader2 className="size-4 animate-spin" /> Generating the stack…
            </p>
          )}
          {listing.kind === "error" && (
            <div className="space-y-3">
              <Finding tone="error" title="Couldn't generate the stack">
                {listing.error}
              </Finding>
              <Button type="button" variant="outline" onClick={() => void planStack()}>
                <RotateCcw className="size-4" /> Try again
              </Button>
            </div>
          )}
          {units.length > 0 && (
            <>
              {listing.kind === "listed" && <RemovedUnits removed={listing.removed} />}
              <div className="flex flex-wrap items-center gap-3">
                <StackSummary units={units} summaries={summaries} />
                {!busy && listing.kind !== "listing" && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="ml-auto"
                    onClick={() => void planStack()}
                  >
                    <RotateCcw className="size-3.5" /> Plan every unit again
                  </Button>
                )}
              </div>
              <ol className="m-0 list-none space-y-3 p-0">
                {units.map((unit) => (
                  <StackUnitRun
                    key={unit.name}
                    blockId={id}
                    worktreePath={worktreePath}
                    stack={stack}
                    unit={unit}
                    auth={auth}
                    simulating={simulating}
                    othersBusy={busy && !summaries[unit.name]?.busy}
                    waitsOn={waitsOn(unit)}
                    register={register}
                    onSummary={(summary) =>
                      setSummaries((prev) => ({ ...prev, [unit.name]: summary }))
                    }
                    onPlanned={(o) => publish(unit.name, o)}
                    onApplied={(o) => void onApplied(unit, o)}
                  />
                ))}
              </ol>
              {withOutputs.length > 0 && (
                <section className="space-y-3" aria-label="Outputs by unit">
                  <h4 className="m-0 text-sm font-semibold text-foreground">Outputs by unit</h4>
                  {withOutputs.map((u) => (
                    <div key={u.name} className="space-y-1">
                      <p className="m-0 font-mono text-xs text-muted-foreground">{u.name}</p>
                      <OutputList outputs={outputs[u.name] ?? []} meta={[]} />
                    </div>
                  ))}
                </section>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}

/** How many of the stack's units match their code, in one line. */
function StackSummary({
  units,
  summaries,
}: {
  units: readonly StackUnit[]
  summaries: Readonly<Record<string, UnitSummary>>
}) {
  const current = units.filter((u) => summaries[u.name]?.status === "current").length
  const ready = units.filter((u) => summaries[u.name]?.status === "ready").length
  return (
    <p className="m-0 flex items-center gap-2 text-sm text-foreground">
      <Layers className="size-4 text-muted-foreground" />
      {current === units.length ? (
        <span className="flex items-center gap-1 text-success">
          <Check className="size-4" /> Every unit matches the stack.
        </span>
      ) : (
        <span>
          {current} of {units.length} {units.length === 1 ? "unit matches" : "units match"} the
          stack{ready > 0 ? `; ${ready} ${ready === 1 ? "has a plan" : "have plans"} to apply` : ""}
          .
        </span>
      )}
    </p>
  )
}

interface StackUnitRunProps {
  blockId: string
  worktreePath: string
  stack: string
  unit: StackUnit
  auth: readonly BoundBlock[]
  simulating: boolean
  /** Whether another unit is running, so this one can't start. */
  othersBusy: boolean
  /** The units it depends on that aren't applied yet. */
  waitsOn: readonly string[]
  /** Gives the stack block the unit's controls; the function it returns takes them back. */
  register: (name: string, controls: UnitControls) => () => void
  onSummary: (summary: UnitSummary) => void
  onPlanned: (outputs: readonly ModuleOutputValue[]) => void
  onApplied: (outputs: readonly ModuleOutputValue[]) => void
}

/** One unit of the stack: its preflight, its plan, and its apply. */
function StackUnitRun({
  blockId,
  worktreePath,
  stack,
  unit,
  auth,
  simulating,
  othersBusy,
  waitsOn,
  register,
  onSummary,
  onPlanned,
  onApplied,
}: StackUnitRunProps) {
  const unitRun = useUnitRun(blockId, worktreePath, { stack, unit: unit.name }, auth, simulating)
  const { run, preflight, moduleOutputs } = unitRun
  const { phase } = run.state
  const isBusy = running(phase) || preflight.state.kind === "running"

  const plan = async () => {
    const result = await unitRun.plan()
    if (result?.outputs) onPlanned(result.outputs)
    return result
  }
  const apply = async () => {
    const outputs = await unitRun.apply()
    if (outputs) onApplied(outputs)
    return outputs
  }

  useEffect(() =>
    register(unit.name, { plan: unitRun.plan, apply: unitRun.apply, cancel: run.cancel }),
  )

  const planned = "plan" in phase ? phase.plan : undefined
  const summaryKey = `${phase.kind}\0${run.status}\0${isBusy}`
  const reported = useRef("")
  useEffect(() => {
    if (reported.current === summaryKey) return
    reported.current = summaryKey
    onSummary({
      phase: phase.kind,
      status: run.status,
      busy: isBusy,
      changes: planned?.resources.map((r) => ({ address: r.address, action: r.action })),
      error: phase.kind === "failed" ? phase.error : undefined,
    })
  })

  return (
    <li className="rounded-md border border-border bg-card p-4" data-testid={`unit-${unit.name}`}>
      <div className="mb-3 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="font-mono text-sm font-semibold text-foreground">{unit.name}</span>
        {unit.dependencies.length > 0 && (
          <span className="text-xs text-muted-foreground">
            after {unit.dependencies.join(", ")}
          </span>
        )}
        {run.status === "current" && (
          <span className="ml-auto flex items-center gap-1 text-xs text-success">
            <Check className="size-3.5" /> Matches the stack
          </span>
        )}
      </div>
      <PlanAndApply
        blockId={`${blockId}-${unit.name.replace(/\//g, "-")}`}
        state={run.state}
        status={run.status}
        outputs={moduleOutputs ?? []}
        preflight={
          <Preflight
            state={preflight.state}
            {...(running(phase) || othersBusy ? {} : { onPlanAnyway: () => void run.plan() })}
          />
        }
        holding={preflight.state.kind === "running" || othersBusy}
        preflightStopped={preflight.state.kind !== "idle" && verdictOf(preflight.state) !== "go"}
        {...(waitsOn.length > 0
          ? {
              applyWaitsOn: (
                <>
                  Apply {waitsOn.map((dep) => `"${dep}"`).join(" and ")} first. This unit reads{" "}
                  {waitsOn.length === 1 ? "its" : "their"} outputs, so it's planned again once{" "}
                  {waitsOn.length === 1 ? "that unit is" : "they are"} applied.
                </>
              ),
            }
          : {})}
        onPlan={() => void plan()}
        onApply={() => void apply()}
        onCancel={run.cancel}
      />
    </li>
  )
}
