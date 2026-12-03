import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { useRunbookContext } from "@/contexts/useRunbook"
import { useAgentBlock } from "@/contexts/useAgentBridge"
import {
  useComponentIdRegistry,
  usePageBlocks,
  type BlockComponentType,
} from "@/contexts/ComponentIdRegistry"
import { useGitWorkTree } from "@/contexts/useGitWorkTree"
import { useSimulation } from "@/contexts/useSimulation"
import { simulatesUnit } from "@/contexts/simulates"
import { useTheme } from "@/contexts/useTheme"
import { normalizeBlockId } from "@/lib/utils"
import { sensitiveOutput } from "@/lib/outputValues"
import { resolveTemplateReferences } from "@/lib/templateUtils"
import {
  extractTemplateDependenciesFromString,
  requireAllOutputs,
} from "@/lib/extractTemplateDependencies"
import type { AppError } from "@/types/error"
import terragruntLogo from "@/assets/terragrunt-logo.svg"
import terragruntLogoLight from "@/assets/terragrunt-logo-light.svg"
import { BlockIdLabel } from "../_shared/components/BlockIdLabel"
import { BlockLink } from "../_shared/components/BlockLink"
import { DuplicateIdError } from "../_shared/components/DuplicateIdError"
import { ErrorDisplay } from "../_shared/components/ErrorDisplay"
import { InlineMarkdown } from "../_shared/components/InlineMarkdown"
import { ProgressStep } from "../_shared/components/ProgressStep"
import { UnmetDependenciesWarning } from "../_shared/components/UnmetDependenciesWarning"
import { useTemplateDependencies } from "../_shared/hooks/useTemplateDependencies"
import type { ModuleOutputValue } from "../../../../../src/domain/terragrunt/run"
import type { BoundBlock } from "../../../../../src/domain/lookups/validate"
import { PlanAndApply } from "./components/PlanAndApply"
import { Preflight, RemovedUnits, Waiting } from "./components/Findings"
import { RunsAs, WhatItRuns } from "./components/WhatItRuns"
import { StackRun } from "./components/StackRun"
import { useUnitRun, type UnitTarget } from "./hooks/useUnitRun"
import { running } from "./runMachine"
import { restoredOutputs } from "./savedRun"
import { preflightStep, verdictOf } from "./preflight"

/**
 * TerragruntApply block: plans and applies one Terragrunt unit in the
 * repository a <GitClone> block cloned, whoever wrote it: a <TfModule> block,
 * a <Template> block, or a person. The unit is a folder (`path`), or a unit of
 * a stack (`stack` and `unit`). With `stack` alone, it runs every unit of the
 * stack, in the order they apply.
 *
 * Plan first runs a preflight: the tools on the PATH, that the clone's
 * changes are pushed, and the checks the unit's module lists under
 * `preflight`, through the auth blocks `auth` lists. Then it shows the plan
 * resource by resource, applies it, and publishes the unit's outputs as the
 * block's outputs.
 *
 * @param props.id - Unique identifier for this block (required)
 * @param props.path - The unit's folder, relative to the clone's root; a template, such as `{{ .outputs.group.CODE_PATH }}`. Set this or `stack`
 * @param props.stack - The folder that holds a terragrunt.stack.hcl, relative to the clone's root; a template
 * @param props.unit - The unit of `stack` to run, by its path in the stack, such as `account/budget`; without it the block runs every unit
 * @param props.gitCloneId - The <GitClone> block whose clone holds the unit, needed only when the runbook has more than one
 * @param props.auth - The auth blocks Terragrunt runs with, at most one of each kind, such as `["prod", "workspace"]`
 * @param props.title - The block's title; "Apply with Terragrunt" by default
 * @param props.description - Text under the title
 */
interface TerragruntApplyProps {
  id: string
  path?: string
  stack?: string
  unit?: string
  gitCloneId?: string
  auth?: string[]
  title?: string
  description?: string
}

/** The kinds of block `auth` can list, each giving Terragrunt its credentials. */
const AUTH_KINDS: readonly BlockComponentType[] = [
  "AwsAuth",
  "GoogleAuth",
  "GitHubAuth",
  "GitLabAuth",
  "GitAuth",
]

const NO_AUTH: string[] = []

const BLOCK_CLASS =
  "runbook-block relative mb-4 scroll-mt-4 rounded-lg border border-border bg-muted p-6 shadow-sm"

const configError = (message: string, details: string): AppError => ({ message, details })

