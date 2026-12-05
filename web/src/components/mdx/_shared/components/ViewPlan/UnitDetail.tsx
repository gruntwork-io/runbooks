import { ChevronRight, Copy, SquareTerminal } from "lucide-react"
import { useId, useRef, useState, type Ref } from "react"
import { CopyIconButton } from "@/components/layout/CopyIconButton"
import { Button } from "@/components/ui/button"
import type { PlanResourceChange, PlanUnit } from "@/lib/planSummary"
import { cn } from "@/lib/utils"
import { ACTION_ICON, ACTION_TEXT, ActionPill } from "./ActionPill"
import { Breakable, PlanCode } from "./PlanCode"
import {
  ACTION_WORD,
  countPhrases,
  errorIgnored,
  firstResource,
  resourceGroups,
  splitAddress,
  type ResourceItem,
} from "./planView"

/** A copy button's hover that shows on the panel's surface, where the title bar's wouldn't. */
const COPY_ON_PANEL = "hover:bg-panel-selected"

interface UnitDetailProps {
  unit: PlanUnit
  /** Opens the logs on this unit's lines, when they have any */
  onShowInLogs?: (() => void) | undefined
  /** Opens another unit, as a stopped-early unit's link to the one that failed does */
  onOpenUnit: (name: string) => void
  /** Whether a unit by this name is in the plan, so a link to it can open it */
  hasUnit: (name: string) => boolean
}

/**
 * One unit opened under its overview row: what it changes by action, its
 * outputs, and the selected resource in plan notation. A unit that didn't
 * plan says why.
 */
export function UnitDetail({ unit, onShowInLogs, onOpenUnit, hasUnit }: UnitDetailProps) {
  const [address, setAddress] = useState(() => firstResource(unit.resources))
  const resource = unit.resources.find((r) => r.address === address) ?? unit.resources[0] ?? null
  const listRef = useRef<HTMLElement>(null)
  const paneRef = useRef<HTMLDivElement>(null)

  /** Show a resource. Where the pane is under the list, not beside it, bring it into view. */
  const pick = (next: string) => {
    setAddress(next)
    const list = listRef.current
    const pane = paneRef.current
    if (
      list &&
      pane &&
      list.offsetHeight > 0 &&
      pane.offsetTop >= list.offsetTop + list.offsetHeight
    ) {
      pane.scrollIntoView({ block: "nearest" })
    }
  }

  return (
    <section
      aria-label={unit.name}
      className="overflow-hidden rounded-sm border border-border bg-panel"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border py-1.5 pr-2 pl-3">
        <span className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-foreground">
          {countPhrases(unit.counts).map(({ action, text }) => {
            const Icon = ACTION_ICON[action]
            return (
              <span key={action} className="inline-flex items-center gap-1">
                <Icon aria-hidden className={cn("size-3", ACTION_TEXT[action])} />
                {text}
              </span>
            )
          })}
        </span>
        <span className="flex-1" />
        {onShowInLogs && (
          <Button
            variant="ghost"
            size="sm"
            onClick={onShowInLogs}
            className="h-6 gap-1.5 px-2 text-xs text-foreground"
          >
            <SquareTerminal aria-hidden className="size-3.5" />
            Show in logs
          </Button>
        )}
        <CopyIconButton
          value={unit.name}
          icon={Copy}
          label={`Copy unit path ${unit.name}`}
          copiedLabel={`Copied ${unit.name}`}
          className={COPY_ON_PANEL}
        />
      </div>

      {unit.errored && unit.resources.length > 0 && (
        <p className="border-b border-border px-3 py-2 text-xs text-foreground">
          The plan errored partway. This is what it got to.
        </p>
      )}
      {errorIgnored(unit) && unit.resources.length > 0 && (
        <p className="border-b border-border px-3 py-2 text-xs text-foreground">
          Its run failed, and <IgnoreBlock cause={unit.cause} /> let the run go on past the error.
          This is the plan it wrote.
        </p>
      )}

      {unit.resources.length > 0 ? (
        <div className="grid @2xl:grid-cols-[16rem_minmax(0,1fr)]">
          <ResourceList
            ref={listRef}
            unit={unit}
            selected={resource?.address ?? null}
            onSelect={pick}
          />
          {resource && <ResourcePane ref={paneRef} resource={resource} />}
        </div>
      ) : (
        <UnitMessage unit={unit} onOpenUnit={onOpenUnit} hasUnit={hasUnit} />
      )}
    </section>
  )
}

/** The errors block's ignore that let a unit's run go on past its error: by name, when the report has it. */
function IgnoreBlock({ cause }: { cause: string | undefined }) {
  if (!cause) return "an ignore block"
  return (
    <>
      the <span className="font-mono">{cause}</span> ignore block
    </>
  )
}

