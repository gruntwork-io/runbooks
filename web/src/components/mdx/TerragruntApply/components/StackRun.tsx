import { useEffect, useRef, useState, type ReactNode } from "react"
import {
  Box,
  Check,
  ChevronRight,
  CornerDownRight,
  CircleHelp,
  Layers,
  Loader2,
  Play,
  RotateCcw,
  Square,
} from "lucide-react"
import { useApi } from "@/contexts/ApiContext"
import { useRunbookContext } from "@/contexts/useRunbook"
import { useSessionHistory } from "@/contexts/useSessionHistory"
import { useAgentBlock } from "@/contexts/useAgentBridge"
import { useSimulation } from "@/contexts/useSimulation"
import { cleanIpcErrorMessage } from "@/lib/ipcError"
import { sensitiveOutput } from "@/lib/outputValues"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { BlockLink } from "../../_shared/components/BlockLink"
import { ProgressStep } from "../../_shared/components/ProgressStep"
import type { BoundBlock } from "../../../../../../src/domain/lookups/validate"
import type {
  ModuleOutputValue,
  PlannedResource,
} from "../../../../../../src/domain/terragrunt/run"
import type { StackUnit } from "../../../../../../electron/shared/channels"
import { simulatedBlockInputs, useAuthEnv, useUnitRun, type UnitPlan } from "../hooks/useUnitRun"
import { running, type RunPhase, type RunStatus } from "../runMachine"
import { restoreStack, restoreUnitRun, restoredOutputs, stackUnitHistoryId } from "../savedRun"
import type { PreflightState } from "../preflight"
import { preflightStep, verdictOf } from "../preflight"
import { Finding, Preflight, RemovedUnits, Waiting } from "./Findings"
import { OutputList, PlanAndApply, StepBar } from "./PlanAndApply"
import { RunsAs, WhatItRuns } from "./WhatItRuns"

const BLOCK_CLASS =
  "runbook-block relative mb-4 scroll-mt-4 rounded-lg border border-border bg-muted p-6 shadow-sm"