/** What's wrong with the block's own props, before looking at the page. */
function propsError(
  id: string,
  { path, stack, unit }: Pick<TerragruntApplyProps, "path" | "stack" | "unit">,
  auth: unknown,
): AppError | null {
  if (!id) {
    return configError(
      "The <TerragruntApply> block requires a non-empty 'id' prop.",
      "Please provide a unique 'id' for this block.",
    )
  }
  if (path && stack) {
    return configError(
      "The <TerragruntApply> block takes 'path' or 'stack', not both.",
      "Set 'path' to a unit's folder, or 'stack' to the folder with a terragrunt.stack.hcl, and 'unit' to one of its units.",
    )
  }
  if (!path && !stack) {
    return configError(
      "The <TerragruntApply> block requires a 'path' or a 'stack' prop.",
      "Set 'path' to the unit's folder, relative to the clone's root, such as path=\"{{ .outputs.group.CODE_PATH }}\". For a unit of a stack, set 'stack' to the stack's folder and 'unit' to the unit's path in it.",
    )
  }
  if (unit && !stack) {
    return configError(
      "The <TerragruntApply> block's 'unit' prop needs a 'stack' prop.",
      "Set 'stack' to the folder with the terragrunt.stack.hcl that generates the unit.",
    )
  }
  if (!Array.isArray(auth) || auth.some((entry) => typeof entry !== "string")) {
    return configError(
      "The <TerragruntApply> block's 'auth' prop must be a list of auth block ids.",
      'For example, auth={["prod", "workspace"]}.',
    )
  }
  return null
}

/** The auth blocks `auth` names, or what's wrong with the list, once blocks have registered. */
function useAuthBlocks(auth: readonly string[]): { blocks: BoundBlock[]; error: AppError | null } {
  const { blockOf, registered } = usePageBlocks()
  if (!registered) return { blocks: [], error: null }
  const blocks: BoundBlock[] = []
  for (const blockId of auth) {
    const block = blockOf(blockId)
    if (!block || !AUTH_KINDS.includes(block.kind)) {
      return {
        blocks,
        error: configError(
          `The <TerragruntApply> block's auth prop names "${blockId}", which isn't an auth block in this runbook.`,
          `List the ids of auth blocks, such as an <AwsAuth> or <GoogleAuth> block, at most one of each kind.`,
        ),
      }
    }
    const twin = blocks.find((other) => other.kind === block.kind)
    if (twin) {
      return {
        blocks,
        error: configError(
          `The <TerragruntApply> block's auth prop names two ${block.kind} blocks, "${twin.id}" and "${blockId}".`,
          "Terragrunt runs with one set of credentials of each kind, so list at most one block of each kind.",
        ),
      }
    }
    blocks.push({ id: block.id, kind: block.kind, scopes: block.scopes })
  }
  return { blocks, error: null }
}

/** The <GitClone> block whose clone holds the unit, or what's wrong with the runbook's clones. */
function useCloneId(gitCloneId: string | undefined): { cloneId?: string; error: AppError | null } {
  const { blockOf, blocksOf, registered } = usePageBlocks()
  if (!registered) return { error: null }
  if (gitCloneId) {
    if (blockOf(gitCloneId)?.kind !== "GitClone") {
      return {
        error: configError(
          `The <TerragruntApply> block's gitCloneId names "${gitCloneId}", which isn't a <GitClone> block in this runbook.`,
          "Set gitCloneId to the id of the <GitClone> block whose clone holds the unit.",
        ),
      }
    }
    return { cloneId: gitCloneId, error: null }
  }
  const clones = blocksOf("GitClone")
  if (clones.length === 0) {
    return {
      error: configError(
        "The <TerragruntApply> block needs a <GitClone> block in the runbook.",
        "It applies a unit in the repository a <GitClone> block clones. Add one above it.",
      ),
    }
  }
  if (clones.length > 1) {
    return {
      error: configError(
        `The runbook has ${clones.length} <GitClone> blocks, so the <TerragruntApply> block needs a gitCloneId.`,
        `Set gitCloneId to the one whose clone holds the unit: ${clones.map((clone) => `"${clone.id}"`).join(", ")}.`,
      ),
    }
  }
  return { cloneId: clones[0]!.id, error: null }
}