/** Why a unit has no resources to show, and its outputs if it changes any. */
function UnitMessage({
  unit,
  onOpenUnit,
  hasUnit,
}: Pick<UnitDetailProps, "unit" | "onOpenUnit" | "hasUnit">) {
  const failedFirst = unit.result === "early exit" && unit.cause ? unit.cause : null
  return (
    <div className="flex flex-col gap-2.5 px-3 py-3.5 text-[13px] text-foreground">
      {unit.result === "failed" ? (
        <p>
          The plan failed{unit.reason ? ` (${unit.reason})` : ""}.
          {unit.cause ? " Terragrunt reported:" : ""}
        </p>
      ) : unit.result === "early exit" ? (
        failedFirst ? (
          <p>
            Not planned: it depends on{" "}
            {hasUnit(failedFirst) ? (
              <button
                type="button"
                onClick={() => onOpenUnit(failedFirst)}
                className="cursor-pointer font-mono underline underline-offset-2"
              >
                {failedFirst}
              </button>
            ) : (
              <span className="font-mono">{failedFirst}</span>
            )}
            , which failed first{unit.reason ? ` (${unit.reason})` : ""}.
          </p>
        ) : (
          <p>Not planned: the run stopped early{unit.reason ? ` (${unit.reason})` : ""}.</p>
        )
      ) : unit.result === "excluded" ? (
        <p>Not planned: an {unit.reason || "exclude"} leaves it out of this run.</p>
      ) : errorIgnored(unit) ? (
        <p>
          The plan failed, and <IgnoreBlock cause={unit.cause} /> let the run go on past its error.
        </p>
      ) : unit.error ? (
        <p>The plan file could not be read: {unit.error}</p>
      ) : !unit.planned ? (
        <p>No plan was written for this unit.</p>
      ) : unit.errored ? (
        <p>The plan errored before it got to any change.</p>
      ) : (
        <p>Planned. No resource in this unit changes.</p>
      )}
      {unit.result === "failed" && unit.cause && (
        <pre className="m-0 rounded-sm bg-panel-selected px-3 py-2.5 font-mono text-xs leading-[18px] whitespace-pre-wrap [overflow-wrap:anywhere]">
          {unit.cause}
        </pre>
      )}
      {unit.outputs.length > 0 && (
        <div className="-mx-3">
          <Outputs unit={unit} />
        </div>
      )}
    </div>
  )
}

