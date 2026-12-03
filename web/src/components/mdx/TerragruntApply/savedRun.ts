/**
 * What a <TerragruntApply> block keeps in the session's history, so a resumed
 * session shows what it had applied and hands blocks below its outputs again.
 *
 * Only a run that left the infrastructure matching the unit is kept: an apply,
 * or a plan that changes nothing. A plan with changes is not, since applying
 * it in a later session would apply what was reviewed against an older state;
 * a resumed block plans again instead.
 */
import { z } from "zod"
import { planChanges, type ModuleOutputValue } from "../../../../../src/domain/terragrunt/run"
import type { LogLine, RunPhase, RunState } from "./runMachine"

/** The most log lines kept with a run, the newest. */
const MAX_SAVED_LOG_LINES = 300

const OutputSchema = z.object({ name: z.string(), value: z.string(), sensitive: z.boolean() })
// The resources are shown as they were; only what the block reads them by is checked.
const ResourceSchema = z.looseObject({ address: z.string(), action: z.string() })

const SavedUnitRunSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }),
  z.object({
    kind: z.literal("planned"),
    inputs: z.string(),
    plan: z.object({
      resources: z.array(ResourceSchema).length(0),
      outputs: z.array(OutputSchema),
    }),
    log: z.array(z.looseObject({ line: z.string(), at: z.string() })),
  }),
  z.object({
    kind: z.literal("applied"),
    inputs: z.string(),
    plan: z.object({
      resources: z.array(ResourceSchema),
      outputs: z.array(OutputSchema).optional(),
    }),
    result: z.object({
      resources: z.array(z.looseObject({ address: z.string() })),
      outputs: z.array(OutputSchema),
    }),
    log: z.array(z.looseObject({ line: z.string(), at: z.string() })),
  }),
])

/** A run as the history keeps it: the phase that left the unit up to date, and its log. */
export type SavedUnitRun =
  | { readonly kind: "none" }
  | (Extract<RunPhase, { kind: "planned" | "applied" }> & { readonly log: readonly LogLine[] })

/** The event for a run's state: the run itself when it left the unit up to date, else none. */
export function savedUnitRun(state: RunState): SavedUnitRun {
  const { phase } = state
  const log = state.log.slice(-MAX_SAVED_LOG_LINES)
  if (phase.kind === "applied") return { ...phase, log }
  if (phase.kind === "planned" && !planChanges(phase.plan) && phase.plan.outputs) {
    return { ...phase, log }
  }
  return { kind: "none" }
}

/** The state a unit's run starts from, given its saved event; undefined when there's none to restore. */
export function restoreUnitRun(payload: unknown): RunState | undefined {
  const parsed = SavedUnitRunSchema.safeParse(payload)
  if (!parsed.success || parsed.data.kind === "none") return undefined
  const { log, ...phase } = parsed.data
  return { phase: phase as unknown as RunPhase, log: log as LogLine[] }
}

/** The outputs a restored run gives blocks below. */
export function restoredOutputs(
  state: RunState | undefined,
): readonly ModuleOutputValue[] | undefined {
  const phase = state?.phase
  if (phase?.kind === "applied") return phase.result.outputs
  if (phase?.kind === "planned") return phase.plan.outputs
  return undefined
}

const SavedStackSchema = z.object({
  units: z.array(z.object({ name: z.string(), dependencies: z.array(z.string()) })),
  removed: z.array(z.string()),
})

export type SavedStack = z.infer<typeof SavedStackSchema>

/** A stack's units, as it last listed them. */
export function restoreStack(payload: unknown): SavedStack | undefined {
  const parsed = SavedStackSchema.safeParse(payload)
  return parsed.success ? parsed.data : undefined
}

/** The history id of a stack's unit's run, beside the stack block's own. */
export const stackUnitHistoryId = (blockId: string, unit: string) => `${blockId}/${unit}`