function TerragruntApply({
  id,
  path = "",
  stack = "",
  unit = "",
  gitCloneId,
  auth = NO_AUTH,
  title = "Apply with Terragrunt",
  description,
}: TerragruntApplyProps) {
  const validationError = propsError(id, { path, stack, unit }, auth)
  const blockRef = useRef<HTMLDivElement>(null)
  const { isDuplicate, isNormalizedCollision, collidingId } = useComponentIdRegistry(
    id,
    "TerragruntApply",
    blockRef,
  )
  const authList = Array.isArray(auth) ? auth : NO_AUTH
  const authBlocks = useAuthBlocks(authList)
  const clone = useCloneId(gitCloneId)
  const simulation = useSimulation().state
  const simulating = simulatesUnit(simulation, id)
  const { workTrees } = useGitWorkTree()
  const workTree = clone.cloneId
    ? workTrees.find((tree) => normalizeBlockId(tree.id) === normalizeBlockId(clone.cloneId!))
    : undefined

  // The props wait on every output they read, such as the <TfModule> block's CODE_PATH.
  const deps = useMemo(
    () => requireAllOutputs(extractTemplateDependenciesFromString(`${path}\n${stack}\n${unit}`)),
    [path, stack, unit],
  )
  const { unmetInputDeps, unmetOutputDeps, hasAllDependencies, inputs, outputs } =
    useTemplateDependencies(deps)
  const resolved = useMemo(() => {
    const fill = (text: string) => resolveTemplateReferences(text, { inputs, outputs })
    return { path: fill(path), stack: fill(stack), unit: fill(unit) }
  }, [path, stack, unit, inputs, outputs])

  if (isDuplicate) {
    return (
      <DuplicateIdError
        id={id}
        isNormalizedCollision={isNormalizedCollision}
        collidingId={collidingId}
      />
    )
  }
  const error = validationError ?? clone.error ?? authBlocks.error
  if (error) return <ErrorDisplay error={error} />

  const header = <BlockHeader id={id} title={title} description={description} />
  const waiting = (children: ReactNode) => (
    <div ref={blockRef} data-testid={id} className={BLOCK_CLASS}>
      <ProgressStep done={false} />
      {header}
      {children}
    </div>
  )

  if (!hasAllDependencies) {
    return waiting(
      <UnmetDependenciesWarning
        blockType="terragrunt-apply"
        unmetInputDeps={unmetInputDeps}
        unmetOutputDeps={unmetOutputDeps}
      />,
    )
  }
  // A simulated unit runs nowhere, so it needs no clone.
  if (!simulating && (!clone.cloneId || !workTree)) {
    return waiting(
      <Waiting>
        Clone the repository in the{" "}
        {clone.cloneId ? <BlockLink blockId={clone.cloneId} /> : "GitClone"} block above.
      </Waiting>,
    )
  }

  return (
    <div ref={blockRef} data-testid={id}>
      {resolved.stack && !resolved.unit ? (
        <StackRun
          id={id}
          header={header}
          worktreePath={workTree?.localPath ?? ""}
          stack={resolved.stack}
          auth={authBlocks.blocks}
          simulating={simulating}
        />
      ) : (
        <Runner
          id={id}
          header={header}
          worktreePath={workTree?.localPath ?? ""}
          simulating={simulating}
          target={
            resolved.stack
              ? { stack: resolved.stack, unit: resolved.unit }
              : { path: resolved.path }
          }
          auth={authBlocks.blocks}
        />
      )}
    </div>
  )
}

interface RunnerProps {
  id: string
  header: ReactNode
  worktreePath: string
  target: UnitTarget
  auth: readonly BoundBlock[]
  /** simulation.yml answers for the unit, so nobody needs to sign in. */
  simulating: boolean
}