/** The unit's resources by action, with long runs of one resource's instances folded, then its outputs. */
function ResourceList({
  ref,
  unit,
  selected,
  onSelect,
}: {
  ref: Ref<HTMLElement>
  unit: PlanUnit
  selected: string | null
  onSelect: (address: string) => void
}) {
  // A run is open once toggled, or while it holds the selected resource.
  const [runsOpen, setRunsOpen] = useState<Record<string, boolean>>({})
  const runIds = useId()
  return (
    // Beside the pane, a long list scrolls on its own, so the pane stays in
    // view next to whichever resource is picked.
    <nav
      ref={ref}
      aria-label={`Resources in ${unit.name}`}
      className="border-b border-border pt-1.5 pb-2 @2xl:max-h-[28rem] @2xl:overflow-y-auto @2xl:border-r @2xl:border-b-0"
    >
      {resourceGroups(unit.resources).map((group, groupIndex) => (
        <div key={group.action}>
          <div className="flex items-center gap-2 px-3 pt-2 pb-1 text-xs text-foreground">
            <ActionPill action={group.action}>{ACTION_WORD[group.action]}</ActionPill>
            <span>{group.count}</span>
          </div>
          {group.items.map((item, itemIndex) => {
            if (item.kind === "resource") {
              return (
                <ResourceButton
                  key={item.resource.address}
                  item={item}
                  selected={selected === item.resource.address}
                  onSelect={onSelect}
                />
              )
            }
            const holdsSelected = item.members.some((m) => m.resource.address === selected)
            const open = runsOpen[item.id] ?? holdsSelected
            const first = item.members[0]?.parts
            // By position: an address can hold a space, as a module key can, and an id can't.
            const runId = `${runIds}-${groupIndex}-${itemIndex}`
            return (
              <div key={item.id}>
                <button
                  type="button"
                  aria-expanded={open}
                  aria-controls={open ? runId : undefined}
                  onClick={() => setRunsOpen({ ...runsOpen, [item.id]: !open })}
                  className="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left font-mono text-xs hover:bg-foreground/5"
                >
                  <ChevronRight
                    aria-hidden
                    className={cn(
                      "size-3.5 shrink-0 text-panel-muted-foreground transition-transform",
                      open && "rotate-90",
                    )}
                  />
                  <span className="flex min-w-0 flex-col">
                    <span className="text-foreground [overflow-wrap:anywhere]">
                      <Breakable text={first?.name ?? ""} />
                      <span className="font-sans text-panel-muted-foreground">
                        {" "}
                        × {item.members.length}
                      </span>
                    </span>
                    <span className="text-[11.5px] text-panel-muted-foreground [overflow-wrap:anywhere]">
                      <Breakable text={`${first?.prefix ?? ""}${first?.type ?? ""}`} />
                    </span>
                  </span>
                </button>
                {open && (
                  <div id={runId}>
                    {item.members.map((member) => (
                      <ResourceButton
                        key={member.resource.address}
                        item={member}
                        selected={selected === member.resource.address}
                        onSelect={onSelect}
                        inRun
                      />
                    ))}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      ))}
      {!!unit.omittedResources && (
        <p className="px-3 pt-2 text-xs text-panel-muted-foreground">
          …and {unit.omittedResources} more. The log has the full plan.
        </p>
      )}
      {unit.outputs.length > 0 && <Outputs unit={unit} />}
    </nav>
  )
}

function ResourceButton({
  item,
  selected,
  onSelect,
  inRun = false,
}: {
  item: ResourceItem
  selected: boolean
  onSelect: (address: string) => void
  inRun?: boolean
}) {
  const { parts, resource } = item
  return (
    <button
      type="button"
      aria-current={selected ? "true" : undefined}
      onClick={() => onSelect(resource.address)}
      className={cn(
        "flex w-full cursor-pointer flex-col py-1.5 pr-3 text-left font-mono hover:bg-foreground/5",
        inRun ? "pl-[34px]" : "pl-3.5",
        selected && "bg-panel-selected shadow-[inset_2px_0_0_var(--color-foreground)]",
      )}
    >
      {inRun ? (
        <span className="text-xs [overflow-wrap:anywhere]">
          <span className="text-panel-muted-foreground">
            <Breakable text={parts.name} />
          </span>
          <span className="text-foreground">
            <Breakable text={parts.key} />
          </span>
        </span>
      ) : (
        <>
          <span className="text-xs text-foreground [overflow-wrap:anywhere]">
            <Breakable text={parts.name} />
            <span className="text-panel-muted-foreground">
              <Breakable text={parts.key} />
            </span>
          </span>
          <span className="text-[11.5px] text-panel-muted-foreground [overflow-wrap:anywhere]">
            <Breakable text={`${parts.prefix}${parts.type}`} />
          </span>
        </>
      )}
    </button>
  )
}

/** The outputs a unit changes. The plan keeps no output values, only what happens to each. */
function Outputs({ unit }: { unit: PlanUnit }) {
  return (
    <div>
      <div className="flex items-center gap-2 px-3 pt-2 pb-1 text-xs text-foreground">
        <span className="font-semibold">Outputs</span>
        <span>{unit.outputs.length}</span>
      </div>
      {unit.outputs.map((output) => (
        <div
          key={output.name}
          className="flex items-center gap-2 py-1.5 pr-3 pl-3.5 font-mono text-xs text-foreground"
        >
          <span className="min-w-0 [overflow-wrap:anywhere]">
            <Breakable text={output.name} />
          </span>
          <ActionPill action={output.action}>{ACTION_WORD[output.action]}</ActionPill>
        </div>
      ))}
    </div>
  )
}

/** The selected resource: its address, and its change in plan notation. */
function ResourcePane({
  ref,
  resource,
}: {
  ref: Ref<HTMLDivElement>
  resource: PlanResourceChange
}) {
  const parts = splitAddress(resource.address)
  return (
    // Clear of the pinned chapter bar when it's scrolled into view.
    <div ref={ref} className="flex min-w-0 scroll-mt-14 flex-col">
      <div className="flex items-center gap-2 border-b border-border py-1.5 pr-2 pl-3">
        <ActionPill action={resource.action}>{ACTION_WORD[resource.action]}</ActionPill>
        <span className="min-w-0 flex-1 font-mono text-xs [overflow-wrap:anywhere]">
          <span className="text-panel-muted-foreground">
            <Breakable text={`${parts.prefix}${parts.type}.`} />
          </span>
          <wbr />
          <span className="font-semibold text-foreground">
            <Breakable text={parts.name} />
          </span>
          <span className="text-panel-muted-foreground">
            <Breakable text={parts.key} />
          </span>
        </span>
        <CopyIconButton
          value={resource.address}
          icon={Copy}
          label={`Copy address ${resource.address}`}
          copiedLabel={`Copied ${resource.address}`}
          className={COPY_ON_PANEL}
        />
      </div>
      <PlanCode resource={resource} />
    </div>
  )
}