/** What the stack block can do to one of its units, kept current by the unit as it renders. */
interface UnitControls {
  /** Runs the unit's preflight and plan; nothing when either stopped. */
  readonly plan: () => Promise<UnitPlan | undefined>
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

type Change = Pick<PlannedResource, "address" | "action">

/** Whether two plans make the same changes: the same resources, each with the same action. */
export function sameChanges(a: readonly Change[], b: readonly Change[]): boolean {
  const key = (changes: readonly Change[]) =>
    changes
      .map((c) => `${c.action} ${c.address}`)
      .sort()
      .join("\n")
  return key(a) === key(b)
}

/** How a unit ended up when the stack was applied. */
export type StackApplyOutcome = "applied" | "current" | "held" | "failed" | "skipped"

/** What applying a stack does to each unit, so the order can be tested on its own. */
export interface StackApplySteps {
  /** The unit's run status when the apply started. */
  readonly statusOf: (unit: string) => RunStatus | undefined
  /** The changes of the plan that was reviewed. */
  readonly reviewedOf: (unit: string) => readonly Change[] | undefined
  readonly plan: (unit: string) => Promise<UnitPlan | undefined>
  readonly apply: (unit: string) => Promise<readonly ModuleOutputValue[] | undefined>
  /** Stops at a unit that needs the person, with why. */
  readonly hold: (unit: string, reason: string) => void
  readonly stopped: () => boolean
  readonly onOutputs: (unit: string, outputs: readonly ModuleOutputValue[]) => void
}

/**
 * Applies a stack's units like `terragrunt stack run apply`: each unit once
 * the units it depends on are applied, and units that don't depend on each
 * other at the same time. Each unit applies the plan that was reviewed. A unit
 * whose dependency was applied in this run is planned again first, since its
 * plan read that unit's old or mocked outputs, and it stops for review when
 * the new plan's changes aren't the ones reviewed. A unit that doesn't apply
 * stops the units that depend on it, and no others.
 */
export async function applyStack(
  units: readonly StackUnit[],
  steps: StackApplySteps,
): Promise<Record<string, StackApplyOutcome>> {
  const outcomes = new Map<string, Promise<StackApplyOutcome>>()
  const settled: Record<string, StackApplyOutcome> = {}
  const run = async (unit: StackUnit): Promise<StackApplyOutcome> => {
    const deps = await Promise.all(
      unit.dependencies.map(
        async (dep) =>
          [
            dep,
            (await outcomes.get(dep)) ??
              (steps.statusOf(dep) === "current" ? "current" : "skipped"),
          ] as const,
      ),
    )
    if (deps.some(([, outcome]) => outcome !== "applied" && outcome !== "current")) return "skipped"
    if (steps.stopped()) return "skipped"
    const status = steps.statusOf(unit.name)
    const applied = deps.filter(([, outcome]) => outcome === "applied").map(([dep]) => dep)
    if (applied.length === 0) {
      if (status === "current") return "current"
      if (status !== "ready") {
        steps.hold(unit.name, "Plan this unit, then apply it.")
        return "held"
      }
    } else {
      // Even a unit with nothing to change reads outputs that may have changed.
      const replanned = await steps.plan(unit.name)
      if (!replanned) return "failed"
      if (replanned.changes.length === 0) {
        if (replanned.outputs) steps.onOutputs(unit.name, replanned.outputs)
        return "current"
      }
      const after = applied.map((dep) => `"${dep}"`).join(" and ")
      if (status !== "ready") {
        steps.hold(
          unit.name,
          `It has changes once ${after} applied. Review its plan, then apply it.`,
        )
        return "held"
      }
      if (!sameChanges(replanned.changes, steps.reviewedOf(unit.name) ?? [])) {
        steps.hold(
          unit.name,
          `Its plan changed once ${after} applied. Review the new plan, then apply it.`,
        )
        return "held"
      }
      if (steps.stopped()) return "skipped"
    }
    const outputs = await steps.apply(unit.name)
    if (!outputs) return "failed"
    steps.onOutputs(unit.name, outputs)
    return "applied"
  }
  // Units come in the order they apply, so a unit's dependencies are started first.
  for (const unit of units) {
    outcomes.set(
      unit.name,
      run(unit).then((outcome) => (settled[unit.name] = outcome)),
    )
  }
  await Promise.all(outcomes.values())
  return settled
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
 * Every unit of a stack: their plans, one row per unit in the order they
 * apply, and the whole stack applied at once or one unit at a time. A unit
 * applies once the units it depends on are applied, and an apply plans the
 * units that depend on it again, so their plans read its real outputs.
 */
export function StackRun({ id, header, worktreePath, stack, auth, simulating }: StackRunProps) {
  const api = useApi()
  const { registerOutputs, blockInputs } = useRunbookContext()
  const { envs, signedOut, env, allOutputs } = useAuthEnv(auth, simulating)
  const simulation = useSimulation().state
  const realInSimulation = simulation.enabled && !simulating
  const history = useSessionHistory()
  // A resumed session starts from the units the stack last listed, and the
  // outputs of each unit's run that it kept (see savedRun).
  const [restored] = useState(() => {
    const listed = restoreStack(history.saved(id, "run"))
    if (!listed) return undefined
    const unitOutputs = Object.fromEntries(
      listed.units.flatMap((u) => {
        const run = restoreUnitRun(history.saved(stackUnitHistoryId(id, u.name), "run"))
        const values = restoredOutputs(run)
        return values ? [[u.name, values]] : []
      }),
    )
    return { ...listed, outputs: unitOutputs }
  })
  const [listing, setListing] = useState<Listing>(
    restored ? { kind: "listed", removed: restored.removed } : { kind: "idle" },
  )
  const [summaries, setSummaries] = useState<Readonly<Record<string, UnitSummary>>>({})
  const [outputs, setOutputs] = useState<Readonly<Record<string, readonly ModuleOutputValue[]>>>(
    restored?.outputs ?? {},
  )
  // Why a unit stopped the stack's apply, until the next plan or apply.
  const [notes, setNotes] = useState<Readonly<Record<string, string>>>({})
  const [sequencing, setSequencing] = useState<"planning" | "applying" | undefined>()
  const controls = useRef(new Map<string, UnitControls>())
  const waiters = useRef(new Map<string, () => void>())
  const outputsRef = useRef(outputs)
  const stopRequested = useRef(false)

  // The last units listed, kept while the stack is listed again, so each unit keeps its run.
  const [units, setUnits] = useState<readonly StackUnit[]>(restored?.units ?? [])
  const busy = sequencing !== undefined || Object.values(summaries).some((s) => s.busy)
  const done = units.length > 0 && units.every((u) => summaries[u.name]?.status === "current")
  const ready = units.filter((u) => summaries[u.name]?.status === "ready")
  // Every unit has a plan that's current or ready to apply.
  const canApplyStack =
    !busy &&
    ready.length > 0 &&
    units.every((u) => ["ready", "current"].includes(summaries[u.name]?.status ?? ""))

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
    registerOutputs(id, stackOutputValues(next))
  }
  useEffect(() => {
    if (restored && Object.keys(restored.outputs).length > 0) {
      registerOutputs(id, stackOutputValues(restored.outputs))
    }
  }, [id, registerOutputs, restored])

  /** Plans each unit in turn, stopping at the first that doesn't plan. */
  const planInOrder = async (queue: readonly StackUnit[]) => {
    setSequencing("planning")
    try {
      for (const unit of queue) {
        const result = await (await controlsOf(unit.name)).plan()
        if (!result) return
        if (result.outputs) publish(unit.name, result.outputs)
      }
    } finally {
      setSequencing(undefined)
    }
  }

  const planStack = async () => {
    if (busy) return
    setNotes({})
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
    history.record(id, "run", { units: listed.units, removed: listed.removed })
    await planInOrder(listed.units)
  }

  const applyWholeStack = async () => {
    if (!canApplyStack) return
    stopRequested.current = false
    setNotes({})
    setSequencing("applying")
    // The plans as they were reviewed, before the apply changes them.
    const reviewed = summaries
    try {
      await applyStack(units, {
        statusOf: (name) => reviewed[name]?.status,
        reviewedOf: (name) => reviewed[name]?.changes,
        plan: async (name) => (await controlsOf(name)).plan(),
        apply: async (name) => (await controlsOf(name)).apply(),
        hold: (name, reason) => setNotes((prev) => ({ ...prev, [name]: reason })),
        stopped: () => stopRequested.current,
        onOutputs: publish,
      })
    } finally {
      setSequencing(undefined)
    }
  }

  const stopStack = () => {
    stopRequested.current = true
    for (const unit of units) {
      if (summaries[unit.name]?.busy) controls.current.get(unit.name)?.cancel()
    }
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
          needsReview: notes[u.name],
        })),
        removedUnits: listing.kind === "listed" ? listing.removed : undefined,
      },
    }),
    actions: () => [
      {
        name: "plan",
        description:
          "Plan every unit of the stack in the order they apply, as the block's Plan stack button does.",
        changes: false,
        ...(signedOut.length > 0
          ? { unavailable: "Sign in with the block's auth blocks first." }
          : busy
            ? { unavailable: "A plan or apply is running." }
            : {}),
      },
      {
        name: "apply-stack",
        description:
          "Apply every unit's reviewed plan in dependency order, as the Apply stack button does. It changes real infrastructure.",
        changes: true,
        ...(canApplyStack ? {} : { unavailable: "Plan every unit first." }),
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
        ...(runningUnit || sequencing ? {} : { unavailable: "Nothing is running." }),
      },
    ],
    act: (action) => {
      switch (action) {
        case "plan":
          if (signedOut.length > 0 || busy) return { ok: false, reason: "The block can't plan now" }
          void planStack()
          return { ok: true, note: "Planning; get_block shows each unit's changes." }
        case "apply-stack":
          if (!canApplyStack) return { ok: false, reason: "Plan every unit first" }
          void applyWholeStack()
          return { ok: true, note: "Applying the stack; get_block shows each unit's progress." }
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
          if (!runningUnit && !sequencing) return { ok: false, reason: "Nothing is running" }
          stopStack()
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
            value: units.length > 0 ? `${units.length}, in dependency order` : "every unit",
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
                Plan the stack to review every unit's changes. Then apply the whole stack, or open a
                unit to apply it on its own.
              </p>
              <span className="inline-flex items-center gap-1.5">
                <Button type="button" onClick={() => void planStack()}>
                  <Play className="size-4" /> Plan stack
                </Button>
                <StackHelp />
              </span>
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
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <StackSummary
                  units={units}
                  summaries={summaries}
                  sequencing={sequencing}
                  held={Object.keys(notes).length}
                />
                <div className="ml-auto flex flex-wrap items-center gap-2">
                  {sequencing === "applying" ? (
                    <Button type="button" variant="outline" size="sm" onClick={stopStack}>
                      <Square className="size-3.5" /> Stop
                    </Button>
                  ) : (
                    !busy &&
                    listing.kind !== "listing" && (
                      <>
                        <Button
                          type="button"
                          variant={canApplyStack ? "outline" : "default"}
                          size="sm"
                          onClick={() => void planStack()}
                        >
                          <RotateCcw className="size-3.5" /> Plan stack
                        </Button>
                        {canApplyStack && (
                          <Button type="button" size="sm" onClick={() => void applyWholeStack()}>
                            <Play className="size-3.5" /> Apply stack
                          </Button>
                        )}
                        {/* One ? for both buttons, so it's clear what it covers. */}
                        <StackHelp />
                      </>
                    )
                  )}
                </div>
              </div>
              {/* Units in waves: each wave applies after the units named above it. */}
              <div className="flex flex-col gap-2">
                {waves(units).map(({ after, members }) => (
                  <div key={members[0]!.name} className="flex flex-col gap-1.5">
                    {after.length > 0 && (
                      <p className="m-0 flex items-center gap-1 pl-1 text-xs text-muted-foreground">
                        <CornerDownRight className="size-3.5" aria-hidden />
                        after {after.join(", ")}
                      </p>
                    )}
                    <ol className="m-0 flex list-none flex-col gap-2 p-0">
                      {members.map((unit) => (
                        <StackUnitRun
                          key={unit.name}
                          blockId={id}
                          worktreePath={worktreePath}
                          stack={stack}
                          unit={unit}
                          auth={auth}
                          simulating={simulating}
                          othersBusy={
                            sequencing === "applying" || (busy && !summaries[unit.name]?.busy)
                          }
                          waitsOn={waitsOn(unit)}
                          note={notes[unit.name]}
                          register={register}
                          onSummary={(summary) =>
                            setSummaries((prev) => ({ ...prev, [unit.name]: summary }))
                          }
                          onPlanned={(o) => publish(unit.name, o)}
                          onApplied={(o) => void onApplied(unit, o)}
                        />
                      ))}
                    </ol>
                  </div>
                ))}
              </div>
              {withOutputs.length > 0 && (
                <section className="flex flex-col gap-2" aria-label="Outputs by unit">
                  <h4 className="m-0 text-sm font-semibold text-foreground">Outputs</h4>
                  <div className="divide-y divide-border overflow-hidden rounded-md border border-border bg-card">
                    {withOutputs.map((u) => (
                      <div key={u.name}>
                        <p className="m-0 bg-muted/60 px-3 py-1.5 font-mono text-xs font-semibold text-foreground">
                          {u.name}
                        </p>
                        <OutputList outputs={outputs[u.name] ?? []} meta={[]} bare />
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}

/** Every unit's outputs, as the stack block publishes them. */
function stackOutputValues(outputs: Readonly<Record<string, readonly ModuleOutputValue[]>>) {
  return Object.fromEntries(
    Object.entries(outputs).flatMap(([name, values]) =>
      values.map((o) => [
        stackOutputKey(name, o.name),
        o.sensitive ? sensitiveOutput(o.value) : o.value,
      ]),
    ),
  )
}

/**
 * The units in waves, in the order they apply: a unit's wave is one after
 * the latest wave of the units it depends on. Each wave names those units.
 */
export function waves(units: readonly StackUnit[]): { after: string[]; members: StackUnit[] }[] {
  const level = new Map<string, number>()
  const levelOf = (unit: StackUnit, seen: ReadonlySet<string> = new Set()): number => {
    const known = level.get(unit.name)
    if (known !== undefined) return known
    const deps = units.filter((u) => unit.dependencies.includes(u.name) && !seen.has(u.name))
    const found = Math.max(-1, ...deps.map((d) => levelOf(d, new Set([...seen, unit.name])))) + 1
    level.set(unit.name, found)
    return found
  }
  const result: { after: string[]; members: StackUnit[] }[] = []
  for (const unit of units) {
    const n = levelOf(unit)
    const wave = (result[n] ??= { after: [], members: [] })
    wave.members.push(unit)
    for (const dep of unit.dependencies) {
      if (units.some((u) => u.name === dep) && !wave.after.includes(dep)) wave.after.push(dep)
    }
  }
  return result.filter((w) => w !== undefined && w.members.length > 0)
}

/** One ? that explains, on hover or focus, what the stack's buttons do. */
function StackHelp() {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label="What Plan stack and Apply stack do"
          className="inline-flex size-6 items-center justify-center rounded-full text-muted-foreground hover:text-foreground"
        >
          <CircleHelp className="size-4" />
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-[340px] text-xs leading-relaxed">
        <div className="flex flex-col gap-1.5">
          <p className="m-0">
            <strong>Plan stack</strong> is like <code>terragrunt stack run plan</code>: it generates
            the stack, then plans each unit in dependency order, so you can review every change.
            Nothing changes until you apply.
          </p>
          <p className="m-0">
            <strong>Apply stack</strong> is like <code>terragrunt stack run apply</code>: it applies
            each unit's reviewed plan in dependency order, and units that don't depend on each other
            at the same time. A unit that reads another's outputs is planned again once that unit
            applies, and stops for your review if its changes differ.
          </p>
          <p className="m-0">To apply one unit on its own, open it.</p>
        </div>
      </TooltipContent>
    </Tooltip>
  )
}

/** Where the stack is, in one line. */
function StackSummary({
  units,
  summaries,
  sequencing,
  held,
}: {
  units: readonly StackUnit[]
  summaries: Readonly<Record<string, UnitSummary>>
  sequencing: "planning" | "applying" | undefined
  held: number
}) {
  const current = units.filter((u) => summaries[u.name]?.status === "current").length
  const ready = units.filter((u) => summaries[u.name]?.status === "ready").length
  const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`
  let line: ReactNode
  if (sequencing === "applying") {
    line = (
      <span className="flex items-center gap-1.5 text-foreground">
        <Loader2 className="size-3.5 animate-spin" /> applying, {current} up to date
      </span>
    )
  } else if (sequencing === "planning") {
    line = (
      <span className="flex items-center gap-1.5 text-foreground">
        <Loader2 className="size-3.5 animate-spin" /> planning…
      </span>
    )
  } else if (current === units.length) {
    line = (
      <span className="flex items-center gap-1 text-success">
        <Check className="size-3.5" /> all up to date
      </span>
    )
  } else {
    const parts = [
      ready > 0 && `${ready} ${ready === 1 ? "has" : "have"} changes`,
      held > 0 && `${held} ${held === 1 ? "needs" : "need"} review`,
      current > 0 && `${current} up to date`,
    ].filter(Boolean)
    line = <span>{parts.length > 0 ? parts.join(", ") : "not planned yet"}</span>
  }
  return (
    <p className="m-0 flex items-center gap-1.5 text-sm text-muted-foreground">
      <Layers className="size-4 shrink-0" />
      <span className="font-semibold text-foreground">{count(units.length, "unit", "units")}</span>
      <span aria-hidden>·</span>
      {line}
    </p>
  )
}

/** A unit's state in a few words, for its row when it's closed. */
function unitStatusLine(
  phase: RunPhase,
  status: RunStatus,
  preflight: PreflightState,
  preflightStopped: boolean,
  note: string | undefined,
): { text: string; tone: "muted" | "success" | "warning" | "error" | "busy" } {
  if (preflight.kind === "running") return { text: "Checking…", tone: "busy" }
  switch (phase.kind) {
    case "planning":
      return { text: phase.step === "plan" ? "Planning…" : "Initializing…", tone: "busy" }
    case "applying": {
      const total = phase.plan.resources.length
      const finished = Object.values(phase.progress).filter((p) => p.progress === "done").length
      return { text: `Applying… ${finished} of ${total}`, tone: "busy" }
    }
    case "failed":
      return { text: phase.during === "apply" ? "Apply failed" : "Plan failed", tone: "error" }
    case "stopped":
      return { text: "Stopped", tone: "warning" }
    case "idle":
    case "planned":
    case "applied":
      break
  }
  if (note) return { text: "Needs review", tone: "warning" }
  if (preflightStopped) return { text: "Preflight stopped the plan", tone: "error" }
  if (status === "stale") return { text: "Plan is out of date", tone: "warning" }
  if (phase.kind === "applied" && status === "current") return { text: "Applied", tone: "success" }
  if (status === "current") return { text: "Up to date", tone: "success" }
  if (phase.kind === "planned" && status === "ready") {
    const counts = phase.plan.resources.reduce<Record<string, number>>(
      (acc, r) => ({ ...acc, [r.action]: (acc[r.action] ?? 0) + 1 }),
      {},
    )
    const changes = Object.entries(counts)
      .map(([action, n]) => `${n} to ${action}`)
      .join(", ")
    return {
      text: changes,
      tone: "muted",
    }
  }
  return { text: "Not planned", tone: "muted" }
}

const TONE_CLASS = {
  muted: "text-muted-foreground",
  busy: "text-foreground",
  success: "text-success",
  warning: "text-warning-foreground",
  error: "text-destructive",
} as const

interface StackUnitRunProps {
  blockId: string
  worktreePath: string
  stack: string
  unit: StackUnit
  auth: readonly BoundBlock[]
  simulating: boolean
  /** Whether another unit is running, or the stack is applying, so this one can't start. */
  othersBusy: boolean
  /** The units it depends on that aren't applied yet. */
  waitsOn: readonly string[]
  /** Why the stack's apply stopped at this unit. */
  note?: string | undefined
  /** Gives the stack block the unit's controls; the function it returns takes them back. */
  register: (name: string, controls: UnitControls) => () => void
  onSummary: (summary: UnitSummary) => void
  onPlanned: (outputs: readonly ModuleOutputValue[]) => void
  onApplied: (outputs: readonly ModuleOutputValue[]) => void
}

/**
 * One unit of the stack: a row with its steps and where it is, which opens to
 * its preflight, plan, apply and logs. It opens itself when it needs you.
 */
function StackUnitRun({
  blockId,
  worktreePath,
  stack,
  unit,
  auth,
  simulating,
  othersBusy,
  waitsOn,
  note,
  register,
  onSummary,
  onPlanned,
  onApplied,
}: StackUnitRunProps) {
  const unitRun = useUnitRun(blockId, worktreePath, { stack, unit: unit.name }, auth, simulating)
  const { run, preflight, moduleOutputs } = unitRun
  const { phase } = run.state
  const isBusy = running(phase) || preflight.state.kind === "running"
  const preflightStopped =
    preflight.state.kind !== "idle" &&
    preflight.state.kind !== "running" &&
    verdictOf(preflight.state) !== "go"

  // Closed until you open it, or until it needs you: a failure, a stopped
  // preflight, or a plan to review before the stack can go on.
  const needsYou = note !== undefined || phase.kind === "failed" || preflightStopped
  const [open, setOpen] = useState(false)
  const [opened, setOpened] = useState(false)
  if (needsYou && !opened) {
    setOpened(true)
    setOpen(true)
  }
  if (!needsYou && opened) setOpened(false)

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

  const step = preflightStep(preflight.state)
  const line = unitStatusLine(phase, run.status, preflight.state, preflightStopped, note)
  const bodyId = `${blockId}-${unit.name.replace(/\//g, "-")}-detail`

  return (
    <li className="rounded-md border border-border bg-card" data-testid={`unit-${unit.name}`}>
      {/* The whole row opens the unit; its name is the button, for the keyboard. */}
      <div
        className="flex w-full cursor-pointer flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3"
        onClick={() => setOpen((o) => !o)}
      >
        <button
          type="button"
          className="flex min-w-0 cursor-pointer items-center gap-2 text-left"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={(e) => {
            e.stopPropagation()
            setOpen((o) => !o)
          }}
        >
          <ChevronRight
            className={`size-4 shrink-0 text-muted-foreground transition-transform ${open ? "rotate-90" : ""}`}
          />
          {/* A box for each unit, as the stack has its layers. */}
          <span
            className="flex size-[22px] shrink-0 items-center justify-center rounded-md border border-border bg-muted"
            aria-hidden
          >
            <Box className="size-3.5 text-muted-foreground" />
          </span>
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
            <span className="font-mono text-sm font-semibold text-foreground">{unit.name}</span>
          </span>
        </button>
        <span className="ml-auto flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
          <StepBar phase={phase} preflight={step} />
          <span
            className={`flex items-center gap-1 text-xs ${TONE_CLASS[line.tone]}`}
            data-testid={`unit-status-${unit.name}`}
          >
            {line.tone === "busy" && <Loader2 className="size-3.5 animate-spin" />}
            {line.tone === "success" && <Check className="size-3.5" />}
            {line.text}
          </span>
        </span>
      </div>
      {open && (
        <div id={bodyId} className="space-y-3 border-t border-border px-4 py-4">
          {note && (
            <Finding tone="warning" title="Review this unit">
              {note}
            </Finding>
          )}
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
            preflightStep={step}
            applyLabel={`Apply ${unit.name}`}
            holding={preflight.state.kind === "running" || othersBusy}
            preflightStopped={preflightStopped}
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
        </div>
      )}
    </li>
  )
}
