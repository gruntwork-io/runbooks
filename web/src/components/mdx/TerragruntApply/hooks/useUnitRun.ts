import { useState } from "react"
import { useAllOutputs, useRunbookContext } from "@/contexts/useRunbook"
import { useSimulation } from "@/contexts/useSimulation"
import { normalizeBlockId } from "@/lib/utils"
import { buildAuthEnvVars, buildGoogleAuthEnvVars } from "../../_shared/hooks/useScriptExecution"
import { authFacts, signedIn } from "../../_shared/lib/authFacts"
import { GITHUB_AUTH_ENV_VARS, GIT_AUTH_ENV_VARS } from "../../../../../../src/domain/exec/authEnv"
import { revealOutputs } from "../../../../../../src/domain/exec/outputValues"
import type { BoundBlock } from "../../../../../../src/domain/lookups/validate"
import type {
  ModuleOutputValue,
  PlannedResource,
} from "../../../../../../src/domain/terragrunt/run"
import type { TerragruntApplyRequest } from "../../../../../../electron/shared/channels"
import { usePreflight } from "./usePreflight"
import { useTerragruntRun } from "./useTerragruntRun"

/** What a block runs: a unit's folder, or a unit of a stack, each relative to the clone's root. */
export type UnitTarget =
  | { readonly path: string }
  | { readonly stack: string; readonly unit: string }

/** The env vars an auth block gives Terragrunt, or nothing until it's signed in. */
export function envOf(
  block: BoundBlock,
  allOutputs: ReturnType<typeof useAllOutputs>,
): Record<string, string> | undefined {
  const stored = allOutputs[normalizeBlockId(block.id)]?.values
  if (!stored) return undefined
  const values = revealOutputs(stored)
  switch (block.kind) {
    case "AwsAuth":
      if (!signedIn("AwsAuth", values)) return undefined
      // The session token is passed even empty, so one from another block in the session env never mixes in.
      return {
        AWS_ACCESS_KEY_ID: values.AWS_ACCESS_KEY_ID ?? "",
        AWS_SECRET_ACCESS_KEY: values.AWS_SECRET_ACCESS_KEY ?? "",
        AWS_REGION: values.AWS_REGION ?? "",
        AWS_SESSION_TOKEN: values.AWS_SESSION_TOKEN ?? "",
      }
    case "GoogleAuth":
      return signedIn("GoogleAuth", values)
        ? buildGoogleAuthEnvVars(block.id, allOutputs)
        : undefined
    case "GitHubAuth":
      return buildAuthEnvVars(block.id, allOutputs, GITHUB_AUTH_ENV_VARS)
    default:
      return buildAuthEnvVars(block.id, allOutputs, GIT_AUTH_ENV_VARS)
  }
}

/** Who an auth block is signed in as, in words. */
export function callerOf(block: BoundBlock, allOutputs: ReturnType<typeof useAllOutputs>): string {
  const values = revealOutputs(allOutputs[normalizeBlockId(block.id)]?.values ?? {})
  if (block.kind === "AwsAuth") {
    const facts = authFacts("AwsAuth", values)
    return `AWS account ${facts.accountId || "unknown"}${facts.region ? ` in ${facts.region}` : ""}`
  }
  if (block.kind === "GoogleAuth") {
    const facts = authFacts("GoogleAuth", values)
    return `Google as ${facts.email || "an unknown account"}${facts.project ? `, project ${facts.project}` : ""}`
  }
  const user = values.GITHUB_USER || values.GITLAB_USER
  return user ? `${block.kind.replace("Auth", "")} as ${user}` : block.kind.replace("Auth", "")
}

/** In simulation mode, every block's inputs, by block id, for the simulated unit to read. */
export function simulatedBlockInputs(
  blockInputs: ReturnType<typeof useRunbookContext>["blockInputs"],
): Record<string, Record<string, unknown>> {
  return Object.fromEntries(
    Object.entries(blockInputs).map(([blockId, { values }]) => [blockId, values]),
  )
}

/** The env vars the auth blocks give Terragrunt, and the blocks that aren't signed in. */
export function useAuthEnv(auth: readonly BoundBlock[], simulating: boolean) {
  const allOutputs = useAllOutputs()
  const envs = auth.map((block) => ({ block, env: envOf(block, allOutputs) }))
  // simulation.yml answers for the units, so nobody needs to sign in.
  const signedOut = simulating ? [] : envs.filter((entry) => !entry.env).map((entry) => entry.block)
  const env = Object.assign({}, ...envs.map((entry) => entry.env ?? {})) as Record<string, string>
  return { envs, signedOut, env, allOutputs }
}

/** What a unit's plan changes, and its outputs when it changes nothing. */
export interface UnitPlan {
  readonly changes: readonly Pick<PlannedResource, "address" | "action">[]
  readonly outputs?: readonly ModuleOutputValue[]
}

/**
 * One unit's preflight, plan and apply, through the auth blocks `auth`
 * lists: the block's unit, or one unit of the stack it runs.
 */
export function useUnitRun(
  blockId: string,
  worktreePath: string,
  target: UnitTarget,
  auth: readonly BoundBlock[],
  simulating: boolean,
) {
  const { blockInputs } = useRunbookContext()
  const { envs, signedOut, env, allOutputs } = useAuthEnv(auth, simulating)
  const request: TerragruntApplyRequest = {
    blockId,
    worktreePath,
    ...target,
    env,
    ...(simulating ? { blockInputs: simulatedBlockInputs(blockInputs) } : {}),
  }
  const where = "path" in target ? target.path : `${target.stack}\0${target.unit}`
  const simulation = useSimulation().state
  // A plan from another scenario isn't this one's to apply.
  const scenario = simulation.enabled ? (simulation.active ?? "") : ""
  const run = useTerragruntRun(request, `${worktreePath}\0${where}\0${scenario}`)
  const preflight = usePreflight(request, auth, simulating)
  const readOutputs = preflight.state.kind === "ready" ? preflight.state.module?.outputs : undefined
  // The last preflight's, so the outputs keep their labels while a new one runs.
  const [moduleOutputs, setModuleOutputs] = useState(readOutputs)
  if (readOutputs && readOutputs !== moduleOutputs) setModuleOutputs(readOutputs)

  /**
   * Runs the preflight, then the plan when it lets the plan go. The unit's
   * outputs, when the plan changes nothing, so the state already has them.
   */
  const plan = async (): Promise<UnitPlan | undefined> => {
    if ((await preflight.run()) !== "go") return undefined
    const result = await run.plan()
    if (!result) return undefined
    const changes = result.resources.map((r) => ({ address: r.address, action: r.action }))
    return result.outputs ? { changes, outputs: result.outputs } : { changes }
  }

  /** Applies the plan; the unit's outputs once it's applied. */
  const apply = async (): Promise<readonly ModuleOutputValue[] | undefined> =>
    (await run.apply())?.outputs

  return { request, envs, signedOut, run, preflight, moduleOutputs, plan, apply, allOutputs }
}
