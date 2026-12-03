import { useState, type ReactNode } from "react"
import {
  Check,
  ChevronDown,
  Copy,
  ChevronRight,
  CircleDashed,
  ExternalLink,
  Loader2,
  Play,
  RotateCcw,
  Search,
  Square,
  X,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { useCopyToClipboard } from "@/hooks/useCopyToClipboard"
import type { TfModuleOutput } from "../../../../../../src/domain/tf-module/types"
import type {
  ModuleOutputValue,
  PropertyValue,
  ResourceAction,
  ResourceProgress,
} from "../../../../../../src/domain/terragrunt/run"
import type { RunPhase, RunState, RunStatus, RunStep } from "../runMachine"
import {
  filterRows,
  isUnknown,
  NO_FILTER,
  propertyRows,
  type PropertyFilter,
  type PropertyRow,
} from "../propertyRows"
import { LAYOUTS, PropertyView, type PropertyLayout } from "./PropertyViews"
import { RunLog } from "./RunLog"

const ACTIONS: Record<ResourceAction, { label: string; className: string }> = {
  create: { label: "create", className: "bg-success/15 text-success" },
  update: { label: "update", className: "bg-warning-muted text-warning-foreground" },
  replace: { label: "replace", className: "bg-warning-muted text-warning-foreground" },
  delete: { label: "delete", className: "bg-destructive/10 text-destructive" },
}

const STEPS: { step: RunStep; label: string }[] = [
  { step: "init", label: "Init" },
  { step: "plan", label: "Plan" },
  { step: "apply", label: "Apply" },
  { step: "read", label: "Outputs" },
]

/** How many of Init, Plan, Apply, and reading the outputs the run has finished. */
function stepsDone(phase: RunPhase): number {
  const at = (step: RunStep | undefined, fallback: number) => {
    const index = STEPS.findIndex((s) => s.step === step)
    return index === -1 ? fallback : index
  }
  switch (phase.kind) {
    case "idle":
      return 0
    case "planning":
      return at(phase.step, 0)
    case "planned":
      return 2
    case "applying":
      return at(phase.step, 2)
    case "applied":
      return STEPS.length
    case "stopped":
    case "failed":
      return phase.during === "apply" ? at(phase.step, 2) : at(phase.step, 0)
  }
}

/** Where the run is along Init, Plan, Apply, and reading the outputs. */
export function StepRail({ phase }: { phase: RunPhase }) {
  const reached = stepsDone(phase)
  const running = phase.kind === "planning" || phase.kind === "applying"
  const ended = phase.kind === "failed" || phase.kind === "stopped"
  return (
    <ol className="flex flex-wrap items-center gap-1.5 text-xs" aria-label="Steps">
      {STEPS.map(({ step, label }, i) => {
        const done = i < reached
        const current = i === reached && running
        const failed = ended && i === reached
        return (
          <li key={step} className="flex items-center gap-1.5">
            {i > 0 && <span className="h-px w-4 bg-border" />}
            <span
              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 ${
                failed
                  ? phase.kind === "failed"
                    ? "border-destructive/40 text-destructive"
                    : "border-warning/40 text-warning-foreground"
                  : done
                    ? "border-success/40 text-success"
                    : current
                      ? "border-primary/40 text-foreground"
                      : "border-border text-muted-foreground"
              }`}
            >
              {failed ? (
                phase.kind === "failed" ? (
                  <X className="size-3" />
                ) : (
                  <Square className="size-3" />
                )
              ) : done ? (
                <Check className="size-3" />
              ) : current ? (
                <Loader2 className="size-3 animate-spin" />
              ) : null}
              {label}
            </span>
          </li>
        )
      })}
    </ol>
  )
}

function ProgressIcon({ progress }: { progress: ResourceProgress | undefined }) {
  switch (progress) {
    case "working":
      return <Loader2 className="size-4 animate-spin text-primary" aria-label="Working" />
    case "done":
      return <Check className="size-4 text-success" aria-label="Done" />
    case "failed":
      return <X className="size-4 text-destructive" aria-label="Failed" />
    case "waiting":
      return <CircleDashed className="size-4 text-muted-foreground" aria-label="Waiting" />
    case undefined:
      return null
  }
}

interface Resource {
  address: string
  action?: ResourceAction | undefined
  properties: Readonly<Record<string, PropertyValue>>
  before?: Readonly<Record<string, PropertyValue>> | undefined
}

/**
 * A resource's address split in two: the module path and type, which repeat
 * from row to row, and the name, which tells the rows apart.
 */
export function splitAddress(address: string): { prefix: string; name: string } {
  const match = /^((?:module\.[^.[]+(?:\[[^\]]*\])?\.)*(?:data\.)?[\w-]+\.)(.+)$/.exec(address)
  return match ? { prefix: match[1]!, name: match[2]! } : { prefix: "", name: address }
}

interface ResourceRowProps extends Resource {
  progress?: { progress: ResourceProgress; elapsed?: number } | undefined
  /** The rows the filter keeps. */
  rows: readonly PropertyRow[]
  layout: PropertyLayout
  /** Opened by a search that matched it. */
  found: boolean
}

/** A resource, which opens to show its properties. */
function ResourceRow({
  address,
  action,
  progress,
  properties,
  before,
  rows,
  layout,
  found,
}: ResourceRowProps) {
  const [toggled, setToggled] = useState<boolean | undefined>(undefined)
  const open = toggled ?? found
  const setOpen = (f: (o: boolean) => boolean) => setToggled(f(open))
  const { prefix, name } = splitAddress(address)
  return (
    <li>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-muted/50"
      >
        {open ? (
          <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
        )}
        <ProgressIcon progress={progress?.progress} />
        <span className="min-w-0 flex-1 truncate font-mono text-[13px]" title={address}>
          <span className="text-muted-foreground">{prefix}</span>
          <span className="text-foreground">{name}</span>
        </span>
        {progress?.elapsed !== undefined && progress.progress !== "waiting" && (
          <span className="text-xs text-muted-foreground">{Math.round(progress.elapsed)}s</span>
        )}
        {action && (
          <span
            className={`rounded px-1.5 py-0.5 text-xs font-medium ${ACTIONS[action].className}`}
          >
            {ACTIONS[action].label}
          </span>
        )}
      </button>
      {open && (
        <div className="border-t border-border bg-card px-4 py-3">
          <PropertyView
            layout={layout}
            rows={rows}
            after={properties}
            before={before}
            action={action}
          />
        </div>
      )}
    </li>
  )
}

/** Narrows the resources' properties, and picks how they're laid out. */
function PropertyToolbar({
  filter,
  onFilter,
  layout,
  onLayout,
  canHideUnknown,
  canShowChanged,
}: {
  filter: PropertyFilter
  onFilter: (filter: PropertyFilter) => void
  layout: PropertyLayout
  onLayout: (layout: PropertyLayout) => void
  canHideUnknown: boolean
  canShowChanged: boolean
}) {
  const chip = (pressed: boolean) =>
    `rounded-full border px-2 py-0.5 text-xs ${
      pressed
        ? "border-primary/50 bg-primary/10 text-foreground"
        : "border-border text-muted-foreground hover:text-foreground"
    }`
  return (
    <div className="flex flex-wrap items-center gap-2">
      <label className="relative">
        <span className="sr-only">Filter properties</span>
        <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <input
          type="search"
          value={filter.query}
          onChange={(e) => onFilter({ ...filter, query: e.target.value })}
          placeholder="Filter properties"
          className="h-7 w-44 rounded-md border border-border bg-background pl-7 pr-2 text-xs outline-none focus:border-primary"
        />
      </label>
      {canHideUnknown && (
        <button
          type="button"
          aria-pressed={filter.hideUnknown}
          className={chip(filter.hideUnknown)}
          onClick={() => onFilter({ ...filter, hideUnknown: !filter.hideUnknown })}
        >
          Only known
        </button>
      )}
      {canShowChanged && (
        <button
          type="button"
          aria-pressed={filter.onlyChanged}
          className={chip(filter.onlyChanged)}
          onClick={() => onFilter({ ...filter, onlyChanged: !filter.onlyChanged })}
        >
          Only changed
        </button>
      )}
      <div
        role="radiogroup"
        aria-label="Layout"
        className="inline-flex rounded-md border border-border p-0.5 text-xs"
      >
        {LAYOUTS.map((option) => (
          <button
            key={option.layout}
            type="button"
            role="radio"
            aria-checked={layout === option.layout}
            onClick={() => onLayout(option.layout)}
            className={`rounded px-2 py-0.5 ${
              layout === option.layout
                ? "bg-muted font-medium text-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  )
}

/**
 * The resources, each with the rows the filter keeps. A search shows only the
 * resources it matches, opened.
 */
function ResourceList({
  resources,
  filter,
  layout,
  progress,
}: {
  resources: readonly Resource[]
  filter: PropertyFilter
  layout: PropertyLayout
  progress: (address: string) => ResourceRowProps["progress"]
}) {
  const searching = filter.query.trim() !== ""
  const shown = resources
    .map((r) => ({ r, rows: filterRows(propertyRows(r.properties, r.before), filter, r.address) }))
    .filter(({ rows }) => !searching || rows.length > 0)
  if (shown.length === 0) {
    return <p className="text-sm text-muted-foreground">No resources match.</p>
  }
  return (
    <ul className="m-0 list-none divide-y divide-border overflow-hidden rounded-md border border-border p-0">
      {shown.map(({ r, rows }) => (
        <ResourceRow
          key={r.address}
          {...r}
          progress={progress(r.address)}
          rows={rows}
          layout={layout}
          found={searching}
        />
      ))}
    </ul>
  )
}

/** A part of the result: a heading, with its count and controls beside it, over its content. */
function Section({
  title,
  count,
  aside,
  children,
}: {
  title: string
  count?: number | undefined
  aside?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h4 className="m-0 text-sm font-semibold text-foreground">
          {title}
          {count !== undefined && (
            <span className="ml-1.5 font-normal text-muted-foreground">{count}</span>
          )}
        </h4>
        {aside && <div className="ml-auto">{aside}</div>}
      </div>
      {children}
    </section>
  )
}

function CopyValue({ text }: { text: string }) {
  const { didCopy, copy } = useCopyToClipboard()
  return (
    <button
      type="button"
      aria-label="Copy value"
      onClick={() => void copy(text)}
      className="text-muted-foreground hover:text-foreground"
    >
      {didCopy ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
    </button>
  )
}

const isWebLink = (value: string) => /^https:\/\/\S+$/.test(value)

/** An output the module has for the runbook rather than for its callers, such as a console link. */
const isRunbookOutput = (name: string) => name.startsWith("runbooks_")

/** The runbook's outputs: links as buttons, and anything else as a labeled value. */
function RunbookOutputs({
  outputs,
  meta,
}: {
  outputs: readonly ModuleOutputValue[]
  meta: readonly TfModuleOutput[]
}) {
  if (outputs.length === 0) return null
  return (
    <div className="flex flex-wrap items-center gap-2">
      {outputs.map((output) => {
        const info = meta.find((m) => m.name === output.name)
        const label = info?.label ?? output.name
        if (!output.sensitive && isWebLink(output.value)) {
          return (
            <Button key={output.name} asChild variant="outline" size="sm">
              <a href={output.value} target="_blank" rel="noreferrer" title={label}>
                {info?.link ?? label}
                <ExternalLink className="ml-1 size-3.5" />
              </a>
            </Button>
          )
        }
        return (
          <span
            key={output.name}
            className="inline-flex items-center gap-2 rounded-md border border-border px-2.5 py-1 text-sm"
          >
            <span className="text-muted-foreground">{label}</span>
            <span className="font-mono">{output.sensitive ? "••••••••" : output.value}</span>
            {!output.sensitive && <CopyValue text={output.value} />}
          </span>
        )
      })}
    </div>
  )
}

/**
 * The unit's outputs, in the order its module declares them: the runbook's
 * own first, then a table of the rest, each value a link where it's a web
 * address.
 */
export function OutputList({
  outputs: given,
  meta,
  bare = false,
}: {
  outputs: readonly ModuleOutputValue[]
  meta: readonly TfModuleOutput[]
  /** Just the rows, without the heading and border, for a table that holds several lists. */
  bare?: boolean
}) {
  const [revealed, setRevealed] = useState<Set<string>>(() => new Set())
  if (given.length === 0) return null
  const rank = (name: string) => {
    const i = meta.findIndex((m) => m.name === name)
    return i === -1 ? meta.length : i
  }
  const all = [...given].sort((a, b) => rank(a.name) - rank(b.name))
  const outputs = all.filter((o) => !isRunbookOutput(o.name))
  const list = (
    <>
      <RunbookOutputs outputs={all.filter((o) => isRunbookOutput(o.name))} meta={meta} />
      {outputs.length > 0 && (
        <dl
          className={`m-0 divide-y divide-border bg-card ${bare ? "" : "rounded-md border border-border"}`}
        >
          {outputs.map((output) => {
            const info = meta.find((m) => m.name === output.name)
            const hidden = output.sensitive && !revealed.has(output.name)
            let value: ReactNode = (
              <span className="break-all font-mono text-[13px] font-medium text-foreground">
                {output.value}
              </span>
            )
            if (hidden)
              value = <span className="font-mono text-sm text-muted-foreground">••••••••</span>
            else if (isWebLink(output.value)) {
              value = (
                <a
                  href={output.value}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
                >
                  {info?.link ?? output.value}
                  <ExternalLink className="size-3.5" />
                </a>
              )
            }
            return (
              <div
                key={output.name}
                className="flex flex-wrap items-center gap-x-4 gap-y-0.5 px-3 py-2.5"
              >
                {/* The output's name, which later blocks use, is a hover away. */}
                <dt
                  className="w-36 shrink-0 text-sm text-muted-foreground"
                  title={info?.label ? output.name : undefined}
                >
                  {info?.label ?? <span className="font-mono text-[13px]">{output.name}</span>}
                </dt>
                <dd className="flex min-w-0 flex-1 items-center gap-2">
                  {value}
                  {output.sensitive && (
                    <button
                      type="button"
                      className="text-xs text-muted-foreground hover:text-foreground"
                      onClick={() =>
                        setRevealed((r) => {
                          const next = new Set(r)
                          if (next.has(output.name)) next.delete(output.name)
                          else next.add(output.name)
                          return next
                        })
                      }
                    >
                      {hidden ? "Show" : "Hide"}
                    </button>
                  )}
                  {!hidden && <CopyValue text={output.value} />}
                </dd>
              </div>
            )
          })}
        </dl>
      )}
    </>
  )
  return bare ? list : <Section title="Outputs">{list}</Section>
}

interface PlanAndApplyProps {
  /** The block's id, which names its downloaded logs. */
  blockId: string
  state: RunState
  /** What the run means for the unit as it is now. */
  status: RunStatus
  /** How to present the module's outputs, from its runbook_block.yml, when the block knows the module. */
  outputs: readonly TfModuleOutput[]
  /** What the preflight found, shown above the plan. */
  preflight: ReactNode
  /** Whether the last preflight stopped a plan, so it shows even under an apply. */
  preflightStopped?: boolean
  /** Whether the preflight is running or waits on the user, so there's no plan to start. */
  holding: boolean
  /** Why the plan can't be applied yet, such as a unit it depends on that isn't applied. */
  applyWaitsOn?: ReactNode
  /** Runs the preflight, then the plan. */
  onPlan: () => void
  onApply: () => void
  onCancel: () => void
}

/** A note above the run's results, in the tone of what it says. */
function Notice({
  tone,
  children,
}: {
  tone: "success" | "warning" | "error"
  children: ReactNode
}) {
  const styles = {
    success: "border-success/30 bg-success-muted text-success",
    warning: "border-warning/30 bg-warning-muted text-warning-foreground",
    error: "border-destructive/30 bg-destructive/5 text-destructive",
  }
  return <div className={`rounded-md border px-3 py-2 text-sm ${styles[tone]}`}>{children}</div>
}

/**
 * Terragrunt, run for the block: a plan whose resources open to show their
 * properties, then an apply that shows each resource as it's made, and what
 * it made with the unit's outputs. What it offers next follows the run's
 * state and whether it's still for the unit as it is now.
 */
export function PlanAndApply({
  blockId,
  state,
  status,
  outputs,
  preflight,
  preflightStopped = false,
  holding,
  applyWaitsOn,
  onPlan,
  onApply,
  onCancel,
}: PlanAndApplyProps) {
  const [filter, setFilter] = useState<PropertyFilter>(NO_FILTER)
  const [layout, setLayout] = useState<PropertyLayout>("table")
  const { phase } = state
  const running = phase.kind === "planning" || phase.kind === "applying"
  const plan = "plan" in phase ? phase.plan : undefined
  const planned = plan?.resources ?? []
  const progress = "progress" in phase ? phase.progress : undefined
  const hasUnknown = planned.some((r) =>
    propertyRows(r.properties).some((row) => isUnknown(row.after)),
  )
  const counts = planned.reduce<Record<string, number>>(
    (acc, r) => ({ ...acc, [r.action]: (acc[r.action] ?? 0) + 1 }),
    {},
  )
  const summary =
    Object.entries(counts)
      .map(([action, n]) => `${n} to ${action}`)
      .join(", ") || "No changes"

  const planButton = (
    label: string,
    variant: "default" | "outline",
    size: "default" | "sm" = "default",
  ) =>
    !holding && (
      <Button type="button" variant={variant} size={size} onClick={onPlan}>
        {variant === "default" ? <Play className="size-4" /> : <RotateCcw className="size-4" />}{" "}
        {label}
      </Button>
    )
  // A stopped run goes on until Terragrunt exits, so OpenTofu can finish what it's doing.
  const stopping = (phase.kind === "planning" || phase.kind === "applying") && phase.stopping
  const stopButton = (
    <Button type="button" variant="outline" size="sm" onClick={onCancel} disabled={stopping}>
      {stopping ? (
        <>
          <Loader2 className="size-3.5 animate-spin" /> Stopping…
        </>
      ) : (
        <>
          <Square className="size-3.5" /> Stop
        </>
      )}
    </Button>
  )
  const resourceList = (heading: string) => (
    <Section
      title={heading}
      aside={
        <PropertyToolbar
          filter={filter}
          onFilter={setFilter}
          layout={layout}
          onLayout={setLayout}
          canHideUnknown={hasUnknown}
          canShowChanged={planned.some((r) => r.before !== undefined)}
        />
      }
    >
      <ResourceList
        resources={planned}
        filter={filter}
        layout={layout}
        progress={(address) => progress?.[address]}
      />
    </Section>
  )

  return (
    <div className="space-y-4">
      {/* A run that hasn't started, or applied, says so in one line instead. */}
      {phase.kind !== "idle" && phase.kind !== "applied" && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <StepRail phase={phase} />
        </div>
      )}

      {phase.kind !== "applied" && preflight}

      {phase.kind === "idle" && (
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">
            Plan runs the preflight checks, then plans the unit, so you can see every resource it
            would change before anything does.
          </p>
          {planButton("Plan", "default")}
        </div>
      )}

      {phase.kind === "planning" && (
        <div className="flex items-center gap-3">
          <p className="flex items-center gap-2 text-sm text-foreground">
            <Loader2 className="size-4 animate-spin" />
            {phase.step === "plan" ? "Planning…" : "Initializing…"}
          </p>
          {stopButton}
        </div>
      )}

      {phase.kind === "planned" && (
        <div className="space-y-3">
          {/* A plan with no changes is one line, with no empty table to filter. */}
          {planned.length > 0 && resourceList(`Plan: ${summary}`)}
          {status === "stale" && (
            <Notice tone="warning">
              The unit changed since this plan. Plan again to apply it.
            </Notice>
          )}
          {status === "current" && (
            <p className="m-0 flex items-center gap-2 text-sm">
              <span className="flex size-6 items-center justify-center rounded-full bg-success/15 text-success">
                <Check className="size-3.5" />
              </span>
              <span className="font-semibold text-foreground">No changes</span>
              <span className="text-muted-foreground">
                The infrastructure already matches the unit.
              </span>
            </p>
          )}
          {status === "ready" && applyWaitsOn && <Notice tone="warning">{applyWaitsOn}</Notice>}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            {status === "ready" && !applyWaitsOn && (
              <Button type="button" onClick={onApply}>
                <Play className="size-4" /> Apply
              </Button>
            )}
            {planButton("Plan again", status === "stale" ? "default" : "outline")}
          </div>
        </div>
      )}

      {phase.kind === "applying" && (
        <div className="space-y-3">
          {resourceList("Applying the plan")}
          {stopButton}
        </div>
      )}

      {phase.kind === "applied" && (
        <div className="space-y-6">
          <div className="space-y-3">
            {status === "stale" ? (
              <div className="space-y-2">
                <Notice tone="warning">
                  The unit changed since this apply, so what's below is for the old one. Plan again
                  to apply the new one.
                </Notice>
                {planButton("Plan", "default")}
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-3">
                <p className="m-0 flex items-center gap-2 text-sm">
                  <span className="flex size-6 items-center justify-center rounded-full bg-success/15 text-success">
                    <Check className="size-3.5" />
                  </span>
                  <span className="font-semibold text-foreground">Applied</span>
                  <span className="text-muted-foreground">
                    {phase.result.resources.length === 1
                      ? "1 resource"
                      : `${phase.result.resources.length} resources`}{" "}
                    in the state
                  </span>
                </p>
                {/* The block can't see every change to the unit's files, such as a
                    form's edit after the apply, so a new plan is always a click away. */}
                <div className="ml-auto">{planButton("Plan again", "outline", "sm")}</div>
              </div>
            )}
            {/* A new plan's preflight, under the button that started it. */}
            {preflightStopped && preflight}
          </div>
          <OutputList outputs={phase.result.outputs} meta={outputs} />
          <Section
            title="Resources"
            count={phase.result.resources.length}
            aside={
              <PropertyToolbar
                filter={filter}
                onFilter={setFilter}
                layout={layout}
                onLayout={setLayout}
                canHideUnknown={false}
                canShowChanged={false}
              />
            }
          >
            <ResourceList
              resources={phase.result.resources}
              filter={{ ...filter, hideUnknown: false, onlyChanged: false }}
              layout={layout}
              progress={() => undefined}
            />
          </Section>
        </div>
      )}

      {phase.kind === "stopped" && (
        <div className="space-y-3">
          {phase.during === "apply" && resourceList("What the apply did before it stopped")}
          <Notice tone="warning">
            {phase.during === "apply"
              ? "You stopped the apply. Resources it finished stay; plan again to see what's left to do."
              : "You stopped the plan. Nothing changed."}
          </Notice>
          {planButton("Plan again", "outline")}
        </div>
      )}

      {phase.kind === "failed" && (
        <div className="space-y-3">
          {phase.during === "apply" && resourceList("What the apply did before it failed")}
          <Notice tone="error">
            <p className="m-0 font-medium">
              {phase.during === "apply" ? "The apply failed." : "The plan failed."}
            </p>
            <p className="m-0 mt-1">{phase.error}</p>
          </Notice>
          {planButton("Plan again", "outline")}
        </div>
      )}

      <RunLog
        blockId={blockId}
        log={state.log}
        status={
          running
            ? "running"
            : phase.kind === "failed"
              ? "fail"
              : phase.kind === "stopped"
                ? "warn"
                : "success"
        }
      />
    </div>
  )
}