/** The preflight, the plan and the apply, once the block knows its unit and clone. */
function Runner({ id, header, worktreePath, target, auth, simulating }: RunnerProps) {
  const { registerOutputs } = useRunbookContext()
  const unitRun = useUnitRun(id, worktreePath, target, auth, simulating)
  const simulation = useSimulation().state
  const realInSimulation = simulation.enabled && !simulating
  const { envs, signedOut, run, preflight, moduleOutputs, allOutputs } = unitRun

  const publish = (outputs: readonly ModuleOutputValue[]) =>
    registerOutputs(id, outputValues(outputs))

  // A resumed session's run hands blocks below its outputs again.
  const [restored] = useState(() => restoredOutputs(run.restored))
  useEffect(() => {
    if (restored) registerOutputs(id, outputValues(restored))
  }, [id, registerOutputs, restored])

  const plan = async () => {
    // A plan that changes nothing leaves the block done, so its outputs are the state's.
    const result = await unitRun.plan()
    if (result?.outputs) publish(result.outputs)
  }

  const apply = async () => {
    const outputs = await unitRun.apply()
    if (outputs) publish(outputs)
  }

  // What an AI agent sees of the block and does to it, through the app's MCP
  // server: the same plan, apply and stop as the block's buttons. An apply
  // changes infrastructure, so the window asks the person before it runs.
  const { phase } = run.state
  const planned = "plan" in phase ? phase.plan : undefined
  const busy = running(phase)
  const canApply = phase.kind === "planned" && run.status === "ready"
  useAgentBlock(id, {
    type: "TerragruntApply",
    status: () =>
      busy
        ? "running"
        : run.status === "current"
          ? "success"
          : run.status === "failed" || phase.kind === "failed"
            ? "fail"
            : "pending",
    blockedBy: () =>
      signedOut.length > 0
        ? [`Not signed in to ${signedOut.map((block) => `block "${block.id}"`).join(", ")}`]
        : [],
    detail: () => ({
      state: {
        unit: "path" in target ? target.path : `${target.stack}: ${target.unit}`,
        phase: phase.kind,
        stale: run.status === "stale" || undefined,
        changes: planned?.resources.map((resource) => ({
          address: resource.address,
          action: resource.action,
        })),
        error: phase.kind === "failed" ? phase.error : undefined,
      },
    }),
    actions: () => [
      {
        name: "plan",
        description: "Plan the unit, as the block's Plan button does, and show what would change.",
        changes: false,
        ...(signedOut.length > 0
          ? { unavailable: "Sign in with the block's auth blocks first." }
          : busy
            ? { unavailable: "A plan or apply is running." }
            : {}),
      },
      {
        name: "apply",
        description:
          "Apply the plan in state.changes, as the block's Apply button does. It changes real infrastructure.",
        changes: true,
        ...(canApply ? {} : { unavailable: "There is no current plan with changes to apply." }),
      },
      {
        name: "stop",
        description: "Stop the plan or apply that is running.",
        changes: false,
        ...(busy ? {} : { unavailable: "Nothing is running." }),
      },
    ],
    act: (action) => {
      switch (action) {
        case "plan":
          if (signedOut.length > 0 || busy) return { ok: false, reason: "The block can't plan now" }
          void plan()
          return { ok: true, note: "Planning; get_block shows the changes when it finishes." }
        case "apply":
          if (!canApply) return { ok: false, reason: "There is no current plan to apply" }
          void apply()
          return { ok: true, note: "Applying; get_block shows the result." }
        case "stop":
          if (!busy) return { ok: false, reason: "Nothing is running" }
          run.cancel()
          return { ok: true }
        default:
          return { ok: false, reason: `Unknown action "${action}"` }
      }
    },
  })

  return (
    <div className={BLOCK_CLASS}>
      <ProgressStep done={run.status === "current"} />
      {header}
      <WhatItRuns
        runsForReal={realInSimulation}
        rows={
          "path" in target
            ? [{ label: "Unit", value: target.path }]
            : [
                { label: "Stack", value: target.stack },
                { label: "Unit", value: target.unit },
              ]
        }
      >
        <RunsAs envs={envs} allOutputs={allOutputs} simulating={simulating} />
      </WhatItRuns>
      {preflight.state.kind === "ready" && preflight.state.removed && (
        <div className="mb-4">
          <RemovedUnits removed={preflight.state.removed} />
        </div>
      )}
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
        <PlanAndApply
          blockId={id}
          state={run.state}
          status={run.status}
          outputs={moduleOutputs ?? []}
          preflight={
            <Preflight
              state={preflight.state}
              // Only when nothing is running: a plan never starts beside another run.
              {...(running(run.state.phase) ? {} : { onPlanAnyway: () => void run.plan() })}
            />
          }
          preflightStep={preflightStep(preflight.state)}
          applyLabel={`Apply ${"path" in target ? (target.path.split("/").filter(Boolean).pop() ?? "") : target.unit}`.trim()}
          holding={preflight.state.kind === "running"}
          preflightStopped={preflight.state.kind !== "idle" && verdictOf(preflight.state) !== "go"}
          onPlan={() => void plan()}
          onApply={() => void apply()}
          onCancel={run.cancel}
        />
      )}
    </div>
  )
}

/** A unit's outputs, as a block publishes them. */
const outputValues = (outputs: readonly ModuleOutputValue[]) =>
  Object.fromEntries(outputs.map((o) => [o.name, o.sensitive ? sensitiveOutput(o.value) : o.value]))

/** The block's title, with Terragrunt's logo. */
function BlockHeader({
  id,
  title,
  description,
}: {
  id: string
  title: string
  description: string | undefined
}) {
  const { resolvedTheme } = useTheme()
  return (
    <>
      <div className="absolute right-3 top-2">
        <BlockIdLabel id={id} size="large" />
      </div>
      <div className="mb-5 flex items-start gap-3 pr-24">
        <div
          className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-border bg-card p-1.5"
          title="Terragrunt"
        >
          <img
            src={resolvedTheme === "dark" ? terragruntLogoLight : terragruntLogo}
            alt="Terragrunt"
            className="size-full object-contain"
          />
        </div>
        {/* As tall as the logo at least, so a title alone sits level with it. */}
        <div className="flex min-h-10 min-w-0 flex-col justify-center">
          <div className="text-lg font-semibold text-foreground">
            <InlineMarkdown>{title}</InlineMarkdown>
          </div>
          {description && (
            <div className="text-sm text-muted-foreground">
              <InlineMarkdown>{description}</InlineMarkdown>
            </div>
          )}
        </div>
      </div>
    </>
  )
}

TerragruntApply.displayName = "TerragruntApply"

export default TerragruntApply
